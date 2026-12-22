/*
 * No production exports. Protect first-turn admission against duplicate and ambiguous dispatch.
 */
import assert from "node:assert/strict";
import { formatProcessLog } from "workbench-shared/process/process-log";
import { test } from "node:test";
import { ProjectIdSchema } from "workbench-shared/workbench/identity";
import { WorkbenchThreadLaunchRequestSchema, type WorkbenchThreadLaunchState } from "workbench-shared/workbench/thread/thread-launch";
import WorkbenchThreadLaunchController from "./WorkbenchThreadLaunchController";
import { WorkbenchThreadCreationNotDispatchedError } from "workbench-shared/workbench/provider/provider-thread";
import { WorkbenchSkillActivationMismatchError } from "workbench-shared/workbench/thread/thread-skill-mentions";

const review = { name: "review", description: "", path: "C:/skills/review/SKILL.md", relativePath: "skills/review/SKILL.md" };

const launchId = "dc085242-b595-4a51-9bd0-099013ead304";
const projectId = ProjectIdSchema.parse("3ffed8c7-5098-4ced-9f6a-32f13eb747c6");
const request = WorkbenchThreadLaunchRequestSchema.parse({
  launchId, projectId, clientMessageId: "message-1",
  firstInput: [{ type: "text", text: "hello", text_elements: [] }],
  profile: { kind: "custom", settings: {
    agentPath: null, harness: "codex", model: "test",
    reasoningEffort: null, serviceTier: null,
  } },
});

const addressedFeedback = [{
  kind: "feedback" as const, id: 7, daemonId: "daemon-a", category: "bug" as const, title: "rg drops files",
  author: "model", thread: "thread", createdAt: 1, report: "report",
}];
const feedbackRequest = WorkbenchThreadLaunchRequestSchema.parse({ ...request, addressedFeedback });

function fixture({ failMessage = false, failBeforeCreation = false, failNaming = false, unavailableProject = false, initial, launch = request }: {
  failMessage?: boolean; failBeforeCreation?: boolean; failNaming?: boolean; unavailableProject?: boolean;
  initial?: WorkbenchThreadLaunchState; launch?: typeof request;
} = {}) {
  const addressed: Array<{ threadId: string; ids: number[] }> = [];
  const admissions: Array<{ threadId: string; launchId: string; preview?: string; title?: string; messagesSent: number }> = [];
  let state: WorkbenchThreadLaunchState = initial ?? { phase: "prepared", launchId };
  let recorded = initial !== undefined;
  const location = { rootPath: "/repo", roots: ["/repo"] };
  let creations = 0;
  let messages = 0;
  const submitted: unknown[] = [];
  const uploads = new Map<string, { name: string; path: string; bytes: number }>();
  const warnings: string[] = [];
  const controller = new WorkbenchThreadLaunchController({
    readProjectSkills: async () => [review],
    database: {
      reserveThreadLaunch: async (_input, captured) => {
        assert.deepEqual(captured, location);
        recorded = true;
        return state;
      },
      readThreadLaunch: async () => recorded ? { request: launch, location, state } : null,
      advanceThreadLaunch: async (_id, from, next) => {
        assert.equal(state.phase, from);
        state = next;
        return state;
      },
    },
    projects: { resolveProjectById: async () => {
      if (unavailableProject) throw new Error("checkout is unavailable");
      return {
        id: projectId, kind: "git", root: "/repo", rootPath: "/repo",
        roots: [{ id: "repo", name: "repo", relativePath: ".", root: "/repo", rootPath: "/repo" }],
      };
    } },
    actions: {
      createForLaunch: async (_input, recordedLaunchId, captured) => {
        assert.equal(recordedLaunchId, launchId);
        assert.deepEqual(captured, location);
        if (failBeforeCreation) throw new WorkbenchThreadCreationNotDispatchedError("Profile is unavailable.");
        creations += 1;
        state = { phase: "created", launchId, threadId: "thread-1" };
        return { id: "thread-1" } as never;
      },
      handle: async (method, params) => {
        if (method === "thread/message/submit") {
          messages += 1;
          submitted.push((params as { input: unknown }).input);
          if (failMessage) throw new Error("provider outcome missing");
          return { kind: "started", turn: { id: "turn-1", items: [], status: "inProgress" } } as never;
        }
        throw new Error("Unexpected action");
      },
    },
    threadState: {
      admitLaunchedThread: async (admittedProjectId, thread, launch) => {
        assert.equal(admittedProjectId, projectId);
        if (failNaming) throw new Error("thread state is reloading");
        admissions.push({
          threadId: thread.id, launchId: launch.launchId, preview: launch.firstMessagePreview,
          ...(launch.title ? { title: launch.title } : {}), messagesSent: messages,
        });
      },
    },
    addressedFeedback: {
      record: async (threadId, feedback) => { addressed.push({ threadId, ids: feedback.map(({ id }) => id) }); },
    },
    files: { findUpload: async (threadId, uploadId) => uploads.get(`${threadId}/${uploadId}`) ?? null },
    log: entry => warnings.push(formatProcessLog(entry)),
  });
  return {
    controller, addressed, admissions, warnings, uploads, submitted,
    get state() { return state; }, get creations() { return creations; },
    get messages() { return messages; }, get recorded() { return recorded; },
  };
}

