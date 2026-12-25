/*
 * No production exports. Protect how dropped files become attachments and how their content uploads in chunks.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { DRAFT_ATTACHMENT_CHUNK_BYTES, DRAFT_FILE_MAX_BYTES, DRAFT_IMAGE_MAX_BYTES } from "workbench-shared/workbench/thread/draft-attachment-upload";
import { presentationDraftAttachmentUrl } from "workbench-shared/state/workbench-presentation-state";
import { workbenchClientStateAttachmentUrl } from "workbench-shared/state/workbench-client-state";
import { createComposerAttachments, needsSaveBeforeSend, uploadDraftAttachmentContent } from "./composer-attachments";

const withSize = (file: File, size: number) => Object.defineProperty(file, "size", { value: size });
let nextId = 0;
const options = { createId: () => `id-${++nextId}`, createObjectUrl: (file: File) => `blob:${file.name}` };

test("project files become pointers, other files upload, failed lookups upload, and unusable files are refused by name", async () => {
  const held = new File(["held content"], "data.csv", { type: "text/csv", lastModified: 1_234 });
  const fresh = new File(["zip bytes"], "repo.zip", { type: "application/zip" });
  const flaky = new File(["?"], "flaky.bin");
  const fingerprints: unknown[] = [];
  const { attachments, refused } = await createComposerAttachments([
    held, fresh, flaky, new File([], "empty.txt"), withSize(new File(["x"], "huge.iso"), DRAFT_FILE_MAX_BYTES + 1),
  ], {
    ...options,
    locate: async fingerprint => {
      const print = await fingerprint("project");
      fingerprints.push(print);
      if (print.name === "flaky.bin") throw new Error("daemon offline");
      return print.name === "data.csv" ? "C:/project/data.csv" : null;
    },
  });
  const sha = createHash("sha256").update("held content").digest("hex");
  assert.deepEqual(fingerprints[0], {
    projectId: "project", name: "data.csv", bytes: held.size, modifiedAtMs: 1_234, headSha256: sha, tailSha256: sha,
  });
  assert.deepEqual(attachments.map(({ id: _id, ...attachment }) => attachment), [
    { kind: "projectFile", name: "data.csv", path: "C:/project/data.csv", bytes: held.size },
    { kind: "file", url: "blob:repo.zip", name: "repo.zip", bytes: fresh.size, mediaType: "application/zip" },
    { kind: "file", url: "blob:flaky.bin", name: "flaky.bin", bytes: 1, mediaType: "application/octet-stream" },
  ]);
  assert.deepEqual(refused, ["empty.txt is empty.", "huge.iso is larger than 1 GB."]);
});

test("an image too large to inline attaches as a file instead of failing", async () => {
  const photo = withSize(new File(["png"], "photo.png", { type: "image/png" }), DRAFT_IMAGE_MAX_BYTES + 1);
  const { attachments, refused } = await createComposerAttachments([photo], options);
  assert.equal(attachments[0]?.kind, "file");
  assert.deepEqual(refused, []);
});

test("only a file this browser still holds waits to be saved; files saved with a thread or new-thread draft do not", () => {
  const file = (url: string) => ({ id: "a", kind: "file" as const, url, name: "a.txt", bytes: 1, mediaType: "text/plain" });
  assert.equal(needsSaveBeforeSend(file("blob:a.txt")), true);
  assert.equal(needsSaveBeforeSend(file(presentationDraftAttachmentUrl("draft", "a"))), false);
  assert.equal(needsSaveBeforeSend(file(workbenchClientStateAttachmentUrl("shared",
    { kind: "composerDraft", daemonRegistrationId: "daemon", projectId: "project", threadId: "thread" }, "a"))), false);
});

test("file content uploads in ordered chunks before completing with its name and type", async () => {
  const content = new Uint8Array(DRAFT_ATTACHMENT_CHUNK_BYTES + 3).fill(7);
  const chunks: Array<[number, number]> = [];
  let completion: unknown = null;
  await uploadDraftAttachmentContent(
    { id: "a", kind: "file", url: "blob:big.bin", name: "big.bin", bytes: content.length, mediaType: "application/octet-stream" },
    {
      fetcher: async () => new Response(new Blob([content])),
      putChunk: async (index, body) => { chunks.push([index, body.size]); },
      complete: async value => { completion = value; },
    },
  );
  assert.deepEqual(chunks, [[0, DRAFT_ATTACHMENT_CHUNK_BYTES], [1, 3]]);
  assert.deepEqual(completion, { kind: "file", count: 2, mediaType: "application/octet-stream", name: "big.bin" });
});

test("the browser's own fetch reads the content, which refuses any receiver but the window", async () => {
  function browserFetch(this: unknown) {
    if (this !== undefined && this !== globalThis) throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation");
    return Promise.resolve(new Response(new Blob(["png"])));
  }
  await uploadDraftAttachmentContent(
    { id: "a", kind: "file", url: "blob:a.txt", name: "a.txt", bytes: 3, mediaType: "text/plain" },
    { fetcher: browserFetch as typeof fetch, putChunk: async () => undefined, complete: async () => undefined },
  );
});
