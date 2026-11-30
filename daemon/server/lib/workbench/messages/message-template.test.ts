/* No production exports. Tests protect message templates: links, strict slots, stripped comments, folder bounds and recipient selectors. */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import { hasRecipientSelectors, renderWorkbenchMessageTemplate } from "./message-template";

async function withFolder(files: Record<string, string>, run: (cwd: string) => Promise<void>) {
  const temporary = await WorkbenchTemporaryDirectory.create("message-template-");
  try {
    for (const [relativePath, content] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(temporary.path, relativePath)), { recursive: true });
      await fs.writeFile(path.join(temporary.path, relativePath), content, "utf8");
    }
    await run(temporary.path);
  } finally {
    await temporary.dispose();
  }
}

test("a template renders its links, fills every slot and drops comments", async () => {
  await withFolder({
    "briefs/worker.md": "<!-- for lily only -->\none task: {task}\n<link href=\"./footer\" />",
    "briefs/footer.md": "report with {proof}",
  }, async (cwd) => {
    assert.equal(
      await renderWorkbenchMessageTemplate(cwd, "briefs/worker.md", { task: "fix Human.wts:188", proof: "typecheck" }),
      "one task: fix Human.wts:188\nreport with typecheck",
    );
  });
});

test("a missing slot value or an unused value refuses the message", async () => {
  await withFolder({ "brief.md": "one task: {task}" }, async (cwd) => {
    await assert.rejects(renderWorkbenchMessageTemplate(cwd, "brief.md", {}), /\{task\} has no value/u);
    await assert.rejects(renderWorkbenchMessageTemplate(cwd, "brief.md", { task: "x", taks: "x" }), /taks is never used/u);
  });
});

test("templates outside the working directory are refused", async () => {
  await withFolder({ "brief.md": "inside" }, async (cwd) => {
    await assert.rejects(renderWorkbenchMessageTemplate(cwd, "../brief.md"), /inside the working directory/u);
  });
});

test("recipient selectors are found in prose only", () => {
  assert.equal(hasRecipientSelectors("<model matches=\"haiku\">check indents</model>"), true);
  assert.equal(hasRecipientSelectors("<harness:codex>use apply_patch</harness:codex>"), true);
  assert.equal(hasRecipientSelectors("write `<harness:codex>` to target codex"), false);
  assert.equal(hasRecipientSelectors("plain brief"), false);
});
