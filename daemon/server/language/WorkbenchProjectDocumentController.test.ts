/*
 * No production exports. Protects the shared draft rules (first upload wins, edits only at the current version) and how
 * workspace edits reach drafts and disk.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import WorkbenchProjectDocumentController, { type LanguageDocumentChange, type LanguageDocumentDisk } from "./WorkbenchProjectDocumentController";

const at = (line: number, start: number, end: number) => ({ start: { line, character: start }, end: { line, character: end } });

function disk(files: Record<string, string>) {
  const mtimes = new Map(Object.keys(files).map(file => [file, 1]));
  let reads: (() => void)[] = [];
  const port: LanguageDocumentDisk = {
    read: async (_projectId, file) => {
      await new Promise<void>(resolve => reads.push(resolve));
      return file in files ? { text: files[file]!, mtimeMs: mtimes.get(file)! } : null;
    },
    write: async (_projectId, file, text, expected) => {
      if ((mtimes.get(file) ?? null) !== expected) return null;
      files[file] = text;
      mtimes.set(file, (mtimes.get(file) ?? 0) + 1);
      return { mtimeMs: mtimes.get(file)! };
    },
    rename: async () => {},
  };
  /** Lets every waiting read finish. */
  const settle = async () => {
    while (reads.length) {
      const waiting = reads;
      reads = [];
      for (const resolve of waiting) resolve();
      await new Promise(resolve => setImmediate(resolve));
    }
  };
  return { port, files, mtimes, settle };
}

function controller(files: Record<string, string>) {
  const fake = disk(files);
  return { ...fake, documents: new WorkbenchProjectDocumentController(fake.port, (_subject, error) => { throw error; }) };
}

test("the first upload becomes the shared draft and a later one gets it back instead", async () => {
  const { documents, settle } = controller({ "a.ts": "disk" });
  const heard: LanguageDocumentChange[] = [];
  const handle = documents.observe("p", "a.ts", change => heard.push(change));
  await settle();
  assert.deepEqual(handle.read(), { text: "disk", version: 1, draft: false, baseMtimeMs: 1 });

  assert.deepEqual(documents.open("p", "a.ts", "mine", 1), { text: "mine", version: 2, baseMtimeMs: 1, created: true });
  assert.deepEqual(documents.open("p", "a.ts", "theirs", 1), { text: "mine", version: 2, baseMtimeMs: 1, created: false });
  assert.equal(heard.at(-1)?.document.text, "mine");
});

test("edits apply in order at the current version, and a stale edit gets the current draft", async () => {
  const { documents } = controller({});
  documents.open("p", "a.ts", "abc", null);
  assert.deepEqual(documents.edit("p", "a.ts", 1, [
    { range: at(0, 0, 1), text: "xy" },
    { range: at(0, 2, 2), text: "!" },
  ]), { accepted: true, version: 2 });
  assert.deepEqual(documents.edit("p", "a.ts", 1, [{ range: at(0, 0, 0), text: "late" }]),
    { accepted: false, version: 2, text: "xy!bc", baseMtimeMs: null });
});

test("disk changes pass a draft by, and discarding it returns to the disk text", async () => {
  const { documents, files, settle } = controller({ "a.ts": "one" });
  const heard: LanguageDocumentChange[] = [];
  const handle = documents.observe("p", "a.ts", change => heard.push(change));
  await settle();
  documents.open("p", "a.ts", "draft", 1);
  files["a.ts"] = "two";
  documents.diskChanged("p", "a.ts");
  await settle();
  assert.equal(handle.read()?.text, "draft");

  documents.discard("p", "a.ts");
  await settle();
  assert.deepEqual(handle.read(), { text: "two", version: 3, draft: false, baseMtimeMs: 1 });
  assert.deepEqual(heard.map(change => [change.document.draft, change.document.text]),
    [[false, "one"], [true, "draft"], [false, "draft"], [false, "two"]]);
});

test("a workspace edit versions a draft, writes other files, and reports files changed meanwhile", async () => {
  const { documents, files, port, settle } = controller({ "b.ts": "bee", "c.ts": "sea" });
  const read = port.read;
  // c.ts changes on disk between the edit's read and its write.
  port.read = async (projectId, file) => {
    const found = await read(projectId, file);
    if (file === "c.ts") await port.write(projectId, file, "changed", found!.mtimeMs);
    return found;
  };
  documents.open("p", "a.ts", "aye", null);
  const edit = (file: string) => ({ path: file, external: false, edits: [{ range: at(0, 0, 3), text: file.toUpperCase(), snippet: false }] });
  const applying = documents.applyWorkspaceEdit("p", { files: [edit("a.ts"), edit("b.ts"), edit("c.ts")], renames: [] });
  await settle();
  assert.deepEqual(await applying, ["c.ts"]);
  assert.equal(documents.open("p", "a.ts", "", null).text, "A.TS");
  assert.deepEqual(files, { "b.ts": "B.TS", "c.ts": "changed" });
});
