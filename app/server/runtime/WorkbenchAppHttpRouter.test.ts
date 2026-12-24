/*
 * No production exports. Tests protect client-log admission, SPA and launch serving, and API ownership.
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import WorkbenchTemporaryDirectory from "../../../shared/WorkbenchTemporaryDirectory";
import path from "node:path";
import test from "node:test";

import HttpServer from "workbench-shared/http/HttpServer";

import WorkbenchProcessLogger from "workbench-shared/process/WorkbenchProcessLogger";
import type WorkbenchBrowserStateRegistry from "../state/WorkbenchBrowserStateRegistry.ts";
import WorkbenchAppHttpRouter from "./WorkbenchAppHttpRouter.ts";

async function fixtureRouter(
  errors: string[],
  appOrigin = "http://127.0.0.1:43210",
  lines: string[] = [],
  onLine: () => void = () => {},
) {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-app-router-");
  const output = temporary.path;
  await mkdir(path.join(output, "tab-icons"), { recursive: true });
  await writeFile(path.join(output, "index.html"), "<main>app</main>", "utf8");
  await writeFile(path.join(output, "tab-icons", "default-256.png"), "icon", "utf8");
  const state = {} as WorkbenchBrowserStateRegistry;
  return new WorkbenchAppHttpRouter({
    appPort: {
      read: () => ({
        appOrigin,
        currentPort: Number(new URL(appOrigin).port),
        editable: true,
        source: "random",
      }),
      update: async () => ({
        appOrigin: "http://127.0.0.1:43211",
        currentPort: 43_211,
        editable: true,
        source: "setting",
      }),
    },
    logger: new WorkbenchProcessLogger({
      color: false,
      writeError: (value) => errors.push(value),
      writeOutput: (value) => { lines.push(value); onLine(); },
    }),
    outputDirectoryPath: output,
    state,
  });
}

test("logs ordinary app requests without leaking request paths or query values", async context => {
  const lines: string[] = [];
  const logged = Promise.withResolvers<void>();
  const router = await fixtureRouter([], undefined, lines, () => logged.resolve());
  await router.start();
  context.after(() => router.close());
  const server = new HttpServer({ hostname: "127.0.0.1", handleRequest: (request, response) => router.handle(request, response) });
  context.after(() => server.close());
  const { url } = await server.start();
  const response = await fetch(`${url}/private/thread-secret?token=private-token`);
  assert.equal(response.status, 200);
  await response.text();
  await logged.promise;
  assert.equal(lines.length, 1);
  assert.doesNotMatch(lines.join(""), /thread-secret|private-token/u);
});

test("admits bounded browser logs under the client domain", async (context) => {
  const errors: string[] = [];
  const router = await fixtureRouter(errors);
  await router.start();
  context.after(() => router.close());
  const server = new HttpServer({ handleRequest: (request, response) => router.handle(request, response), hostname: "127.0.0.1" });
  context.after(async () => await server.close());
  const { url } = await server.start();
  const response = await fetch(`${url}/api/workbench-client-log`, {
    body: JSON.stringify({ entries: [{ level: "warn", message: "hello" }] }),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  assert.equal(response.status, 202);
  assert.match(errors[0] ?? "", / client {2}CLIENT browser warning \(hello\)/u);
  assert.equal((await fetch(`${url}/api/workbench-client-log`, { body: "{", method: "POST" })).status, 400);
});

test("admits structured browser records and drops only the bad entries of a batch", async (context) => {
  const lines: string[] = [];
  const router = await fixtureRouter([], undefined, lines);
  await router.start();
  context.after(() => router.close());
  const server = new HttpServer({ handleRequest: (request, response) => router.handle(request, response), hostname: "127.0.0.1" });
  context.after(async () => await server.close());
  const { url } = await server.start();
  const response = await fetch(`${url}/api/workbench-client-log`, {
    body: JSON.stringify({ entries: [
      { level: "info", message: "nope" },
      { subject: "url replace", status: "replaced", detail: "selection a -> all", trace: "at loadView (WorkbenchClient.ts:895)" },
    ] }),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { accepted: 1 });
  const logged = lines.join("");
  assert.match(logged, /CLIENT url replace replaced \(selection a -> all\)/u);
  assert.match(logged, /CLIENT url replace .*at loadView \(WorkbenchClient\.ts:895\)/u);
  assert.doesNotMatch(logged, /nope/u);
});

test("serves SPA and launch routes while unknown APIs return not found", async (context) => {
  const errors: string[] = [];
  const router = await fixtureRouter(errors);
  await router.start();
  context.after(() => router.close());
  const server = new HttpServer({ handleRequest: (request, response) => router.handle(request, response), hostname: "127.0.0.1" });
  context.after(async () => await server.close());
  const { url } = await server.start();
  assert.equal(await (await fetch(`${url}/project/one`, { headers: { Accept: "text/html" } })).text(), "<main>app</main>");
  const icon = await fetch(`${url}/tab-icons/default-256.png`);
  assert.equal(icon.headers.get("content-type"), "image/png");
  assert.equal(await icon.text(), "icon");
  const launch = await fetch(`${url}/launch`, { redirect: "manual" });
  assert.equal(launch.headers.get("location"), null);
  assert.equal(await launch.text(), "<main>app</main>");
  const missingApi = await fetch(`${url}/api/projects`);
  assert.equal(missingApi.status, 404);
  assert.deepEqual(await missingApi.json(), { error: "Workbench app route not found." });
});

test("rejects unauthenticated native ingress headers instead of granting localhost authority", async context => {
  const router = await fixtureRouter([]);
  await router.start();
  context.after(() => router.close());
  const server = new HttpServer({ hostname: "127.0.0.1", handleRequest: (request, response) => router.handle(request, response) });
  context.after(() => server.close({ force: true }));
  const { url } = await server.start();
  const response = await fetch(`${url}/launch`, { headers: {
    "x-workbench-network-token": "forged",
    "x-workbench-network-device": "owner",
  } });
  assert.equal(response.status, 403);
  await response.text();
  const localResponse = await fetch(`${url}/launch`);
  assert.equal(localResponse.status, 200);
  await localResponse.text();
});

test("a browser connecting directly over loopback can reach the app's loopback origin for sign-in callbacks", async context => {
  const router = await fixtureRouter([]);
  await router.start();
  context.after(() => router.close());
  const server = new HttpServer({ hostname: "127.0.0.1", handleRequest: (request, response) => router.handle(request, response) });
  context.after(() => server.close());
  const { url } = await server.start();
  const response = await fetch(`${url}/api/workbench-app-port`, {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ port: 43_211 }),
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json() as { loopbackReachable: boolean }).loopbackReachable, true);
});

test("rejects LAN clients before pages or APIs despite forged local headers", async (context) => {
  const errors: string[] = [];
  const router = await fixtureRouter(errors);
  await router.start();
  context.after(() => router.close());
  const server = new HttpServer({
    hostname: "127.0.0.1",
    handleRequest: (request, response) => {
      Object.defineProperty(request.socket, "remoteAddress", { value: "192.168.1.50", configurable: true });
      return router.handle(request, response);
    },
  });
  context.after(async () => await server.close({ force: true }));
  const { url } = await server.start();
  for (const pathname of ["/", "/api/workbench-app-port", "/api/workbench-client-log"]) {
    const response = await fetch(`${url}${pathname}`, {
      headers: { "X-Forwarded-For": "127.0.0.1", Origin: url },
    });
    assert.equal(response.status, 403);
    await response.text();
  }
  assert.deepEqual(errors, []);
});
