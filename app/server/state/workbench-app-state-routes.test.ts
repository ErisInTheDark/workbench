/* No exports. Protect browser-qualified chunked attachment admission and retained binary content. */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import WorkbenchTemporaryDirectory from "../../../shared/WorkbenchTemporaryDirectory";
import path from "node:path";
import test from "node:test";
import { DRAFT_ATTACHMENT_CHUNK_BYTES, type DraftAttachmentCompletion } from "workbench-shared/workbench/thread/draft-attachment-upload";
import WorkbenchAppStateRepository from "./WorkbenchAppStateRepository.ts";
import WorkbenchBrowserStateRegistry from "./WorkbenchBrowserStateRegistry.ts";
import WorkbenchAppStateRoutes from "./workbench-app-state-routes.ts";

test("draft attachments upload in chunks separately from the bounded mutation body and remain readable", async context => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-app-state-images-");
  const root = temporary.path;
  const repository = new WorkbenchAppStateRepository({ databasePath: path.join(root, "state.sqlite3") });
  await repository.start();
  const registry = new WorkbenchBrowserStateRegistry(repository);
  registry.start();
  const routes = new WorkbenchAppStateRoutes(registry);
  const server = createServer((request, response) => {
    void routes.handle(request, response, new URL(request.url!, "http://localhost"));
  });
  context.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await registry.close();
    await repository.close();
    await temporary.dispose();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const browserStateId = "b67fc086-6f5d-46eb-aede-081027e43b72";
  const otherBrowser = "515f22e0-b967-4927-864f-876c487c0979";
  const state = await registry.readBrowser(browserStateId, undefined, true);
  const draft = {
    kind: "composerDraft" as const, daemonRegistrationId: state.daemonRegistrationId,
    projectId: "project", threadId: "thread",
    value: { attachments: [], text: "saved", updatedAt: 1 },
  };
  await registry.mutateBrowser(browserStateId, { action: "put", record: draft }, true);
  const addressFor = (attachmentId: string, action = "", owner = browserStateId) => {
    const url = new URL(`${origin}/api/workbench-client-state/attachment${action}`);
    for (const [key, value] of Object.entries({
      browserStateId: owner, kind: "composerDraft", daemonRegistrationId: state.daemonRegistrationId,
      projectId: "project", threadId: "thread", attachmentId,
    })) url.searchParams.set(key, value);
    return url;
  };
  const headers = (owner = browserStateId) => ({ "x-workbench-browser-state-id": owner });
  const upload = async (attachmentId: string, content: Uint8Array, completion: DraftAttachmentCompletion) => {
    for (let index = 0; index < completion.count; index++) {
      const url = addressFor(attachmentId, "/chunk");
      url.searchParams.set("index", String(index));
      const put = await fetch(url, { method: "PUT", headers: headers(), body: content.slice(
        index * DRAFT_ATTACHMENT_CHUNK_BYTES, (index + 1) * DRAFT_ATTACHMENT_CHUNK_BYTES) });
      assert.equal(put.status, 200);
    }
    const completed = await fetch(addressFor(attachmentId, "/complete"), {
      method: "POST", headers: { ...headers(), "content-type": "application/json" }, body: JSON.stringify(completion),
    });
    assert.equal(completed.status, 200);
  };
  const image = new Uint8Array(600_000).fill(42);
  for (const attachmentId of ["one", "two"]) {
    await upload(attachmentId, image, { kind: "image", count: 1, mediaType: "image/png" });
    const downloaded = await fetch(addressFor(attachmentId));
    assert.equal(downloaded.status, 200);
    assert.equal(downloaded.headers.get("content-type"), "image/png");
    assert.deepEqual(new Uint8Array(await downloaded.arrayBuffer()), image);
  }
  const archive = new Uint8Array(DRAFT_ATTACHMENT_CHUNK_BYTES + 5).map((_, index) => index % 251);
  await upload("three", archive, { kind: "file", count: 2, mediaType: "application/zip", name: "repo.zip" });
  const downloadedArchive = await fetch(addressFor("three"));
  assert.equal(downloadedArchive.headers.get("content-type"), "application/zip");
  assert.deepEqual(new Uint8Array(await downloadedArchive.arrayBuffer()), archive, "chunks stream back whole and in order");

  const payload = await registry.readBrowser(browserStateId, undefined, true);
  assert.equal(payload.rows.composerDraftAttachments.length, 3);
  assert.ok(payload.rows.composerDraftAttachments.every(item => item.url.startsWith("/api/workbench-client-state/attachment?")));
  const retained = await registry.mutateBrowser(browserStateId, { action: "put", record: {
      ...draft,
      value: {
        attachments: payload.rows.composerDraftAttachments.map(item => ({
          id: new URL(item.url, origin).searchParams.get("attachmentId")!, url: item.url,
        })),
        text: "edited after upload", updatedAt: 2,
      },
    } }, true);
  assert.equal(retained.rows.composerDraftAttachments.length, 3);
  assert.equal((await fetch(addressFor("one", "", otherBrowser))).status, 404);
  const foreignChunk = addressFor("one", "/chunk");
  foreignChunk.searchParams.set("index", "0");
  assert.equal((await fetch(foreignChunk, { method: "PUT", headers: headers(otherBrowser), body: image })).status, 400);
  const original = addressFor("one");
  await registry.mutateBrowser(browserStateId, { action: "put", record: {
      ...draft, value: {
        attachments: [{ id: "one", url: original.pathname + original.search }],
        text: "keep one", updatedAt: 3,
      },
    } }, true);
  assert.equal((await fetch(addressFor("two"))).status, 404);
  assert.equal((await fetch(addressFor("three"))).status, 404, "a removed file's chunks leave with it");
  assert.equal((await fetch(original)).status, 200);
});
