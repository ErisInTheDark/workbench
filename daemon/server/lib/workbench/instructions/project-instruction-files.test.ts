/* Exports: none. Tests protect project AGENTS ownership, ordering, provenance, overrides, worktree additions, imports, freshness, root bounds,
 * and the supplement for harnesses that read AGENTS.md raw. */

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import path from "node:path";
import { test } from "node:test";

import type { WorkbenchProjectRoot } from "workbench-shared/types";
import { withInstructionDrafts } from "./instruction-draft-test-fixtures";
import {
  buildProjectInstructionContent,
  buildProjectInstructionContentWithSources,
  buildProjectInstructionSupplement,
} from "./project-instruction-files";

async function write(rootPath: string, relativePath: string, content: string) {
  const filePath = path.join(rootPath, relativePath);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, "utf8");
}

const link = (href: string) => `<link href="./${href}" />`;

async function withProject(run: (rootPath: string) => Promise<void>) {
  const temporary = await WorkbenchTemporaryDirectory.create("project-instruction-files-");
  const rootPath = temporary.path;
  try {
    await run(rootPath);
  } finally {
    await temporary.dispose();
  }
}

function root(rootPath: string, id = "project"): WorkbenchProjectRoot {
  return {
    id,
    isPrimary: true,
    name: id,
    relativePath: id,
    rootPath,
  };
}

test("resolves the owning root-to-cwd chain with active imports and no source narration", async () => {
  await withProject(async (rootPath) => {
    const cwd = path.join(rootPath, "packages", "app");
    await Promise.all([
      write(rootPath, "AGENTS.md", `root\n${link("rules/base")}\n${link("rules/*")}`),
      write(rootPath, "rules/base.md", "base rule"),
      write(rootPath, "rules/base.override.md", "overridden base"),
      write(rootPath, "rules/a.md", "glob a"),
      write(rootPath, "rules/b.md", "glob b"),
      write(rootPath, "packages/AGENTS.md", "unused package base"),
      write(rootPath, "packages/AGENTS.override.md", "package override"),
      write(rootPath, "packages/app/AGENTS.md", "app rule"),
    ]);

    const context = {
      cwd,
      roots: [root(rootPath)],
    };
    const expected = [
      "root",
      "overridden base",
      "glob a",
      "",
      "glob b",
      "",
      "overridden base",
      "",
      "package override",
      "",
      "app rule",
    ].join("\n");
    assert.equal(await buildProjectInstructionContent(context), expected);
    const rendered = await buildProjectInstructionContentWithSources(context);
    assert.equal(rendered?.content, expected);
    assert.deepEqual([
      ...new Set(rendered?.sources.map(({ absolutePath }) => (
        path.relative(rootPath, absolutePath).replaceAll("\\", "/")
      ))),
    ].sort(), [
      "AGENTS.md",
      "packages/AGENTS.override.md",
      "packages/app/AGENTS.md",
      "rules/a.md",
      "rules/b.md",
      "rules/base.override.md",
    ]);
  });
});

test("agents receive claimed project instructions as accepted while unclaimed edits apply as saved", async () => {
  await withProject(async (rootPath) => {
    await Promise.all([
      write(rootPath, "AGENTS.md", `agent draft root\n${link("rules/*")}`),
      write(rootPath, "rules/user.md", "user edit"),
      write(rootPath, "rules/agent-new.md", "agent new rule"),
      write(rootPath, "nested/AGENTS.md", "agent new nested"),
    ]);
    const context = { cwd: path.join(rootPath, "nested"), roots: [root(rootPath)] };
    await withInstructionDrafts(rootPath, {
      "AGENTS.md": `accepted root\n${link("rules/*")}`,
      "rules/agent-new.md": null,
      "rules/agent-deleted.md": "accepted deleted rule",
      "nested/AGENTS.md": null,
    }, async () => {
      assert.equal(
        await buildProjectInstructionContent(context),
        ["accepted root", "accepted deleted rule", "", "user edit"].join("\n"),
      );
      assert.equal(
        (await buildProjectInstructionContentWithSources(context, "worktree"))?.content,
        ["agent draft root", "agent new rule", "", "user edit", "", "agent new nested"].join("\n"),
      );
    });
  });
});

test("appends local instructions after each selected main file, including local-only directories", async () => {
  await withProject(async (rootPath) => {
    const cwd = path.join(rootPath, "nested");
    await Promise.all([
      write(rootPath, "AGENTS.md", link("missing-inactive-import")),
      write(rootPath, "AGENTS.override.md", `root override\n${link("main-rule")}`),
      write(rootPath, "main-rule.md", "imported main rule"),
      write(rootPath, "AGENTS.local.md", `root local\n${link("local-rule")}`),
      write(rootPath, "local-rule.md", "imported local rule"),
      write(rootPath, "nested/AGENTS.local.md", "nested local"),
    ]);
    const context = { cwd, roots: [root(rootPath)] };
    const rendered = await buildProjectInstructionContentWithSources(context);
    assert.ok(rendered);
    const rules = ["root override", "imported main rule", "root local", "imported local rule", "nested local"];
    let previous = -1;
    for (const rule of rules) {
      const index = rendered.content.indexOf(rule);
      assert.ok(index > previous, `${rule} must follow the preceding instruction`);
      previous = index;
    }
    for (const source of rendered.sources) {
      const text = rendered.content.slice(source.outputStart, source.outputEnd);
      assert.equal(text, source.sourceContent.slice(source.sourceStart, source.sourceStart + text.length));
    }
    assert.ok(rendered.sources.some(({ absolutePath }) => absolutePath === path.join(cwd, "AGENTS.local.md")));

    await write(rootPath, "AGENTS.local.md", "revised local");
    const revised = await buildProjectInstructionContent(context);
    assert.match(revised ?? "", /revised local/u);
    assert.doesNotMatch(revised ?? "", /root local|imported local rule/u);
  });
});

