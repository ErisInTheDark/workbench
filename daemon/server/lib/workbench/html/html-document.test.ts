/* No production exports. Protects which part of a page counts as its content and how headings divide it into sections. */
import assert from "node:assert/strict";
import test from "node:test";

import HtmlDocument from "./html-document";

const page = (body: string, head = "<title>Guide – Docs</title>") => `<!doctype html><html><head>${head}</head><body>${body}</body></html>`;

test("main content wins over site chrome, and a body-rooted page drops its header, footer and asides", () => {
  const withMain = new HtmlDocument(page("<header>Site</header><main><header><h1>Guide</h1></header><p>Body</p></main><footer>F</footer>"), null);
  assert.equal(withMain.render("text").output, "Guide\n\nBody");
  const bodyRooted = new HtmlDocument(page("<header>Site</header><p>Body</p><aside>Ad</aside><footer>F</footer>"), null);
  assert.equal(bodyRooted.render("text").output, "Body");
  assert.equal(bodyRooted.title, "Guide – Docs");
  assert.equal(new HtmlDocument(page("<h1>Only heading</h1>", ""), null).title, "Only heading", "the first h1 names an untitled page");
});

test("a section runs to the next heading at its level or higher, holding its subsections", () => {
  const document = new HtmlDocument(page(`<main>
    <p>Intro</p>
    <h2>Install</h2><p>Get it</p>
    <h3>Linux</h3><p>apt</p>
    <h2>Use</h2><p>Run it</p>
  </main>`), null);
  const { output, sections } = document.render("markdown");
  const text = (ref: string) => {
    const section = sections.find(candidate => candidate.ref === ref)!;
    return output.slice(section.start, section.end).trim();
  };
  assert.deepEqual(sections.map(({ ref, depth, heading }) => ({ ref, depth, heading })), [
    { ref: "s1", depth: 2, heading: "Install" }, { ref: "s2", depth: 3, heading: "Linux" }, { ref: "s3", depth: 2, heading: "Use" },
  ]);
  assert.equal(text("s1"), "## Install\n\nGet it\n\n### Linux\n\napt");
  assert.equal(text("s2"), "### Linux\n\napt");
  assert.equal(text("s3"), "## Use\n\nRun it");
  assert.deepEqual(
    document.render("text").sections.map(({ ref, heading }) => ({ ref, heading })),
    sections.map(({ ref, heading }) => ({ ref, heading })),
    "refs name the same sections in every format",
  );
});

test("relative links resolve against the page's base element, else the url it came from", () => {
  const based = new HtmlDocument(page('<p><a href="b">x</a></p>', '<base href="https://cdn.example.test/docs/">'), "https://site.example.test/a/");
  assert.equal(based.render("markdown").output, "[x](https://cdn.example.test/docs/b)");
  const plain = new HtmlDocument(page('<p><a href="b">x</a></p>'), "https://site.example.test/a/");
  assert.equal(plain.render("markdown").output, "[x](https://site.example.test/a/b)");
});
