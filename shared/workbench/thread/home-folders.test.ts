/* No production exports. Protect home folder edit rules: one folder per member, dissolving below two, places, and stored keys. */
import assert from "node:assert/strict";
import test from "node:test";
import { HomeFolders, type HomeFolder } from "./home-folders.ts";
import { getProjectQualifiedThreadDisplayKey, getThreadDisplayThreadKey } from "./thread-display-layout.ts";
import { WorkbenchThreadIdSchema } from "../identity.ts";

const FIRST = "11111111-1111-4111-8111-111111111111";
const SECOND = "22222222-2222-4222-8222-222222222222";
const edit = (folders: readonly HomeFolder[], change: Parameters<typeof HomeFolders.edit>[1]) => HomeFolders.edit(folders, change, key => key);
const keysOf = (folders: readonly HomeFolder[]) => folders.map(folder => [folder.folderId, folder.keys]);

test("grouping a member already in a folder moves it, and the folder it left dissolves below two members", () => {
  const first = edit([], { kind: "group", folderId: FIRST, targetKey: "a", sourceKey: "b", title: "First" });
  const moved = edit(first, { kind: "group", folderId: SECOND, targetKey: "c", sourceKey: "b", title: "Second" });
  assert.deepEqual(keysOf(moved), [[SECOND, ["c", "b"]]]);
});

test("leaving keeps a folder of three and dissolves a folder of two; joining a gone folder changes nothing", () => {
  const three = edit(edit([], { kind: "group", folderId: FIRST, targetKey: "a", sourceKey: "b", title: "First" }),
    { kind: "join", folderId: FIRST, sourceKey: "c" });
  assert.deepEqual(keysOf(edit(three, { kind: "leave", sourceKey: "a" })), [[FIRST, ["b", "c"]]]);
  assert.deepEqual(edit(edit(three, { kind: "leave", sourceKey: "a" }), { kind: "leave", sourceKey: "b" }), []);
  assert.deepEqual(edit(three, { kind: "join", folderId: SECOND, sourceKey: "a" }), three);
});

test("hand-ordered places keep a position; parking at the active list's end and returning to it keep none", () => {
  const folders = edit([], { kind: "group", folderId: FIRST, targetKey: "a", sourceKey: "b", title: "First" });
  for (const priority of ["pinned", "snoozedList"] as const) {
    const placed = edit(folders, { kind: "priority", folderId: FIRST, priority, beforeKey: "x" });
    assert.deepEqual([placed[0]?.priority, placed[0]?.beforeKey], [priority, "x"]);
    const parked = edit(placed, { kind: "priority", folderId: FIRST, priority: "snoozed", beforeKey: "x" });
    assert.deepEqual([parked[0]?.priority, parked[0]?.beforeKey], ["snoozed", undefined]);
    const back = edit(placed, { kind: "priority", folderId: FIRST, priority: "main" });
    assert.deepEqual([back[0]?.priority, back[0]?.beforeKey], [undefined, undefined]);
  }
});

test("a folder made in the Snoozed section lands at the spot it was made", () => {
  const made = edit([], { kind: "group", folderId: FIRST, targetKey: "a", sourceKey: "b", title: "First", priority: "snoozedList", beforeKey: "a" });
  assert.deepEqual([made[0]?.priority, made[0]?.beforeKey, made[0]?.keys], ["snoozedList", "a", ["a", "b"]]);
});

test("browser edits store project-free keys, and stored positions read back as the same item keys", () => {
  const local = getThreadDisplayThreadKey(WorkbenchThreadIdSchema.parse(FIRST));
  const qualified = getProjectQualifiedThreadDisplayKey("logical-alpha", local);
  assert.deepEqual(HomeFolders.storedEdit({ kind: "leave", sourceKey: qualified }), { kind: "leave", sourceKey: local });
  const folderItem = HomeFolders.itemKey(SECOND);
  const stored = HomeFolders.storedEdit({ kind: "priority", folderId: FIRST, priority: "pinned", beforeKey: folderItem });
  const beforeKey = stored.kind === "priority" ? stored.beforeKey : null;
  assert.ok(beforeKey);
  assert.equal(HomeFolders.beforeItemKey(beforeKey, () => null), folderItem);
  const threadStored = HomeFolders.storedEdit({ kind: "priority", folderId: FIRST, priority: "pinned", beforeKey: qualified });
  assert.equal(threadStored.kind === "priority" ? HomeFolders.beforeItemKey(threadStored.beforeKey!, key => key === local ? qualified : null) : null, qualified);
  const grouped = HomeFolders.storedEdit({
    kind: "group", folderId: FIRST, targetKey: qualified, sourceKey: qualified, title: "First", priority: "snoozedList", beforeKey: qualified,
  });
  assert.equal(grouped.kind === "group" ? grouped.beforeKey : null, local);
  assert.throws(() => HomeFolders.storedEdit({ kind: "leave", sourceKey: "unqualified" }));
});

test("a position named by a provider-keyed thread stores and reads back as that thread", () => {
  const local = getThreadDisplayThreadKey(WorkbenchThreadIdSchema.parse(FIRST));
  const qualified = getProjectQualifiedThreadDisplayKey("logical-alpha", local);
  // dxlint-ignore es-no-unnecessary-type-assertion -- tsc needs it, dxlint #779
  const legacy = getProjectQualifiedThreadDisplayKey("logical-alpha", `claude:${FIRST}` as typeof local);
  const stored = HomeFolders.storedEdit({ kind: "priority", folderId: SECOND, priority: "pinned", beforeKey: legacy });
  assert.equal(stored.kind === "priority" ? stored.beforeKey : null, local);
  assert.equal(HomeFolders.beforeItemKey(`claude:${FIRST}`, key => key === local ? qualified : null), qualified);
});
