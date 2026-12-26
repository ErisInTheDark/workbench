/* No production exports. Protect web search rotation: providers turned off, sticky picks, failover and benching. */
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { WebSearchResult } from "workbench-shared/workbench/web/web-tool-results";
import WorkbenchWebController from "./WorkbenchWebController.ts";

type Answer = WebSearchResult[] | Error;

/** Each provider answers from `answers`; Math.random 0 picks the first remaining candidate, 0.999 the last. */
function fixture(ids: string[], options: { excluded?: string[] } = {}) {
  let excluded = options.excluded ?? [];
  const answers = new Map<string, Answer>(ids.map(id => [id, [{ url: `https://${id}.test` }]]));
  const queried: string[] = [];
  const controller = new WorkbenchWebController({
    settings: {
      readWebSearchExcluded: async () => excluded,
      replaceWebSearchExcluded: async next => { excluded = [...next]; },
    },
    files: { download: async () => { throw new Error("unused"); }, findDownload: async () => null },
    backend: async use => await use({
      providers: async () => ids.map(id => ({ id, name: id.toUpperCase() })),
      query: async ({ providerID }) => {
        queried.push(providerID);
        const answer = answers.get(providerID)!;
        if (answer instanceof Error) throw answer;
        return { providerID, results: answer };
      },
    }),
  });
  return {
    controller, queried, answers,
    async search(t: TestContext, dice: number) {
      queried.length = 0;
      t.mock.method(Math, "random", () => dice);
      try {
        return await controller.search("query", new AbortController().signal);
      } finally {
        t.mock.restoreAll();
      }
    },
  };
}

test("searches never try providers turned off, and stick with the provider that worked", async t => {
  const web = fixture(["a", "b", "c"], { excluded: ["c"] });
  assert.equal((await web.search(t, 0.999)).structuredContent.provider.id, "b");
  assert.deepEqual(web.queried, ["b"]);
  assert.equal((await web.search(t, 0)).structuredContent.provider.id, "b");
  assert.deepEqual(web.queried, ["b"]);
});

test("a provider that finds nothing or errors fails over and stays benched", async t => {
  const web = fixture(["a", "b", "c"]);
  web.answers.set("c", []);
  assert.equal((await web.search(t, 0.999)).structuredContent.provider.id, "b");
  assert.deepEqual(web.queried, ["c", "b"]);
  web.answers.set("c", [{ url: "https://c.test" }]);
  web.answers.set("b", new Error("rate limited"));
  assert.equal((await web.search(t, 0.999)).structuredContent.provider.id, "a");
  assert.deepEqual(web.queried, ["b", "a"]);
});

test("a query every provider finds nothing for benches nobody and keeps the sticky pick", async t => {
  const web = fixture(["a", "b"]);
  await web.search(t, 0);
  web.answers.set("a", []);
  web.answers.set("b", []);
  const empty = await web.search(t, 0);
  assert.deepEqual(empty.structuredContent.results, []);
  assert.deepEqual(web.queried, ["a", "b"]);
  web.answers.set("a", [{ url: "https://a.test" }]);
  assert.equal((await web.search(t, 0.999)).structuredContent.provider.id, "a");
});

test("searches every provider fails name each failure", async t => {
  const web = fixture(["a", "b"]);
  web.answers.set("a", new Error("bad key"));
  web.answers.set("b", new Error("quota used"));
  await assert.rejects(web.search(t, 0), (error: Error) => /A: bad key/.test(error.message) && /B: quota used/.test(error.message));
});

test("settings refuse to turn every provider off", async () => {
  const { controller } = fixture(["a", "b"]);
  const signal = new AbortController().signal;
  await assert.rejects(controller.updateSettings({ excluded: ["a", "b"] }, signal), /at least one/);
  assert.deepEqual(await controller.updateSettings({ excluded: ["b"] }, signal), {
    state: "ready", providers: [{ id: "a", name: "A" }, { id: "b", name: "B" }], excluded: ["b"],
  });
});
