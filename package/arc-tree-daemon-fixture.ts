/*
 * Exports:
 * - startArcTreeDaemon: a fake Workbench daemon over HTTP for arc tree tests, holding one repository at one baseline: held
 *   listings naming one write stamp, digest frames of the held paths whose disk bytes differ, baseline tree reads, a view
 *   listing of the held threads with their parents, ref view answers naming no stamp, and sibling claims that bump the
 *   stamp first, as a write lease would. Records every request.
 */
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type test from "node:test";
import { publishDaemonEndpoint } from "../shared/process/workbench-daemon-endpoint";
import { ARC_HELD_FRAME_TYPE, encodeArcHeldFrame } from "./arc-held-wire.mjs";

interface ArcTreeDaemonRequest {
  action: string;
  /** Absent for base and ref view reads and the view listing. */
  threadId?: string;
  /** A ref view's commit; its answers name no write stamp, as a commit never gains claims. */
  ref?: string;
  include?: "live" | "proposed" | "sealed";
  paths?: string[];
  diskDigests?: Record<string, Record<string, string | null>>;
}

const digest = (bytes: Buffer | null) => bytes === null ? null : createHash("sha256").update(bytes).digest("hex");

/** `baseline` maps every repository-relative path the baseline tree knows to its bytes, null where it lacks them. */
export async function startArcTreeDaemon(t: test.TestContext, { root, data, held, baseline, parents = {} }: {
  root: string;
  data: string;
  /** A null thread owns a ref view's paths. */
  held: Array<{ threadId: string | null; paths: string[] }>;
  baseline: Record<string, string | null>;
  /** Listed threads' parents, by thread id. */
  parents?: Record<string, string>;
}) {
  const stamp = path.join(data, "write-stamp");
  let bumps = 0;
  const bump = async () => { await fs.writeFile(stamp, createHash("sha256").update(String(++bumps)).digest("hex").slice(0, 32)); };
  await fs.mkdir(data, { recursive: true });
  await bump();
  const requests: ArcTreeDaemonRequest[] = [];
  const bytes = (relative: string) => baseline[relative] == null ? null : Buffer.from(baseline[relative]);
  const repository = () => ({ baseline: "a".repeat(40), head: null, held: held.map(entry => ({ ...entry, paths: [...entry.paths] })), repoRoot: root });
  const frame = (response: http.ServerResponse, fields: object, files: Array<{ repository: number; path: string; contents: Buffer | null }>) => {
    response.setHeader("Content-Type", ARC_HELD_FRAME_TYPE);
    response.end(Buffer.concat(encodeArcHeldFrame({ ...fields, repositories: [repository()], files })));
  };
  const handle = async (request: http.IncomingMessage, response: http.ServerResponse) => {
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)).toString()) as ArcTreeDaemonRequest;
    requests.push(body);
    if (body.action === "arcViews") {
      response.setHeader("Content-Type", "application/json");
      return response.end(JSON.stringify({ views: held.flatMap(({ threadId, paths }) => threadId === null ? [] : [{
        threadId, title: `${threadId} title`, intent: null, heldPaths: paths.length, parentThreadId: parents[threadId] ?? null,
      }]) }));
    }
    if (body.action === "arcTreeFiles") return frame(response, {}, (body.paths ?? []).map(relative => ({ repository: 0, path: relative, contents: bytes(relative) })));
    const stamps = body.ref === undefined ? { writeStamps: [stamp] } : {};
    if (body.diskDigests) {
      const disk = body.diskDigests[root] ?? {};
      return frame(response, stamps, held.flatMap(({ paths }) => paths)
        .filter(relative => !Object.hasOwn(disk, relative) || disk[relative] !== digest(bytes(relative)))
        .map(relative => ({ repository: 0, path: relative, contents: bytes(relative) })));
    }
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ repositories: [repository()], ...stamps }));
  };
  const server = http.createServer((request, response) => void handle(request, response));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  await publishDaemonEndpoint(path.join(data, "daemon/runtime.json"), {
    version: 1, pid: 1, instanceId: "00000000-0000-4000-8000-000000000001", origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  });
  return {
    env: { WORKBENCH_DATA_ROOT: data, WORKBENCH_THREAD_ID: "caller" },
    requests,
    /** Another thread claims baseline paths; the stamp changes before the claim lands, as under a write lease. */
    async claim(threadId: string, paths: string[]) {
      await bump();
      held.push({ threadId, paths });
    },
  };
}
