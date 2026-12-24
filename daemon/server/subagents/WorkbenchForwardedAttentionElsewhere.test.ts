/*
 * No production exports. Protect that a parent is held asking only while its forwarded child elsewhere needs the user on a
 * reachable daemon, by the latest answer, and that its project hears each change.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { DaemonIdSchema, ProjectIdSchema, WorkbenchThreadIdSchema, type DaemonId, type WorkbenchThreadId } from "workbench-shared/workbench/identity";
import WorkbenchForwardedAttentionElsewhere from "./WorkbenchForwardedAttentionElsewhere";

const far = DaemonIdSchema.parse("22222222-2222-4222-8222-222222222222");
const parent = WorkbenchThreadIdSchema.parse("parent");
const child = WorkbenchThreadIdSchema.parse("pudding");
const projectId = ProjectIdSchema.parse("project");

function fixture() {
  let reachable = new Set<DaemonId>([far]);
  let reachabilityChanged = () => {};
  let childChanged = (_parents: readonly WorkbenchThreadId[]) => {};
  const answers: Array<{ resolve: (asking: boolean) => void; reject: (error: Error) => void }> = [];
  const announced: string[][] = [];
  const attention = new WorkbenchForwardedAttentionElsewhere({
    children: async () => [{ parentThreadId: parent, threadId: child, daemonId: far }],
    readAsking: (_parent, _daemon, _signal) => new Promise((resolve, reject) => answers.push({
      resolve: asking => resolve({ projectId, asking: asking ? [child] : [] }), reject,
    })),
    reachable: () => reachable,
    subscribeReachable: listener => { reachabilityChanged = listener; return () => {}; },
    subscribeChildChanges: listener => { childChanged = listener; return () => {}; },
    log: () => {},
  });
  attention.subscribe(projectIds => announced.push([...projectIds]));
  const settle = () => new Promise<void>(resolve => setImmediate(resolve));
  return {
    attention, answers, announced, settle,
    asking: () => [...attention.parentsAsking()],
    setReachable: (next: DaemonId[]) => { reachable = new Set(next); reachabilityChanged(); },
    childChanged: () => childChanged([parent]),
  };
}

test("a parent asks while its forwarded child elsewhere needs the user, and stops once the child's daemon says otherwise", async () => {
  const f = fixture();
  try {
    await f.settle();
    f.answers.shift()!.resolve(true);
    await f.settle();
    assert.deepEqual(f.asking(), [parent]);
    assert.deepEqual(f.announced, [[projectId]]);
    f.childChanged();
    await f.settle();
    f.answers.shift()!.resolve(false);
    await f.settle();
    assert.deepEqual(f.asking(), []);
    assert.deepEqual(f.announced, [[projectId], [projectId]]);
  } finally {
    f.attention.dispose();
  }
});

test("an unreachable daemon's children stop asking at once and are read again once it is back", async () => {
  const f = fixture();
  try {
    await f.settle();
    f.answers.shift()!.resolve(true);
    await f.settle();
    f.setReachable([]);
    assert.deepEqual(f.asking(), [], "no read is needed to drop a daemon out of reach");
    f.childChanged();
    await f.settle();
    assert.equal(f.answers.length, 0, "children out of reach are not asked");
    f.setReachable([far]);
    await f.settle();
    f.answers.shift()!.resolve(true);
    await f.settle();
    assert.deepEqual(f.asking(), [parent]);
  } finally {
    f.attention.dispose();
  }
});

test("a failed read stops the parent asking, and a slower older read never overwrites a newer one", async () => {
  const f = fixture();
  try {
    await f.settle();
    f.answers.shift()!.resolve(true);
    await f.settle();
    f.childChanged();
    await f.settle();
    f.answers.shift()!.reject(new Error("its daemon went quiet"));
    await f.settle();
    assert.deepEqual(f.asking(), []);
    f.childChanged();
    await f.settle();
    f.childChanged();
    await f.settle();
    const [older, newer] = f.answers.splice(0);
    newer!.resolve(true);
    await f.settle();
    older!.resolve(false);
    await f.settle();
    assert.deepEqual(f.asking(), [parent]);
  } finally {
    f.attention.dispose();
  }
});
