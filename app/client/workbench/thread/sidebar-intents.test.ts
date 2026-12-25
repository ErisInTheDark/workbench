/* No exports. Protect that optimistic sidebar intents place rows where the server's own projection places them. */
import assert from "node:assert/strict";
import test from "node:test";
import type { WorkbenchControls, WorkbenchThreadListing } from "workbench-shared/types";
import type { WorkbenchThreadSidebarRow } from "workbench-shared/workbench/thread/thread-sidebar-row";
import { resolveSidebarIntent } from "./sidebar-intents";
import { SIDEBAR_SETTLED, SIDEBAR_WORKING, sidebarKey, sidebarListing, sidebarThread } from "./sidebar-listing-fixture";

type Action = Parameters<WorkbenchControls["threadAction"]>[1];

/** What the browser shows right after the action, and the server listing once the daemon applies the same row. */
function predict(entries: readonly WorkbenchThreadSidebarRow[], index: number, action: Action) {
  const before = sidebarListing(entries);
  const subject = entries[index]!;
  if (subject.entryKind === "draft") throw new Error("Thread actions need a thread.");
  const intent = resolveSidebarIntent({ kind: "thread", threadId: subject.threadId, action }, before);
  assert.ok(intent?.row && intent.placement);
  const key = sidebarKey(subject);
  const nextRow = intent.row(key, subject);
  const after = sidebarListing(entries.map((entry, at) => at === index ? nextRow : entry));
  const rows = new Map(after.rows.map(row => [sidebarKey(row.entry), row.entry]));
  return { before, after, intent, shown: intent.placement(before.placement!, rows) };
}

function sections(listing: Pick<WorkbenchThreadListing, "placement"> | { placement: WorkbenchThreadListing["placement"] }) {
  const placement = listing.placement!;
  const keys = (items: typeof placement.pinned) => items.map(item => item.key);
  return {
    main: placement.main, working: placement.working ?? [], archived: placement.archived,
    pinned: keys(placement.pinned), snoozed: keys(placement.snoozed), settled: keys(placement.settled),
  };
}

const cases: Array<{ name: string; entries: WorkbenchThreadSidebarRow[]; index: number; action: Action }> = [
  { name: "settle", index: 1, action: { kind: "settle" }, entries: [
    sidebarThread(0), sidebarThread(1), sidebarThread(2, { lifecycle: SIDEBAR_SETTLED }),
  ] },
  { name: "settle into a settled list it sorts above", index: 2, action: { kind: "settle" }, entries: [
    sidebarThread(0, { lifecycle: SIDEBAR_SETTLED }),
    sidebarThread(1, { lifecycle: SIDEBAR_SETTLED }),
    sidebarThread(2),
  ] },
  { name: "restore", index: 0, action: { kind: "restore" }, entries: [
    sidebarThread(0, { lifecycle: SIDEBAR_SETTLED }), sidebarThread(1), sidebarThread(2),
  ] },
  { name: "pin", index: 2, action: { kind: "pin", pinned: true }, entries: [
    sidebarThread(0, { metadata: { archived: false, pinned: true, snoozed: false } }), sidebarThread(1), sidebarThread(2),
  ] },
  { name: "unpin back into main order", index: 0, action: { kind: "pin", pinned: false }, entries: [
    sidebarThread(0, { metadata: { archived: false, pinned: true, snoozed: false } }), sidebarThread(1), sidebarThread(2),
  ] },
  { name: "snooze", index: 1, action: { kind: "snooze", snoozed: true }, entries: [sidebarThread(0), sidebarThread(1), sidebarThread(2)] },
  { name: "snooze a working thread", index: 1, action: { kind: "snooze", snoozed: true }, entries: [
    sidebarThread(0), sidebarThread(1, { lifecycle: SIDEBAR_WORKING }),
  ] },
  { name: "unpin a working thread: it tucks into Working and keeps its active spot", index: 1, action: { kind: "pin", pinned: false }, entries: [
    sidebarThread(0), sidebarThread(1, { lifecycle: SIDEBAR_WORKING, metadata: { archived: false, pinned: true, snoozed: false } }),
  ] },
  { name: "pin a working thread: it leaves Working", index: 1, action: { kind: "pin", pinned: true }, entries: [
    sidebarThread(0), sidebarThread(1, { lifecycle: SIDEBAR_WORKING }),
  ] },
  { name: "wake", index: 0, action: { kind: "priority", priority: "main" }, entries: [
    sidebarThread(0, { metadata: { archived: false, pinned: false, snoozed: true } }), sidebarThread(1),
  ] },
  { name: "needs attention reorders main", index: 2, action: { kind: "status", status: "needsAttention" }, entries: [
    sidebarThread(0), sidebarThread(1), sidebarThread(2),
  ] },
  { name: "archive", index: 1, action: { kind: "archive", archived: true }, entries: [sidebarThread(0), sidebarThread(1)] },
];

