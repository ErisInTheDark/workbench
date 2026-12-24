/*
 * No exports. Builds one .tsx/.jsx vis file for this repository: bundles its default export with React in memory,
 * expands Tailwind variant groups like the app build, compiles the app's Tailwind for it, and prints
 * `{ document, inputs }` to stdout; inputs include the app stylesheets the page's CSS imports. Writes no files, so it runs in a read-only sandbox.
 * With `--kit` (Workbench's kit vis context) the file may live in any project: it imports `workbench/kit`,
 * `workbench/kit/thread`, React and its own relative files, always against Workbench's copies, never repository paths.
 * Any vis file may import skill matcher files, which resolve `workbench-skill` as their bundles do.
 * Usage: node --import tsx scripts/vis-build.mts [--kit] <file>
 */
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expandVariantGroupsInSource } from "../app/server/variant-group-source.ts";
import { WORKBENCH_SKILL_MODULE_SOURCE } from "../shared/workbench/skills/workbench-skill-module.ts";
import { collectTailwindCandidates } from "./tailwind-candidates.mts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const app = path.join(root, "app");
const requireFromApp = createRequire(path.join(app, "package.json"));
const esbuild: typeof import("esbuild") = requireFromApp("esbuild");
const tailwindCli = path.join(path.dirname(requireFromApp.resolve("@tailwindcss/cli/package.json")), "dist", "index.mjs");

const args = process.argv.slice(2);
const kit = args[0] === "--kit";
const file = kit ? args[1] : args[0];
if (!file) throw new Error("Usage: vis-build.mts [--kit] <file>");
const entry = path.resolve(file);
const visKit = path.join(app, "client", "components", "vis-kit", "index.ts");
const visKitThread = path.join(app, "client", "components", "vis-kit", "thread.ts");
const visStateRoot = path.join(app, "client", "components", "vis-kit", "VisStateRoot.tsx");

/** Kit mockups resolve `workbench/kit` (and `/thread`) to the kit, and React to the app's single copy even beside a project's own. */
const kitPlugin: import("esbuild").Plugin = {
  name: "workbench-vis-kit",
  setup(build) {
    build.onResolve({ filter: /^workbench\/kit$/ }, () => ({ path: visKit }));
    build.onResolve({ filter: /^workbench\/kit\/thread$/ }, () => ({ path: visKitThread }));
    build.onResolve({ filter: /^react(?:-dom)?(?:\/.*)?$/ }, (args) => ({ path: requireFromApp.resolve(args.path) }));
  },
};

/**
 * Every vis page: skill matcher files import `workbench-skill` as their bundles do, and the app's QuickJS loader is
 * stubbed, since previews run matchers directly and the loader's wasm cannot be inlined.
 */
const skillPlugin: import("esbuild").Plugin = {
  name: "workbench-vis-skill",
  setup(build) {
    build.onResolve({ filter: /^workbench-skill$/ }, () => ({ path: "workbench-skill", namespace: "vis-skill" }));
    build.onResolve({ filter: /\/load-quickjs$/ }, () => ({ path: "load-quickjs", namespace: "vis-skill" }));
    build.onLoad({ filter: /.*/, namespace: "vis-skill" }, (args) => ({
      contents: args.path === "workbench-skill"
        ? WORKBENCH_SKILL_MODULE_SOURCE
        : `export default () => Promise.reject(new Error("Vis pages do not load QuickJS."));`,
      loader: "js",
    }));
  },
};