test("claimed skill activations that disagree with the project's catalog reject a launch before anything is reserved or created", async () => {
  const stale = WorkbenchThreadLaunchRequestSchema.parse({
    ...request, firstInput: [{ type: "text", text: "/review it", text_elements: [] }],
    messageContext: { activatedSkillPaths: ["C:/gone/stale/SKILL.md"] },
  });
  const owner = fixture({ launch: stale });
  const rejected = await owner.controller.launch(stale).catch(error => error);
  assert.ok(rejected instanceof WorkbenchSkillActivationMismatchError);
  assert.deepEqual(rejected.mismatch.activatableSkills, [review]);
  assert.equal(owner.recorded, false);
  assert.equal(owner.creations, 0);
});

test("replaying an accepted launch returns the same thread and never repeats native work", async () => {
  const owner = fixture();
  assert.deepEqual(await owner.controller.launch(request), {
    phase: "accepted", launchId, threadId: "thread-1", turnId: "turn-1",
  });
  assert.equal((await owner.controller.launch(request)).phase, "accepted");
  assert.equal(owner.creations, 1);
  assert.equal(owner.messages, 1);
});

test("an accepted launch replays even when its concrete checkout is currently unavailable", async () => {
  const owner = fixture({ unavailableProject: true, initial: {
    phase: "accepted", launchId, threadId: "thread-1", turnId: "turn-1",
  } });
  assert.equal((await owner.controller.launch(request)).phase, "accepted");
});

test("a definite pre-dispatch failure is not reported as an unknowable provider outcome", async () => {
  const owner = fixture({ failBeforeCreation: true });
  assert.deepEqual(await owner.controller.launch(request), {
    phase: "failed", launchId, reason: "Profile is unavailable.",
  });
  assert.equal((await owner.controller.launch(request)).phase, "failed");
  assert.equal(owner.creations, 0);
  assert.equal(owner.messages, 0);
});

test("uncertain first input is recorded and cannot be resent by replay", async () => {
  const owner = fixture({ failMessage: true });
  const first = await owner.controller.launch(request);
  assert.equal(first.phase, "unknown");
  assert.equal((await owner.controller.launch(request)).phase, "unknown");
  assert.equal(owner.creations, 1);
  assert.equal(owner.messages, 1);
  assert.equal(owner.warnings.length, 1);
});

test("addressed feedback is recorded once, only for an accepted launch", async () => {
  const accepted = fixture({ launch: feedbackRequest });
  await accepted.controller.launch(feedbackRequest);
  await accepted.controller.launch(feedbackRequest);
  assert.deepEqual(accepted.addressed, [{ threadId: "thread-1", ids: [7] }]);

  const uncertain = fixture({ launch: feedbackRequest, failMessage: true });
  assert.equal((await uncertain.controller.launch(feedbackRequest)).phase, "unknown");
  assert.deepEqual(uncertain.addressed, []);
});

test("a created thread is listed under its launch and first message before that message is dispatched", async () => {
  const owner = fixture();
  assert.equal((await owner.controller.launch(request)).phase, "accepted");
  assert.deepEqual(owner.admissions, [{ threadId: "thread-1", launchId, preview: "hello", messagesSent: 0 }]);
});

test("a titled launch names its created thread before the first message is dispatched", async () => {
  const titled = WorkbenchThreadLaunchRequestSchema.parse({ ...request, title: "Login bug" });
  const owner = fixture({ launch: titled });
  assert.equal((await owner.controller.launch(titled)).phase, "accepted");
  assert.deepEqual(owner.admissions, [{ threadId: "thread-1", launchId, preview: "hello", title: "Login bug", messagesSent: 0 }]);
});

test("a listing failure only warns: the created thread still receives its first input", async () => {
  const owner = fixture({ failNaming: true });
  assert.equal((await owner.controller.launch(request)).phase, "accepted");
  assert.equal(owner.messages, 1);
  assert.match(owner.warnings.join("\n"), /launch listing/u);
});

test("a launch carrying an upload waits at created until its thread has received the file, then sends it as a file part", async () => {
  const uploadId = "4d0c6a59-0f6f-4b70-9d5c-5c3a56a1b7e2";
  const withUpload = WorkbenchThreadLaunchRequestSchema.parse({
    ...request, firstInput: [...request.firstInput, { type: "fileUpload", uploadId, name: "repo.zip" }],
  });
  const owner = fixture({ launch: withUpload });
  assert.deepEqual(await owner.controller.launch(withUpload), { phase: "created", launchId, threadId: "thread-1" });
  assert.equal(owner.messages, 0);

  owner.uploads.set(`thread-1/${uploadId}`, { name: "repo.zip", path: "/cache/thread-1/repo.zip", bytes: 4 });
  assert.equal((await owner.controller.launch(withUpload)).phase, "accepted");
  assert.equal(owner.creations, 1);
  assert.deepEqual(owner.submitted, [[
    { type: "text", text: "hello", text_elements: [] },
    { type: "file", name: "repo.zip", path: "/cache/thread-1/repo.zip" },
  ]]);
});

test("resuming continues a recorded launch with its own saved request, and finds nothing for an unrecorded one", async () => {
  assert.equal(await fixture().controller.resume(launchId), null);
  const owner = fixture({ initial: { phase: "created", launchId, threadId: "thread-1" } });
  assert.equal((await owner.controller.resume(launchId))?.phase, "accepted");
  assert.equal(owner.creations, 0);
  assert.equal(owner.messages, 1);
});

test("a retained created thread sends only its still-unstarted first input", async () => {
  const owner = fixture({ initial: { phase: "created", launchId, threadId: "thread-1" } });
  assert.equal((await owner.controller.launch(request)).phase, "accepted");
  assert.equal(owner.creations, 0);
  assert.equal(owner.messages, 1);
});