for (const { name, entries, index, action } of cases) {
  test(`${name}: shown placement matches the server's and lands only once the server agrees`, () => {
    const { before, after, intent, shown } = predict(entries, index, action);
    assert.deepEqual(sections({ placement: shown }), sections(after));
    assert.equal(intent.landed(before), false);
    assert.equal(intent.landed(after), true);
  });
}

test("an action on a thread the listing lacks predicts nothing", () => {
  assert.equal(resolveSidebarIntent({ kind: "thread", threadId: sidebarThread(9).threadId, action: { kind: "settle" } },
    sidebarListing([sidebarThread(0)])), null);
});

test("a thread whose row has not loaded lands on any server change to it", () => {
  const listing = sidebarListing([sidebarThread(0), sidebarThread(1)]);
  const pending = { ...listing, rows: listing.rows.slice(1) };
  const intent = resolveSidebarIntent({ kind: "thread", threadId: sidebarThread(0).threadId, action: { kind: "settle" } }, pending);
  assert.ok(intent && !intent.placement);
  assert.equal(intent.landed(pending), false);
  assert.equal(intent.landed(sidebarListing([sidebarThread(0, { lifecycle: SIDEBAR_SETTLED }), sidebarThread(1)])), true);
});

test("a home move shows at once and lands when the server orders it there", () => {
  const pinned = { archived: false as const, pinned: true, snoozed: false };
  const entries = [sidebarThread(0, { metadata: pinned }), sidebarThread(1, { metadata: pinned }), sidebarThread(2, { metadata: pinned })];
  const listing = sidebarListing(entries);
  const [first, , third] = entries.map(sidebarKey);
  const intent = resolveSidebarIntent({ kind: "homeLayout", intent: {
    sourceKey: third!, section: "pinned", beforeKey: first!,
  } }, listing);
  assert.ok(intent?.placement);
  const shown = intent.placement(listing.placement!, new Map());
  assert.deepEqual(sections({ placement: shown }).pinned, [third, first, entries.map(sidebarKey)[1]]);
  assert.equal(intent.landed(listing), false);
  assert.equal(intent.landed({ ...listing, placement: shown }), true);
});

test("a home move takes a folder member out of its folder, and lands only once the server agrees", () => {
  const pinned = { archived: false as const, pinned: true, snoozed: false };
  const entries = [sidebarThread(0, { metadata: pinned }), sidebarThread(1), sidebarThread(2), sidebarThread(3)];
  const [first, second, third, fourth] = entries.map(sidebarKey) as [string, string, string, string];
  const listed = sidebarListing(entries);
  // dxlint-ignore es-no-unnecessary-type-assertion -- tsc needs it, dxlint #779
  const listing = { ...listed, placement: { ...listed.placement!, homeFolders: [
    { folderId: "00000000-0000-4000-8000-0000000000f1", title: "Folder", keys: [second, third, fourth] },
  ] } } as WorkbenchThreadListing;
  const folders = listing.placement!.homeFolders!;
  const intent = resolveSidebarIntent({ kind: "homeLayout", intent: { sourceKey: second, section: "pinned", beforeKey: first } }, listing);
  assert.ok(intent?.placement);
  const shown = intent.placement(listing.placement!, new Map());
  assert.deepEqual(shown.homeFolders?.map(({ keys }) => keys), [[third, fourth]]);
  assert.deepEqual(sections({ placement: shown }).pinned, [second, first]);
  assert.equal(intent.landed({ ...listing, placement: { ...shown, homeFolders: folders } }), false, "still in its folder");
  assert.equal(intent.landed({ ...listing, placement: shown }), true);
});
