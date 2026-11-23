/* No production exports. Protects that html renders as readable markdown or plain text, keeping structure and dropping noise. */
import assert from "node:assert/strict";
import test from "node:test";
import { parse } from "parse5";

import { renderHtml, type HtmlRenderOptions } from "./html-markdown";

function render(body: string, options: Partial<HtmlRenderOptions> = {}) {
  const document = parse(`<!doctype html><html><head></head><body>${body}</body></html>`);
  const html = document.childNodes.find(node => "tagName" in node && node.tagName === "html");
  const bodyElement = html && "childNodes" in html ? html.childNodes.find(node => "tagName" in node && node.tagName === "body") : undefined;
  assert.ok(bodyElement && "childNodes" in bodyElement);
  return renderHtml(bodyElement.childNodes, { format: "markdown", baseUrl: null, dropPageChrome: false, ...options });
}

test("nested lists keep their nesting, numbering and item text", () => {
  const { output } = render(`
    <ol start="3"><li>Install <code>wb</code><ul><li>on <b>Linux</b></li><li>on Windows</li></ul></li><li>Run it</li></ol>`);
  assert.equal(output, "3. Install `wb`\n   - on **Linux**\n   - on Windows\n4. Run it");
});

test("preformatted code keeps its whitespace and language, with a fence longer than any backticks inside", () => {
  const { output } = render(`<pre><code class="language-ts">if (a) {\n  b();\n}\nconst s = \`\`\`;</code></pre>`);
  assert.equal(output, "````ts\nif (a) {\n  b();\n}\nconst s = ```;\n````");
});

test("tables become pipe tables with a header row, escaped pipes and padded short rows", () => {
  const { output } = render(`
    <table><thead><tr><th>Flag</th><th>Meaning</th></tr></thead>
    <tbody><tr><td><code>-a</code></td><td>all | any</td></tr><tr><td>-b</td></tr></tbody></table>`);
  assert.equal(output, "| Flag | Meaning |\n| --- | --- |\n| `-a` | all \\| any |\n| -b |  |");
});

test("links and images resolve against the base url; in-page and script links keep only their text", () => {
  const { output } = render(
    `<p>See <a href="../guide#setup">the guide</a>, <a href="#top">top</a>, <a href="javascript:void(0)">menu</a>
    <img src="/logo.png" alt="Logo"></p>`,
    { baseUrl: new URL("https://docs.example.test/learn/page") },
  );
  assert.equal(output, "See [the guide](https://docs.example.test/guide#setup), top, menu ![Logo](https://docs.example.test/logo.png)");
});

test("scripts, hidden nodes and navigation drop; page chrome drops only around a body-rooted page", () => {
  const body = `<nav>Menu</nav><header>Site</header><script>x()</script><p hidden>secret</p><p aria-hidden="true">icon</p>
    <p>Body text</p><aside>Related</aside><footer>Copyright</footer>`;
  assert.equal(render(body, { dropPageChrome: true }).output, "Body text");
  assert.equal(render(body).output, "Site\n\nBody text\n\nRelated\n\nCopyright");
});

test("text format drops markdown syntax but keeps list markers and table cells", () => {
  const { output } = render(`<h2>Usage</h2><p><em>Very</em> <a href="https://x.test">useful</a></p><ul><li>one</li></ul>
    <table><tr><td>a</td><td>b</td></tr></table>`, { format: "text" });
  assert.equal(output, "Usage\n\nVery useful\n\n- one\n\na | b");
});

test("headings record where they start in the output", () => {
  const { output, anchors } = render("<p>Intro</p><h2>First</h2><p>a</p><div><h3>Inner</h3></div>");
  assert.deepEqual(anchors.map(anchor => ({ ...anchor, text: output.slice(anchor.offset, anchor.offset + anchor.heading.length + anchor.depth + 1) })), [
    { depth: 2, heading: "First", offset: 7, text: "## First" },
    { depth: 3, heading: "Inner", offset: 20, text: "### Inner" },
  ]);
});
