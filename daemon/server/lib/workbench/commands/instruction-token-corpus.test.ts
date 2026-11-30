/* Exports: none. Tests protect resolved instruction sources, sections, and source-only syntax stripping. */
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import path from "node:path";
import { test } from "node:test";

import {
  buildProjectInstructionTokenCorpus,
  buildWorkbenchInstructionTokenCorpus,
} from "./instruction-token-corpus";

test("counts builtin skill catalogue entries without skill bodies", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-token-skills-");
  try {
    const skillDir = path.join(temporary.path, "skills", "builtin", "spark");
    await mkdir(skillDir, { recursive: true });
    const skillPath = path.join(skillDir, "SKILL.md");
    await writeFile(path.join(temporary.path, "base.md"), "base instructions");
    await writeFile(skillPath, "---\nname: spark\ndescription: Sparkle work.\n---\nfirst body");
    const first = await buildWorkbenchInstructionTokenCorpus(temporary.path);
    assert.match(first.content, /spark/u);
    assert.match(first.content, /Sparkle work/u);
    assert.doesNotMatch(first.content, /first body/u);
    await writeFile(skillPath, "---\nname: spark\ndescription: Sparkle work.\n---\na different and longer body");
    const second = await buildWorkbenchInstructionTokenCorpus(temporary.path);
    assert.equal(second.content, first.content);
    await writeFile(skillPath, "---\nname: spark\ndescription: Different trigger.\n---\nfirst body");
    const third = await buildWorkbenchInstructionTokenCorpus(temporary.path);
    assert.notEqual(third.content, first.content);
  } finally {
    await temporary.dispose();
  }
});

test("builds one deterministic corpus without authoring or control syntax", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-instruction-tokens-");
  const root = temporary.path;
  try {
    await mkdir(path.join(root, "nested"));
    await writeFile(path.join(root, "z.md"), [
      "---",
      "name: hidden",
      "---",
      "Preamble z.",
      "## Z policy",
      "<available:thing>",
      "Keep z.",
      "</available:thing>",
      "<link href=\"./nested/*\" />",
      "{workbench.rendering}",
    ].join("\n"));
    await writeFile(path.join(root, "nested", "a.md"), [
      "Preamble a.",
      "# A policy",
      "Keep a.",
      "<!-- failure rationale",
      "on two lines -->",
      "<custom-tag value=\"hidden\">Keep inner.</custom-tag>",
      "{{runtime.value}}",
    ].join("\n"));
    await writeFile(path.join(root, "nested", "ignored.template.md"), "Do not count this authoring guide.");
    await writeFile(path.join(root, "ignored.txt"), "Do not count this file.");

    const corpus = await buildWorkbenchInstructionTokenCorpus(root);

    assert.deepEqual(corpus.files, ["nested/a.md", "z.md"]);
    assert.equal(corpus.content, [
      "Preamble a.",
      "# A policy",
      "Keep a.",
      "",
      "",
      "Keep inner.",
      "",
      "Preamble z.",
      "## Z policy",
      "",
      "Keep z.",
    ].join("\n"));
    assert.deepEqual(corpus.sources.map(({ path, sections }) => ({
      path,
      sections: sections.map(({ endLine, heading, startLine }) => ({ endLine, heading, startLine })),
    })), [
      {
        path: "nested/a.md",
        sections: [
          { endLine: 1, heading: null, startLine: 1 },
          { endLine: 7, heading: "# A policy", startLine: 2 },
        ],
      },
      {
        path: "z.md",
        sections: [
          { endLine: 4, heading: null, startLine: 1 },
          { endLine: 10, heading: "## Z policy", startLine: 5 },
        ],
      },
    ]);
    assert.doesNotMatch(corpus.content, /available|failure rationale|runtime\.value|workbench\.rendering|nested\/\*|custom-tag|authoring guide|\{\}/u);
  } finally {
    await temporary.dispose();
  }
});

test("builds the active cwd-owned AGENTS tree without source comments", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("project-instruction-tokens-");
  const root = temporary.path;
  const cwd = path.join(root, "nested");
  try {
    await mkdir(cwd);
    await Promise.all([
      writeFile(path.join(root, "AGENTS.md"), "root rule\n<!-- source note -->\n<link href=\"./leaf\" />\n```md\n<!-- literal example -->\n```"),
      writeFile(path.join(root, "leaf.md"), "# Inactive\nbase leaf"),
      writeFile(path.join(root, "leaf.override.md"), "leaf preamble\n## Active leaf\nactive leaf"),
      writeFile(path.join(cwd, "AGENTS.md"), "nested base"),
      writeFile(path.join(cwd, "AGENTS.override.md"), "## Nested\nnested active"),
      writeFile(path.join(cwd, "AGENTS.local.md"), "local rule\n<!-- local source note -->\n<link href=\"./local-leaf\" />"),
      writeFile(path.join(cwd, "local-leaf.md"), "imported local rule"),
    ]);

    const corpus = await buildProjectInstructionTokenCorpus({
      cwd,
      roots: [{ rootPath: root }],
    });

    assert.ok(corpus.content.indexOf("root rule") < corpus.content.indexOf("active leaf"));
    assert.ok(corpus.content.indexOf("active leaf") < corpus.content.indexOf("nested active"));
    assert.ok(corpus.content.indexOf("nested active") < corpus.content.indexOf("local rule"));
    assert.ok(corpus.content.indexOf("local rule") < corpus.content.indexOf("imported local rule"));
    assert.match(corpus.content, /<!-- literal example -->/u);
    assert.doesNotMatch(corpus.content, /source note|base leaf|nested base|\{\.\/(?:local-)?leaf\}/u);
    assert.deepEqual(corpus.files, [
      "AGENTS.md",
      "leaf.override.md",
      "nested/AGENTS.local.md",
      "nested/AGENTS.override.md",
      "nested/local-leaf.md",
    ]);
    assert.deepEqual(
      corpus.sources.find(({ path }) => path === "leaf.override.md")?.sections
        .map(({ endLine, heading, startLine }) => ({ endLine, heading, startLine })),
      [
        { endLine: 1, heading: null, startLine: 1 },
        { endLine: 3, heading: "## Active leaf", startLine: 2 },
      ],
    );
  } finally {
    await temporary.dispose();
  }
});