const bundled = await esbuild.build({
  absWorkingDir: root,
  bundle: true,
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  format: "iife",
  jsx: "automatic",
  logLevel: "silent",
  metafile: true,
  minify: true,
  // Repository mockups import project files by repository path (`app/client/...`); everything takes React from the app.
  nodePaths: kit ? [path.join(app, "node_modules")] : [root, path.join(app, "node_modules")],
  plugins: [...(kit ? [kitPlugin] : []), skillPlugin, {
    name: "variant-groups",
    setup(build) {
      // esbuild filters are Go regular expressions, so no `u` flag.
      build.onLoad({ filter: /\.[jt]sx?$/ }, async (args) => {
        if (args.path.includes(`${path.sep}node_modules${path.sep}`)) return undefined;
        const source = await readFile(args.path, "utf8");
        const transformed = expandVariantGroupsInSource(source, args.path);
        const extension = path.extname(args.path);
        const loader = extension === ".tsx" ? "tsx" : extension === ".ts" ? "ts" : extension === ".jsx" ? "jsx" : "js";
        return transformed.map ? { contents: transformed.code, loader } : undefined;
      });
    },
  }],
  stdin: {
    contents: [
      `import { createElement } from "react";`,
      `import { createRoot } from "react-dom/client";`,
      `import Mockup from ${JSON.stringify(entry.replaceAll("\\", "/"))};`,
      // Under the root, id'd controls and `useVisState` sync through the frame's `wb.state`.
      `import VisStateRoot from ${JSON.stringify(visStateRoot.replaceAll("\\", "/"))};`,
      `createRoot(document.getElementById("root")).render(createElement(VisStateRoot, null, createElement(Mockup)));`,
    ].join("\n"),
    loader: "tsx",
    resolveDir: path.dirname(entry),
    sourcefile: "vis-entry.tsx",
  },
  target: ["es2022"],
  write: false,
});
const script = bundled.outputFiles[0]!.text;
const inputs = Object.keys(bundled.metafile.inputs).filter((input) => !input.startsWith("<stdin>") && !input.endsWith("vis-entry.tsx"));

// Nothing can be written, so the bundle's class-like tokens reach Tailwind inline; the app's own sources come from tailwind.css.
// `<` and `>` stay in tokens: child and sibling selectors like `[&>*]:flex` are class names.
// Class names balance their brackets; an unbalanced code token like `for(var` makes Tailwind read the following
// candidates as its argument and drop them.
const candidates = collectTailwindCandidates(script);
const visPageCss = path.join(app, "client", "components", "vis-kit", "vis-page.css");

/** The project stylesheets a stylesheet pulls in through relative `@import`s, so editing any of them rebuilds the page. */
async function localCssImports(file: string, seen = new Set<string>()): Promise<string[]> {
  if (seen.has(file)) return [];
  seen.add(file);
  const source = await readFile(file, "utf8");
  for (const match of source.matchAll(/@import\s+(?:url\()?["']([^"']+)["']/gu)) {
    const target = match[1]!;
    if (target.startsWith(".")) await localCssImports(path.resolve(path.dirname(file), target), seen);
  }
  return [...seen];
}
inputs.push(...(await localCssImports(visPageCss)).map((css) => path.relative(root, css).replaceAll("\\", "/")));

const tailwindInput = [
  `@import ${JSON.stringify(visPageCss.replaceAll("\\", "/"))};`,
  `@source inline(${JSON.stringify(candidates.join(" "))});`,
].join("\n");
const css = await new Promise<string>((resolve, reject) => {
  const child = spawn(process.execPath, [tailwindCli, "--input", "-", "--minify"], { cwd: path.join(app, "client"), stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  child.once("error", reject);
  child.once("exit", (code) => code === 0 ? resolve(stdout) : reject(new Error(`Tailwind exited with code ${code}.\n${stderr.slice(0, 2_000)}`)));
  child.stdin.end(tailwindInput);
});

const document = [
  "<!doctype html><html><head><meta charset=\"utf-8\">",
  `<style>${css.replace(/<\/style/giu, "<\\/style")}</style>`,
  // No page background: the frame's canvas shows through.
  "</head><body class=\"text-text\"><div id=\"root\"></div>",
  // `</script`, `<!--` and `<script` inside the bundle (Markdown handling has all three) would end or re-nest the
  // element; `\x3C` reads as `<` in every string, template and regular expression the minifier can emit.
  `<script>${script.replace(/<(?=\/script|!--|script)/giu, "\\x3C")}</script>`,
  "</body></html>",
].join("");
process.stdout.write(JSON.stringify({ document, inputs }));