test("loads a standalone override through the normal import parser", async () => {
  await withProject(async (rootPath) => {
    await Promise.all([
      write(rootPath, "AGENTS.override.md", link("rule")),
      write(rootPath, "rule.md", "standalone override rule"),
    ]);
    assert.equal(await buildProjectInstructionContent({ cwd: rootPath, roots: [root(rootPath)] }), "standalone override rule");
  });
});

test("local imports retain missing-file and root-boundary failures", async () => {
  await withProject(async (rootPath) => {
    const context = { cwd: rootPath, roots: [root(rootPath)] };
    await write(rootPath, "AGENTS.local.md", link("missing"));
    await assert.rejects(
      buildProjectInstructionContent(context),
      /does not exist in project instructions[\s\S]*AGENTS\.local\.md -> missing/u,
    );
    await write(rootPath, "AGENTS.local.md", link("../outside"));
    await assert.rejects(buildProjectInstructionContent(context), /escapes project instructions/u);
    await write(rootPath, "AGENTS.local.md", " \n ");
    assert.equal(await buildProjectInstructionContent(context), null);
  });
});

test("the supplement for a harness reading AGENTS.md raw holds only linked and worktree-local files", async () => {
  await withProject(async (rootPath) => {
    const cwd = path.join(rootPath, "nested");
    const context = { cwd, roots: [root(rootPath)] };
    await Promise.all([
      write(rootPath, "AGENTS.md", `root own text\n${link("rules/a")}\nroot middle\n${link("rules/b")}`),
      write(rootPath, "rules/a.md", `linked a\n${link("deep")}`),
      write(rootPath, "rules/deep.md", "nested import"),
      write(rootPath, "rules/b.md", "linked b"),
      write(rootPath, "nested/AGENTS.md", "nested own text"),
    ]);
    const supplement = await buildProjectInstructionSupplement(context) ?? "";
    for (const text of ["linked a", "nested import", "linked b"]) assert.match(supplement, new RegExp(text, "u"));
    assert.doesNotMatch(supplement, /root own text|root middle|nested own text/u);
    assert.ok(supplement.indexOf("linked a") < supplement.indexOf("linked b"));

    await write(rootPath, "nested/AGENTS.local.md", "local only");
    assert.match(await buildProjectInstructionSupplement(context) ?? "", /local only/u);
  });
});

test("the supplement is empty when AGENTS.md links nothing and no local file exists", async () => {
  await withProject(async (rootPath) => {
    await write(rootPath, "AGENTS.md", "plain rules");
    assert.equal(await buildProjectInstructionSupplement({ cwd: rootPath, roots: [root(rootPath)] }), null);
  });
});

test("uses the deepest overlapping workspace root", async () => {
  await withProject(async (rootPath) => {
    const nestedRoot = path.join(rootPath, "nested");
    const cwd = path.join(nestedRoot, "cwd");
    await Promise.all([
      write(rootPath, "AGENTS.md", "outer rule"),
      write(nestedRoot, "AGENTS.md", "inner rule"),
      fs.mkdir(cwd, { recursive: true }),
    ]);

    assert.equal(await buildProjectInstructionContent({
      cwd,
      roots: [root(rootPath, "outer"), root(nestedRoot, "inner")],
    }), "inner rule");
  });
});

test("reads project instructions fresh for each generation", async () => {
  await withProject(async (rootPath) => {
    await write(rootPath, "AGENTS.md", link("current"));
    await write(rootPath, "current.md", "revision one");
    const context = { cwd: rootPath, roots: [root(rootPath)] };

    assert.equal(await buildProjectInstructionContent(context), "revision one");
    await write(rootPath, "current.override.md", "revision two");
    assert.equal(await buildProjectInstructionContent(context), "revision two");
  });
});

test("reports missing imports, cycles, empty globs, and root escapes with their chains", async () => {
  await withProject(async (rootPath) => {
    const context = { cwd: rootPath, roots: [root(rootPath)] };

    await write(rootPath, "AGENTS.md", link("missing"));
    await assert.rejects(
      buildProjectInstructionContent(context),
      /does not exist in project instructions[\s\S]*AGENTS\.md -> missing/u,
    );

    await Promise.all([
      write(rootPath, "AGENTS.md", link("cycle-a")),
      write(rootPath, "cycle-a.md", link("cycle-b")),
      write(rootPath, "cycle-b.md", link("cycle-a")),
    ]);
    await assert.rejects(
      buildProjectInstructionContent(context),
      /cycle detected in project instructions[\s\S]*AGENTS\.md -> cycle-a\.md -> cycle-b\.md -> cycle-a\.md/u,
    );

    await write(rootPath, "AGENTS.md", link("empty/*"));
    await assert.rejects(
      buildProjectInstructionContent(context),
      /glob is empty in project instructions[\s\S]*AGENTS\.md -> empty\/\*/u,
    );

    await write(rootPath, "AGENTS.md", link("../outside"));
    await assert.rejects(
      buildProjectInstructionContent(context),
      /escapes project instructions[\s\S]*AGENTS\.md -> \.\/\.\.\/outside/u,
    );
  });
});
