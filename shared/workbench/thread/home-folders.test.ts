/* No production exports. Protect home folder edit rules: one folder per member, dissolving below two, priority, and stored keys. */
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

test("pinning records the pinned position and returning to the active list clears it", () => {
  const folders = edit([], { kind: "group", folderId: FIRST, targetKey: "a", sourceKey: "b", title: "First" });
  const pinned = edit(folders, { kind: "priority", folderId: FIRST, priority: "pinned", beforeKey: "x" });
  assert.equal(pinned[0]?.priority, "pinned");
  assert.equal(pinned[0]?.pinnedBeforeKey, "x");
  const back = edit(pinned, { kind: "priority", folderId: FIRST, priority: "main" });
  assert.equal(back[0]?.priority, undefined);
  assert.equal(back[0]?.pinnedBeforeKey, undefined);
});

test("browser edits store project-free keys, and stored pinned positions read back as the same item keys", () => {
  const local = getThreadDisplayThreadKey(WorkbenchThreadIdSchema.parse(FIRST));
  const qualified = getProjectQualifiedThreadDisplayKey("logical-alpha", local);
  assert.deepEqual(HomeFolders.storedEdit({ kind: "leave", sourceKey: qualified }), { kind: "leave", sourceKey: local });
  const folderItem = HomeFolders.itemKey(SECOND);
  const stored = HomeFolders.storedEdit({ kind: "priority", folderId: FIRST, priority: "pinned", beforeKey: folderItem });
  const beforeKey = stored.kind === "priority" ? stored.beforeKey : null;
  assert.ok(beforeKey);
  assert.equal(HomeFolders.pinnedItemKey(beforeKey, () => null), folderItem);
  const threadStored = HomeFolders.storedEdit({ kind: "priority", folderId: FIRST, priority: "pinned", beforeKey: qualified });
  assert.equal(threadStored.kind === "priority" ? HomeFolders.pinnedItemKey(threadStored.beforeKey!, key => key === local ? qualified : null) : null, qualified);
  assert.throws(() => HomeFolders.storedEdit({ kind: "leave", sourceKey: "unqualified" }));
});
