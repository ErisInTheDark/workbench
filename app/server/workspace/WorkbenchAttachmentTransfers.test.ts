/* No production exports. Protect that a draft file reaches only its own thread's daemon, whole, and that refusals surface. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { DaemonIdSchema } from "workbench-shared/workbench/identity";
import WorkbenchAttachmentTransfers from "./WorkbenchAttachmentTransfers";

const daemonId = DaemonIdSchema.parse("10000000-0000-4000-8000-000000000001");
const uploadId = "4d0c6a59-0f6f-4b70-9d5c-5c3a56a1b7e2";

function fixture(respond: (url: URL, body: string) => Response) {
  const listeners = new Set<() => void>();
  let retained = 0;
  const source = {
    id: daemonId, available: true, httpOrigin: "http://daemon.test:4000",
    retain: () => { retained++; return () => { retained--; }; },
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
  const transfers = new WorkbenchAttachmentTransfers({
    sources: { get: id => id === daemonId ? source : null },
    state: {
      readBrowserAttachment: async (_browser, _owner, attachmentId) => attachmentId === uploadId
        ? { kind: "file", name: "repo.zip", chunks: () => [Buffer.from("zip "), Buffer.from("bytes")] }
        : { kind: "image", name: null, chunks: () => [] },
      readBrowserDaemonId: async (_browser, registration) => registration === "registration" ? daemonId : null,
    },
    fetcher: async (input, init) => {
      const body = await new Response(init?.body).text();
      return respond(new URL(String(input)), body);
    },
  });
  return { transfers, retained: () => retained };
}

const owner = { kind: "composerDraft" as const, daemonRegistrationId: "registration", projectId: "project", threadId: "thread-1" };

test("a draft file streams whole to the daemon of the thread that owns its draft", async () => {
  let seen: { url: URL; body: string } | null = null;
  const f = fixture((url, body) => {
    seen = { url, body };
    return Response.json({ name: "repo.zip", path: "/cache/repo.zip" });
  });
  assert.deepEqual(await f.transfers.deliverDraftAttachment({ browserStateId: "shared", attachmentId: uploadId, owner }),
    { name: "repo.zip", path: "/cache/repo.zip" });
  const request = seen as { url: URL; body: string } | null;
  assert.equal(request?.body, "zip bytes");
  assert.deepEqual(Object.fromEntries(request?.url.searchParams ?? []), {
    "wb-daemon": daemonId, threadId: "thread-1", uploadId, name: "repo.zip",
  });
  assert.equal(f.retained(), 0);
});

test("images, unknown daemons and daemon refusals never report a path", async () => {
  const f = fixture(() => Response.json({ error: "Files can only be attached to an unsettled thread." }, { status: 400 }));
  await assert.rejects(f.transfers.deliverDraftAttachment({ browserStateId: "shared", attachmentId: "image", owner }), /unavailable/u);
  await assert.rejects(f.transfers.deliverDraftAttachment({
    browserStateId: "shared", attachmentId: uploadId, owner: { ...owner, daemonRegistrationId: "other" },
  }), /unknown/u);
  await assert.rejects(f.transfers.deliverDraftAttachment({ browserStateId: "shared", attachmentId: uploadId, owner }),
    /unsettled thread/u);
  assert.equal(f.retained(), 0);
});
