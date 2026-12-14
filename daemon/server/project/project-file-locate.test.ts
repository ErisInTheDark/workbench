/*
 * No production exports. Protect that a dropped file is only treated as a project file when exactly one project copy matches it.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { PROJECT_FILE_FINGERPRINT_SLICE_BYTES } from "workbench-shared/workbench/daemon/requests/project-requests";
import { ProjectIdSchema } from "workbench-shared/workbench/identity";
import { locateProjectFile } from "./project-file-locate";

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

async function fixture(run: (input: {
  root: string;
  project: Parameters<typeof locateProjectFile>[0];
  place: (relativePath: string, bytes: Buffer) => Promise<void>;
  fingerprint: (bytes: Buffer, name: string) => Parameters<typeof locateProjectFile>[2];
}) => Promise<void>) {
  const root = await mkdtemp(path.join(os.tmpdir(), "project-file-locate-"));
  const modified = new Date("2026-01-02T03:04:05.678Z");
  try {
    await run({
      root,
      project: {
        id: ProjectIdSchema.parse("3ffed8c7-5098-4ced-9f6a-32f13eb747c6"), kind: "git", root, rootPath: root,
        roots: [{ id: "repo", name: "repo", root, rootPath: root }],
      },
      place: async (relativePath, bytes) => {
        const absolute = path.join(root, relativePath);
        await mkdir(path.dirname(absolute), { recursive: true });
        await writeFile(absolute, bytes);
        await utimes(absolute, modified, modified);
      },
      fingerprint: (bytes, name) => {
        const length = Math.min(PROJECT_FILE_FINGERPRINT_SLICE_BYTES, bytes.length);
        return {
          projectId: "project", name, bytes: bytes.length, modifiedAtMs: modified.getTime(),
          headSha256: sha256(bytes.subarray(0, length)), tailSha256: sha256(bytes.subarray(bytes.length - length)),
        };
      },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const large = Buffer.alloc(PROJECT_FILE_FINGERPRINT_SLICE_BYTES * 3, 7);
const changedMiddle = Buffer.from(large);
changedMiddle[PROJECT_FILE_FINGERPRINT_SLICE_BYTES + 1] = 9;
const changedTail = Buffer.from(large);
changedTail[large.length - 1] = 9;

test("one project copy with the dropped file's name, size, time and end slices is located by its absolute path", async () => {
  await fixture(async ({ root, project, place, fingerprint }) => {
    await place("data/big.csv", large);
    await place("other/big.csv", Buffer.from("different"));
    assert.equal(await locateProjectFile(project, ["data/big.csv", "other/big.csv"], fingerprint(large, "big.csv")),
      path.join(root, "data", "big.csv"));
    // Only the end slices are compared, so a middle-only edit still matches; the time check guards that case.
    assert.ok(await locateProjectFile(project, ["data/big.csv"], fingerprint(changedMiddle, "big.csv")));
  });
});

test("a different tail, time, name or missing file is not the dropped file", async () => {
  await fixture(async ({ root, project, place, fingerprint }) => {
    await place("data/big.csv", large);
    assert.equal(await locateProjectFile(project, ["data/big.csv"], fingerprint(changedTail, "big.csv")), null);
    assert.equal(await locateProjectFile(project, ["data/big.csv"],
      { ...fingerprint(large, "big.csv"), modifiedAtMs: (await stat(path.join(root, "data/big.csv"))).mtimeMs + 1000 }), null);
    assert.equal(await locateProjectFile(project, ["data/big.csv"], fingerprint(large, "small.csv")), null);
    assert.equal(await locateProjectFile(project, ["gone/big.csv"], fingerprint(large, "big.csv")), null);
  });
});

test("identical copies are ambiguous, so the dropped file uploads instead", async () => {
  await fixture(async ({ project, place, fingerprint }) => {
    const small = Buffer.from("short file");
    await place("a/note.txt", small);
    await place("b/note.txt", small);
    assert.equal(await locateProjectFile(project, ["a/note.txt", "b/note.txt"], fingerprint(small, "note.txt")), null);
  });
});
