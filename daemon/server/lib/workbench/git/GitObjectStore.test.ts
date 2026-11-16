/*
 * No production exports. Differential wards: every object of loose, offset-delta, ref-delta and sha256 repositories
 * reads in-process exactly as Git stores it (each verified by hashing it back to its id), names, peels, parent steps
 * and tree paths resolve like Git's, abbreviations reject ambiguity, and a closed read scope leaves no pack file open.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";

import WorkbenchTemporaryDirectory from "../WorkbenchTemporaryDirectory";
import GitObjectReadSession from "./GitObjectReadSession";
import GitObjectStore from "./GitObjectStore";

const execFileAsync = promisify(execFile);

function gitAt(root: string) {
  return async (args: string[], input?: string) => {
    const child = execFileAsync("git", ["-c", "user.name=Test", "-c", "user.email=test@localhost", "-C", root, ...args], {
      windowsHide: true, maxBuffer: 64 * 1024 * 1024,
    });
    if (input !== undefined) child.child.stdin!.end(input);
    return (await child).stdout.trim();
  };
}

/** Many near-identical versions of a few files, so repacks store most of them as deltas. */
async function repository(context: TestContext, format: "sha1" | "sha256" = "sha1") {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-object-store-");
  context.after(async () => await temporary.dispose());
  const root = path.join(temporary.path, "repo");
  await fs.mkdir(root, { recursive: true });
  const git = gitAt(root);
  await git(["init", "-q", "-b", "main", `--object-format=${format}`]);
  // A few compressed bytes inflating to a megabyte, past any synchronous inflate cap.
  await fs.writeFile(path.join(root, "zeros.bin"), Buffer.alloc(1_024 * 1_024));
  const lines = Array.from({ length: 400 }, (_, line) => `line ${line} of a file long enough to delta well\n`);
  for (let version = 0; version < 8; version += 1) {
    lines[version * 7] = `changed in version ${version}\n`;
    await fs.writeFile(path.join(root, "big.txt"), lines.join(""), "utf8");
    await fs.writeFile(path.join(root, `small-${version % 3}.txt`), `version ${version}\n`, "utf8");
    await git(["add", "-A"]);
    await git(["commit", "-q", "-m", `version ${version}`]);
  }
  await git(["tag", "-a", "v1", "-m", "release"]);
  return { root, git, format };
}

async function allObjects(git: ReturnType<typeof gitAt>) {
  const listing = await git(["cat-file", "--batch-all-objects", "--batch-check=%(objectname) %(objecttype) %(objectsize)"]);
  return listing.split(/\r?\n/u).map(line => {
    const [id = "", type = "", size = ""] = line.split(" ");
    return { id, type, size: Number(size) };
  });
}

async function assertReadsEverything(root: string, git: ReturnType<typeof gitAt>, format: "sha1" | "sha256") {
  const expected = await allObjects(git);
  assert.ok(expected.length > 25);
  const store = await GitObjectStore.open(root);
  try {
    const ids = expected.map(object => object.id);
    const contents = await store.read(ids);
    const infos = await store.read(ids, "info");
    expected.forEach(({ id, type, size }, index) => {
      const read = contents[index]!;
      assert.equal(read?.type, type, id);
      assert.equal(read.size, size, id);
      const framed = Buffer.concat([Buffer.from(`${type} ${size}\0`), read.contents!]);
      assert.equal(createHash(format).update(framed).digest("hex"), id);
      assert.deepEqual(infos[index], { objectId: id, type, size, contents: null });
    });
  } finally {
    await store.close();
  }
}

test("every loose, offset-delta and ref-delta object reads as Git stored it", async (context) => {
  const { root, git, format } = await repository(context);
  await assertReadsEverything(root, git, format);
  await git(["repack", "-a", "-d", "-f", "-q", "--depth=50", "--window=50"]);
  const packDirectory = path.join(root, ".git", "objects", "pack");
  const index = (await fs.readdir(packDirectory)).find(name => name.endsWith(".idx"))!;
  // Proves the fixture exercises delta chains, not just whole objects.
  assert.match(await git(["verify-pack", "-v", path.join(packDirectory, index)]), /chain length = [2-9]/u);
  await assertReadsEverything(root, git, format);
  await git(["-c", "repack.useDeltaBaseOffset=false", "repack", "-a", "-d", "-f", "-q", "--depth=50", "--window=50"]);
  await assertReadsEverything(root, git, format);
});

