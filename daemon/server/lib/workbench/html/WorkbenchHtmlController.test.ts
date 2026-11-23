/*
 * No production exports. Protects that html tools attribute matches to sections, read only the sections asked for (once each,
 * paged), and that a url target fetches only when the thread has no copy, leading its output with that fetch.
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";

import type { WebPage } from "../web/WorkbenchWebController";
import WorkbenchHtmlController from "./WorkbenchHtmlController";

const PAGE = `<!doctype html><html><head><title>Guide</title></head><body><main>
  <h2>Install</h2><p>Install with npm.</p>
  <h3>Linux</h3><p>Use the npm package.</p>
  <h2>Use</h2><p>Run it daily.</p>
</main></body></html>`;

async function setup(savedPages: (file: string) => WebPage[] = () => []) {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-html-");
  const file = path.join(temporary.path, "page.html");
  await writeFile(file, PAGE);
  const pages = savedPages(file);
  const requested: string[] = [];
  const controller = new WorkbenchHtmlController({
    files: { sourceUrl: async () => null },
    pages: {
      page: async (_threadId, url) => {
        requested.push(url);
        const next = pages.shift();
        if (!next) throw new Error("unexpected fetch");
        return next;
      },
    },
  });
  return { controller, file, requested, close: () => temporary.dispose() };
}

const signal = () => new AbortController().signal;
const caller = { cwd: ".", threadId: "thread-a" };

test("find is case-insensitive and names the innermost section holding each match", async () => {
  const { controller, file, close } = await setup();
  try {
    const { structuredContent } = await controller.execute({ action: "find", target: file, pattern: "NPM", ...caller }, signal());
    assert.ok("matches" in structuredContent);
    assert.equal(structuredContent.total, 2);
    assert.deepEqual(structuredContent.matches.map(match => match.ref), ["s1", "s2"]);
  } finally { await close(); }
});

test("read returns chosen sections once each in page order, paged by characters", async () => {
  const { controller, file, close } = await setup();
  try {
    const both = await controller.execute({ action: "read", target: file, sections: ["s3", "s2", "s1"], ...caller }, signal());
    assert.ok("markdown" in both.structuredContent);
    assert.equal(both.structuredContent.markdown,
      "## Install\n\nInstall with npm.\n\n### Linux\n\nUse the npm package.\n\n## Use\n\nRun it daily.");
    const paged = await controller.execute({ action: "read", target: file, sections: ["s3"], limit: 6, ...caller }, signal());
    assert.equal(paged.text, "## Use\n\n[characters 0-6 of 21; continue at offset 6]");
    await assert.rejects(controller.execute({ action: "read", target: file, sections: ["s9"], ...caller }, signal()), /s1-s3/u);
  } finally { await close(); }
});

test("a url target uses the thread's copy, and only a call that fetched leads with that fetch", async () => {
  const url = "https://docs.example.test/guide";
  const { controller, requested, close } = await setup(file => {
    const download = { name: "page.html", path: file, url, contentType: "text/html", bytes: PAGE.length };
    return [{ download, fetched: { path: file, url, contentType: "text/html", bytes: PAGE.length, title: "Guide" } }, { download, fetched: null }];
  });
  try {
    const first = await controller.execute({ action: "outline", target: url, ...caller }, signal());
    assert.match(first.text, /^Fetched https:\/\/docs\.example\.test\/guide to .*\nGuide — https:\/\/docs\.example\.test\/guide\ns1 Install/u);
    assert.equal("fetched" in first.structuredContent && first.structuredContent.fetched?.url, url);
    const second = await controller.execute({ action: "outline", target: url, ...caller }, signal());
    assert.match(second.text, /^Guide — /u);
    assert.equal("fetched" in second.structuredContent, false);
    assert.deepEqual(requested, [url, url]);
    await assert.rejects(controller.execute({ action: "outline", target: url, cwd: ".", threadId: null }, signal()), /managed thread/u);
  } finally { await close(); }
});
