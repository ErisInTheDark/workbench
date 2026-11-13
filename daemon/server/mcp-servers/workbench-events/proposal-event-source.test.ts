/*
 * No production exports. Tests protect proposal events: proposals standing at subscribe time are only a baseline, later proposals and
 * acceptances fire once each, the subscriber's own are skipped unless listed, and other projects never reach it.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { WorkbenchGitArcProposalState, WorkbenchThreadLifecycle } from "workbench-shared/workbench/thread/thread-state";
import proposalsEventSource from "./proposal-event-source";
import { createTestEventEnvironment, recordEventStream, settleEvents } from "./workbench-event-test-environment";

const lifecycle = { agent: {}, kind: "working", reason: "acceptedIntent", settled: false } as WorkbenchThreadLifecycle;
const SHA = "a".repeat(40);
const proposal = (proposalId: string, status: "proposed" | "committed"): WorkbenchGitArcProposalState => ({
  proposalId, status,
  summary: { committedSha: status === "committed" ? SHA : null, description: "", mode: "commit", title: `title ${proposalId}` } as WorkbenchGitArcProposalState["summary"],
});
const thread = (threadId: string, proposals: WorkbenchGitArcProposalState[], projectId = "project-a") => ({ threadId, projectId, title: threadId, lifecycle, proposals });

test("only proposals and acceptances after subscribing fire, once each, skipping the subscriber's own", async () => {
  const fixture = createTestEventEnvironment();
  fixture.setThread(thread("other", [proposal("old", "proposed")]), false);
  const args = proposalsEventSource.accept({}, { threadId: "me" }, 0);
  assert.deepEqual(args, { status: ["proposed", "committed"], subscriber: "me" });
  const stream = recordEventStream(proposalsEventSource, args, fixture.environment);
  await settleEvents();
  assert.equal(stream.events.length, 0, "standing proposals are the baseline");

  fixture.setThread(thread("other", [proposal("old", "committed"), proposal("new", "proposed")]));
  fixture.setThread(thread("other", [proposal("old", "committed"), proposal("new", "proposed")]));
  fixture.setThread(thread("me", [proposal("mine", "proposed")]));
  fixture.setThread(thread("elsewhere", [proposal("far", "proposed")], "project-b"));
  assert.deepEqual(stream.events.map(event => [event.eventId, event.data.title, event.data.commitSha]), [
    ["old:committed", "title old", SHA], ["new:proposed", "title new", null],
  ]);
  stream.stop();
  await stream.done;
});

test("listed threads and statuses narrow what fires, and a subscriber listing itself hears its own", async () => {
  const fixture = createTestEventEnvironment();
  const stream = recordEventStream(proposalsEventSource, proposalsEventSource.accept({ status: ["committed"], threads: ["me"] }, { threadId: "me" }, 0), fixture.environment);
  await settleEvents();
  fixture.setThread(thread("me", [proposal("mine", "proposed")]));
  fixture.setThread(thread("other", [proposal("theirs", "committed")]));
  fixture.setThread(thread("me", [proposal("mine", "committed")]));
  assert.deepEqual(stream.events.map(event => event.eventId), ["mine:committed"]);
  stream.stop();
  await stream.done;
});
