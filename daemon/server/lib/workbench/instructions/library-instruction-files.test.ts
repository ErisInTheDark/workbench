/* No production exports. Tests protect active Workbench Library imports, overrides, runtime opacity, strict slots, and bounded import failures. */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import path from "node:path";
import { test } from "node:test";

import { createLibraryInstructionFileGeneration } from "./library-instruction-files";

async function write(rootPath: string, relativePath: string, content: string) {
  const filePath = path.join(rootPath, relativePath);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, "utf8");
}

const link = (href: string) => `<link href="./${href}" />`;

async function withLibrary(
  run: (rootPath: string) => Promise<void>,
) {
  const temporary = await WorkbenchTemporaryDirectory.create("library-instruction-files-");
  const rootPath = temporary.path;
  try {
    await run(rootPath);
  } finally {
    await temporary.dispose();
  }
}

test("resolves direct, globbed, recursive, and overridden instruction files", async () => {
  await withLibrary(async (rootPath) => {
    await Promise.all([
      write(rootPath, "AGENTS.md", `start\n${link("direct")}\n${link("explicit.md")}\n${link("mechanics/*")}\nend`),
      write(rootPath, "direct.md", "base direct"),
      write(rootPath, "direct.override.md", "override direct"),
      write(rootPath, "empty.md", "base empty"),
      write(rootPath, "empty.override.md", ""),
      write(rootPath, "explicit.md", "explicit file"),
      write(rootPath, "mechanics/a.md", `a: ${link("nested/value")}`),
      write(rootPath, "mechanics/b.md", "base b"),
      write(rootPath, "mechanics/b.override.md", "override b"),
      write(rootPath, "mechanics/nested/value.md", "base nested"),
      write(rootPath, "mechanics/nested/value.override.md", "override nested"),
      write(rootPath, "mechanics/z.template.md", "template must stay out"),
    ]);

    const generation = (await createLibraryInstructionFileGeneration({ rootPath }));
    assert.equal((await generation.read("empty")).content, "");
    assert.equal(await generation.render("AGENTS"), [
      "start",
      "override direct",
      "explicit file",
      "a: override nested",
      "",
      "override b",
      "end",
    ].join("\n"));
  });
});

test("mapped rendering attributes imported output to the active source file", async () => {
  await withLibrary(async (rootPath) => {
    await Promise.all([
      write(rootPath, "AGENTS.md", `start\n${link("mechanics/*")}\nend`),
      write(rootPath, "mechanics/status.md", "base status"),
      write(rootPath, "mechanics/status.override.md", "heading\n<available:thread-status>\nbody"),
    ]);

    const rendered = await (await createLibraryInstructionFileGeneration({ rootPath })).renderWithSources("AGENTS.md");
    const outputStart = rendered.content.indexOf("<available:thread-status>");
    const source = rendered.sources.find((candidate) => (
      candidate.outputStart <= outputStart && candidate.outputEnd > outputStart
    ));

    assert.equal(rendered.content, "start\nheading\n<available:thread-status>\nbody\nend");
    assert.equal(source?.absolutePath, path.join(rootPath, "mechanics/status.override.md"));
    const sourceStart = (source?.sourceStart ?? 0) + outputStart - (source?.outputStart ?? 0);
    assert.equal(source?.sourceContent.slice(sourceStart, sourceStart + "<available:thread-status>".length), "<available:thread-status>");
  });
});

test("runtime values remain opaque after recursive imports", async () => {
  await withLibrary(async (rootPath) => {
    await Promise.all([
      write(rootPath, "AGENTS.md", `{value}\n{unknown}\n${link("leaf")}`),
      write(rootPath, "leaf.md", "leaf {value}"),
      write(rootPath, "secret.md", "must not load"),
    ]);

    const output = await (await createLibraryInstructionFileGeneration({ rootPath })).render("AGENTS.md", {
      value: `${link("secret")}\n{another.slot}`,
    });
    assert.equal(output, [
      link("secret"),
      "{another.slot}",
      "{unknown}",
      `leaf ${link("secret")}`,
      "{another.slot}",
    ].join("\n"));
    assert.doesNotMatch(output, /must not load/u);
  });
});

