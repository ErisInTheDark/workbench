/* No exports. Protect the displayed listing: placement holds, instant user intents, landing, refusal and supersession. */
import assert from "node:assert/strict";
import test from "node:test";
import type { WorkbenchThreadListing } from "workbench-shared/types";
import { SIDEBAR_SETTLED as settled, SIDEBAR_WORKING as working, sidebarKey, sidebarListing, sidebarThread } from "./sidebar-listing-fixture";
import ThreadListingDisplayController from "./ThreadListingDisplayController";

function controller() {
  const shown: WorkbenchThreadListing[] = [];
  const display = new ThreadListingDisplayController(listing => shown.push(listing));
  return { display, main: () => display.getDisplayed().placement?.main ?? [], settledKeys: () =>
    (display.getDisplayed().placement?.settled ?? []).flatMap(item => item.kind === "thread" ? [item.key] : item.keys) };
}

function deferred<Value>() {
  let resolve!: (value: Value) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<Value>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const [a, b, c] = [sidebarThread(0), sidebarThread(1), sidebarThread(2)];
const [ka, kb, kc] = [a, b, c].map(sidebarKey);
const settledB = sidebarThread(1, { lifecycle: settled });
const settledC = sidebarThread(2, { lifecycle: settled });
const workingC = sidebarThread(2, { lifecycle: working });

test("a pointer hold keeps order and membership the user did not change, then releases them together", () => {
  const { display, main } = controller();
  display.accept(sidebarListing([a, b, c]));
  display.setHold("pointer", true);
  display.accept(sidebarListing([a, b, workingC]));
  assert.deepEqual(main(), [ka, kb, kc]);
  display.accept(sidebarListing([a, c]));
  assert.deepEqual(main(), [ka, kb, kc]);
  assert.ok(Object.values(display.getDisplayed().members).some(member => member.homeKey === kb));
  display.setHold("pointer", false);
  assert.deepEqual(main(), [ka, kc]);
});

test("a hold never freezes a listing still loading its query, and a new query releases a hold taken earlier", () => {
  const { display, main } = controller();
  const loading = { settled: false };
  display.setHold("pointer", true);
  display.accept(sidebarListing([a], 50, loading));
  display.accept(sidebarListing([a, b], 50, loading));
  assert.deepEqual(main(), [ka, kb], "startup rows arrive under a resting pointer");
  display.accept(sidebarListing([a, b]));
  display.accept(sidebarListing([a, b, c]));
  assert.deepEqual(main(), [ka, kb], "once settled, the hold keeps changes the user did not cause");
  display.accept(sidebarListing([a, b, c], 50, loading));
  assert.deepEqual(main(), [ka, kb, kc], "a selection change shows its rows at once");
  display.setHold("menu", true);
  display.accept(sidebarListing([a, c], 50, loading));
  assert.deepEqual(main(), [ka, kc], "no hold reason freezes an unsettled listing");
});

test("a user intent shows at once under a hold and, once landed, keeps its place while other changes stay held", async () => {
  const { display, main, settledKeys } = controller();
  display.accept(sidebarListing([a, b, c]));
  display.setHold("pointer", true);
  const request = deferred<boolean>();
  const run = display.run({ kind: "thread", threadId: b.threadId, action: { kind: "settle" } }, () => request.promise);
  assert.deepEqual(main(), [ka, kc]);
  assert.deepEqual(settledKeys(), [kb]);
  request.resolve(true);
  assert.equal(await run, true);
  display.accept(sidebarListing([a, settledB, workingC]));
  assert.deepEqual(main(), [ka, kc]);
  assert.deepEqual(settledKeys(), [kb]);
  display.setHold("pointer", false);
  assert.deepEqual(main(), [kc, ka]);
});

test("a refused intent returns the row to the server's placement", async () => {
  const { display, main, settledKeys } = controller();
  display.accept(sidebarListing([a, b]));
  const result = await display.run({ kind: "thread", threadId: a.threadId, action: { kind: "settle" } }, async () => false);
  assert.equal(result, false);
  assert.deepEqual(main(), [ka, kb]);
  assert.deepEqual(settledKeys(), []);
});

test("a failed intent returns the row and rethrows", async () => {
  const { display, main } = controller();
  display.accept(sidebarListing([a, b]));
  await assert.rejects(display.run({ kind: "thread", threadId: a.threadId, action: { kind: "settle" } },
    async () => { throw new Error("offline"); }), /offline/u);
  assert.deepEqual(main(), [ka, kb]);
});

test("an accepted intent stays shown until the server lists it, and yields when another change wins", async () => {
  const { display, main } = controller();
  display.accept(sidebarListing([a, b]));
  await display.run({ kind: "thread", threadId: a.threadId, action: { kind: "pin", pinned: true } }, async () => true);
  assert.deepEqual(main(), [kb]);
  display.accept(sidebarListing([a, sidebarThread(1, { title: "renamed" })]));
  assert.deepEqual(main(), [kb]);
  display.accept(sidebarListing([sidebarThread(0, { metadata: { archived: false, pinned: false, snoozed: true } }), b]));
  assert.deepEqual(main(), [kb]);
  assert.deepEqual(display.getDisplayed().placement?.snoozed, [{ kind: "thread", key: ka }]);
  const row = display.getDisplayed().rows.find(candidate => sidebarKey(candidate.entry) === ka)?.entry;
  assert.equal(row?.entryKind === "thread" && row.metadata.pinned, false);
});

/** Row facts come from thread summaries and placement from the app server, so either can arrive first. */
function split(facts: Parameters<typeof sidebarListing>[0], placed: Parameters<typeof sidebarListing>[0]): WorkbenchThreadListing {
  const placement = sidebarListing(placed);
  const listed = sidebarListing(facts);
  return { ...placement, rows: listed.rows, members: { ...placement.members, ...listed.members } };
}

for (const [order, halfway] of [
  ["facts", split([sidebarThread(0, { lifecycle: settled }), b], [a, b])],
  ["placement", split([a, b], [sidebarThread(0, { lifecycle: settled }), b])],
] as const) {
  test(`an accepted settle stays put while only its ${order} have arrived`, async () => {
    const { display, main, settledKeys } = controller();
    display.accept(sidebarListing([a, b]));
    await display.run({ kind: "thread", threadId: a.threadId, action: { kind: "settle" } }, async () => true);
    display.accept(halfway);
    assert.deepEqual([main(), settledKeys()], [[kb], [ka]]);
    const row = display.getDisplayed().rows.find(candidate => sidebarKey(candidate.entry) === ka)?.entry;
    assert.equal(row?.entryKind === "thread" && row.lifecycle.settled, true);
    display.accept(sidebarListing([sidebarThread(0, { lifecycle: settled }), b]));
    assert.deepEqual([main(), settledKeys()], [[kb], [ka]]);
  });
}

test("an open menu keeps even the user's own moves until it closes, while the row's facts change at once", async () => {
  const { display, main } = controller();
  display.accept(sidebarListing([a, b]));
  display.setHold("menu", true);
  await display.run({ kind: "thread", threadId: a.threadId, action: { kind: "pin", pinned: true } }, async () => true);
  const pinned = () => {
    const row = display.getDisplayed().rows.find(candidate => sidebarKey(candidate.entry) === ka)?.entry;
    return row?.entryKind === "thread" && row.metadata.pinned;
  };
  assert.deepEqual(main(), [ka, kb]);
  assert.equal(pinned(), true);
  display.accept(sidebarListing([sidebarThread(0, { metadata: { archived: false, pinned: true, snoozed: false } }), b]));
  assert.deepEqual(main(), [ka, kb]);
  display.setHold("menu", false);
  assert.deepEqual(main(), [kb]);
});

test("a menu opened over a pointer hold keeps the user's pending move where it shows", async () => {
  const { display, main, settledKeys } = controller();
  display.accept(sidebarListing([a, b]));
  display.setHold("pointer", true);
  const request = deferred<boolean>();
  void display.run({ kind: "thread", threadId: a.threadId, action: { kind: "settle" } }, () => request.promise);
  display.setHold("menu", true);
  assert.deepEqual(main(), [kb]);
  assert.deepEqual(settledKeys(), [ka]);
  request.resolve(true);
  await Promise.resolve();
  display.setHold("menu", false);
  assert.deepEqual(settledKeys(), [ka]);
});

test("a larger settled page shows under a hold once it arrives", () => {
  const { display, settledKeys } = controller();
  const rows = [a, settledB, settledC];
  display.accept(sidebarListing(rows, 1));
  display.setHold("pointer", true);
  display.expect({ kind: "revealSettled", limit: 2 });
  display.accept(sidebarListing(rows, 2));
  assert.deepEqual(settledKeys(), [kb, kc]);
});