test("sha256 repositories read in-process too", async (context) => {
  const { root, git, format } = await repository(context, "sha256");
  await git(["repack", "-a", "-d", "-f", "-q"]);
  await assertReadsEverything(root, git, format);
});

test("names, abbreviations and peels resolve to the objects Git names", async (context) => {
  const { root, git } = await repository(context);
  await git(["repack", "-a", "-d", "-q"]);
  const head = await git(["rev-parse", "HEAD"]);
  const tree = await git(["rev-parse", "HEAD^{tree}"]);
  const tag = await git(["rev-parse", "refs/tags/v1"]);
  const store = await GitObjectStore.open(root);
  try {
    const [byHead, headTree, tagCommit, tagTree, tagItself, abbreviated, missing, absentRef, blobAsCommit] = await store.read([
      "HEAD", "HEAD^{tree}", "refs/tags/v1^{commit}", "refs/tags/v1^{tree}", "refs/tags/v1", head.slice(0, 7), "0".repeat(40),
      "refs/heads/absent", `${await git(["rev-parse", "HEAD:big.txt"])}^{commit}`,
    ], "info");
    assert.equal(byHead?.objectId, head);
    assert.equal(headTree?.objectId, tree);
    assert.equal(tagCommit?.objectId, head);
    assert.equal(tagTree?.objectId, tree);
    assert.deepEqual([tagItself?.objectId, tagItself?.type], [tag, "tag"]);
    assert.equal(abbreviated?.objectId, head);
    assert.equal(missing, null);
    assert.equal(absentRef, null);
    assert.equal(blobAsCommit, null);
    const navigations = ["HEAD^", "HEAD~3", "HEAD^1~2", "HEAD^0", "refs/tags/v1~1^{tree}", "HEAD:big.txt", "HEAD~2:small-1.txt", "HEAD:"];
    const navigated = await store.read(navigations, "info");
    for (const [index, expression] of navigations.entries()) {
      assert.equal(navigated[index]?.objectId, await git(["rev-parse", expression]), expression);
    }
    const [noSuchFile, noSuchParent] = await store.read(["HEAD:absent.txt", "HEAD^2"], "info");
    assert.equal(noSuchFile, null);
    assert.equal(noSuchParent, null);
    await assert.rejects(store.read(["main@{1}"]), /revision parser/u);
  } finally {
    await store.close();
  }
});

test("an abbreviation two objects share is rejected instead of guessed", async (context) => {
  const { root, git } = await repository(context);
  const seen = new Map<string, string>();
  let pair: [string, string] | null = null;
  for (let index = 0; !pair; index += 1) {
    const body = `collision candidate ${index}\n`;
    const prefix = createHash("sha1").update(`blob ${Buffer.byteLength(body)}\0${body}`).digest("hex").slice(0, 4);
    const earlier = seen.get(prefix);
    if (earlier) pair = [earlier, body];
    else seen.set(prefix, body);
  }
  // One packed, one loose: the prefix must be searched across both.
  const packed = await git(["hash-object", "-w", "--stdin"], pair[0]);
  await git(["repack", "-d", "-q"]);
  const ids = [packed, await git(["hash-object", "-w", "--stdin"], pair[1])];
  const store = await GitObjectStore.open(root);
  try {
    await assert.rejects(store.read([ids[0]!.slice(0, 4)]), /ambiguous/u);
    assert.equal((await store.read([ids[1]!.slice(0, 8)]))[0]?.objectId, ids[1]);
  } finally {
    await store.close();
  }
});

test("objects packed after a store listed its packs are still found, and a closed scope leaves packs deletable", async (context) => {
  const { root, git } = await repository(context);
  const packDirectory = path.join(root, ".git", "objects", "pack");
  await GitObjectReadSession.run(async () => {
    const [before] = await GitObjectReadSession.read(root, ["HEAD"], "info");
    assert.equal(before?.type, "commit");
    await git(["repack", "-a", "-d", "-q"]);
    // `repack -d` prunes the loose copies, so the blob now lives only in a pack the store has not listed.
    const blob = await git(["rev-parse", "HEAD:big.txt"]);
    const [after] = await GitObjectReadSession.read(root, [blob]);
    assert.equal(after?.type, "blob");
  });
  await fs.rm(packDirectory, { recursive: true });
  assert.equal(await fs.stat(packDirectory).then(() => true, () => false), false);
});