test("links inside code stay literal examples", async () => {
  await withLibrary(async (rootPath) => {
    await Promise.all([
      write(rootPath, "AGENTS.md", [`use \`${link("leaf")}\` to import`, "```md", link("leaf"), "```", link("leaf")].join("\n")),
      write(rootPath, "leaf.md", "leaf"),
    ]);

    const output = await (await createLibraryInstructionFileGeneration({ rootPath })).render("AGENTS.md");

    assert.equal(output, [`use \`${link("leaf")}\` to import`, "```md", link("leaf"), "```", "leaf"].join("\n"));
  });
});

test("a retired brace import fails with the link spelling and its chain", async () => {
  await withLibrary(async (rootPath) => {
    await Promise.all([
      write(rootPath, "AGENTS.md", link("old")),
      write(rootPath, "old.md", "{./leaf}"),
      write(rootPath, "leaf.md", "leaf"),
    ]);

    await assert.rejects(
      (await createLibraryInstructionFileGeneration({ rootPath })).render("AGENTS.md"),
      /<link href="\.\/leaf" \/>[\s\S]*AGENTS\.md -> old\.md/u,
    );
  });
});

test("strict rendering refuses unfilled prose slots and unused values, leaving code slots alone", async () => {
  await withLibrary(async (rootPath) => {
    await write(rootPath, "brief.md", "task: {task}\nsee `{example}`\nfiles: {files}");
    const generation = await createLibraryInstructionFileGeneration({ rootPath });

    assert.equal(
      await generation.render("brief.md", { task: "fix", files: "a.ts" }, { strict: true }),
      "task: fix\nsee `{example}`\nfiles: a.ts",
    );
    await assert.rejects(
      generation.render("brief.md", { task: "fix", fles: "a.ts" }, { strict: true }),
      /\{files\} has no value[\s\S]*fles is never used/u,
    );
    assert.equal(await generation.render("brief.md", { task: "fix" }), "task: fix\nsee `{example}`\nfiles: {files}");
  });
});

test("rendering reads files without holding the event loop", async () => {
  await withLibrary(async (rootPath) => {
    await Promise.all([
      write(rootPath, "AGENTS.md", `${link("a")}\n${link("mechanics/*")}`),
      write(rootPath, "a.md", "a"),
      write(rootPath, "mechanics/b.md", "b"),
    ]);
    let turned = false;
    setImmediate(() => { turned = true; });

    const output = await (await createLibraryInstructionFileGeneration({ rootPath })).render("AGENTS.md");

    assert.equal(output, "a\nb");
    assert.ok(turned, "the event loop must keep turning while instruction files are read");
  });
});

test("reports missing files, empty globs, path escapes, and cycles with their import chains", async () => {
  await withLibrary(async (rootPath) => {
    await Promise.all([
      write(rootPath, "missing.md", link("nope")),
      write(rootPath, "empty.md", link("nothing/*")),
      write(rootPath, "escape.md", link("../outside")),
      write(rootPath, "cycle-a.md", link("cycle-b")),
      write(rootPath, "cycle-b.md", link("cycle-a")),
    ]);
    const generation = (await createLibraryInstructionFileGeneration({ rootPath }));

    await assert.rejects(
      generation.render("missing.md"),
      /does not exist[\s\S]*missing\.md -> nope/u,
    );
    await assert.rejects(
      generation.render("empty.md"),
      /glob is empty[\s\S]*empty\.md -> nothing\/\*/u,
    );
    await assert.rejects(
      generation.render("escape.md"),
      /escapes the Workbench Library[\s\S]*escape\.md -> \.\/\.\.\/outside/u,
    );
    await assert.rejects(
      generation.render("cycle-a.md"),
      /cycle detected[\s\S]*cycle-a\.md -> cycle-b\.md -> cycle-a\.md/u,
    );
  });
});
