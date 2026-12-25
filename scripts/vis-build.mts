/*
 * No exports. Builds one vis file for this repository as the calling agent thread's arc tree has it: other threads'
 * held files read at the caller's baseline, and stay out of the watched inputs, so their edits neither show nor rebuild.
 * Writes no files, so it runs in a read-only sandbox.
 * - default (`<file>`, .tsx/.jsx): bundles its default export with React in memory, expands Tailwind variant groups like
 *   the app build, compiles the app's Tailwind for the bundle's classes, and prints `{ document, inputs }` to stdout;
 *   inputs include every stylesheet and Tailwind plugin the CSS read.
 * - `--kit <file>` (Workbench's kit vis context): the file may live in any project: it imports `workbench/kit`,
 *   `workbench/kit/thread`, React and its own relative files, always against Workbench's copies, never repository paths.
 * - `--css <file>` (.html/.svg): prints the app's Tailwind for the file's classes.
 * Any vis file may import skill matcher files, which resolve `workbench-skill` as their bundles do.
 * Usage: node --import tsx scripts/vis-build.mts [--kit | --css] <file>
 */
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import WorkbenchArcTree from "../package/WorkbenchArcTree.mjs";
import { expandVariantGroupsInSource } from "../app/server/variant-group-source.ts";
import { WORKBENCH_SKILL_MODULE_SOURCE } from "../shared/workbench/skills/workbench-skill-module.ts";
import { collectTailwindCandidates } from "./tailwind-candidates.mts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const app = path.join(root, "app");
const requireFromApp = createRequire(path.join(app, "package.json"));
const esbuild: typeof import("esbuild") = requireFromApp("esbuild");
const tailwind: typeof import("tailwindcss") = requireFromApp("tailwindcss");
const tailwindNode: typeof import("@tailwindcss/node") = createRequire(requireFromApp.resolve("@tailwindcss/cli/package.json"))("@tailwindcss/node");

const args = process.argv.slice(2);
const mode = args[0] === "--kit" ? "kit" : args[0] === "--css" ? "css" : "page";
const file = mode === "page" ? args[0] : args[1];
if (!file) throw new Error("Usage: vis-build.mts [--kit | --css] <file>");
const entry = path.resolve(file);
const visKit = path.join(app, "client", "components", "vis-kit", "index.ts");
const visKitThread = path.join(app, "client", "components", "vis-kit", "thread.ts");
const visStateRoot = path.join(app, "client", "components", "vis-kit", "VisStateRoot.tsx");
const visPageCss = path.join(app, "client", "components", "vis-kit", "vis-page.css");

// Notices go to stderr: stdout carries only the build's output.
const arcTree = await WorkbenchArcTree.load({ cwd: root, warn: (line) => process.stderr.write(`${line}\n`) });

const LOADERS: Readonly<Record<string, import("esbuild").Loader>> = {
  ".ts": "ts", ".mts": "ts", ".cts": "ts", ".tsx": "tsx", ".js": "js", ".mjs": "js", ".cjs": "js", ".jsx": "jsx", ".json": "json", ".css": "css",
};
const VARIANT_GROUP_FILE = /\.[jt]sx?$/u;
const NODE_MODULES = `${path.sep}node_modules${path.sep}`;

/**
 * esbuild reads files itself unless a load hook answers, so every project file is answered here, through the arc tree,
 * with Tailwind variant groups expanded where the app build expands them.
 */
const arcTreePlugin: import("esbuild").Plugin = {
  name: "workbench-arc-tree",
  setup(build) {
    // esbuild filters are Go regular expressions, so no `u` flag.
    build.onLoad({ filter: /.*/, namespace: "file" }, async (args) => {
      const loader = LOADERS[path.extname(args.path)];
      if (!loader || args.path.includes(NODE_MODULES)) return undefined;
      const source = await arcTree.readFile(args.path, "utf8");
      const contents = VARIANT_GROUP_FILE.test(args.path) ? expandVariantGroupsInSource(source, args.path).code : source;
      return { contents, loader };
    });
  },
};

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

/** Project-relative inputs, without paths other threads hold: the daemon watches these, and their edits must not rebuild. */
function watchedInputs(files: Iterable<string>) {
  return [...new Set(files)].filter((input) => !arcTree.holds(input)).map((input) => path.relative(root, input).replaceAll("\\", "/"));
}

type TailwindModuleLoader = NonNullable<NonNullable<Parameters<typeof tailwind.compile>[1]>["loadModule"]>;
type TailwindModule = Awaited<ReturnType<TailwindModuleLoader>>["module"];

/** Files the stylesheet compile read: stylesheets and project Tailwind plugins. */
const cssReads = new Set<string>();

function isPathLike(id: string) {
  return id.startsWith(".") || path.isAbsolute(id);
}

/** A package stylesheet: its exported path when that is CSS (`tailwindcss/theme`), else its `index.css` (`tailwindcss`). */
function packageStylesheet(id: string, base: string) {
  const resolver = createRequire(path.join(base, "package.json"));
  const exported = resolver.resolve(id);
  return exported.endsWith(".css") ? exported : resolver.resolve(`${id}/index.css`);
}

/**
 * Tailwind plugins load as modules. A project plugin is bundled through the arc tree first, so the module imported from
 * memory has no relative imports left; package plugins import as installed.
 */
const loadTailwindModule: TailwindModuleLoader = async (id, base) => {
  let resolved: string;
  let url: string;
  if (isPathLike(id)) {
    resolved = path.resolve(base, id);
    const bundled = await esbuild.build({
      absWorkingDir: root, bundle: true, entryPoints: [resolved], format: "esm", logLevel: "silent", metafile: true,
      nodePaths: [path.join(app, "node_modules")], platform: "node", plugins: [arcTreePlugin], write: false,
    });
    for (const input of Object.keys(bundled.metafile.inputs)) cssReads.add(path.resolve(root, input));
    url = `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0]!.contents).toString("base64")}`;
  } else {
    resolved = createRequire(path.join(base, "package.json")).resolve(id);
    url = pathToFileURL(resolved).href;
  }
  const loaded: { default?: unknown } = await import(url);
  const module = loaded.default ?? loaded;
  if (typeof module !== "function" && (typeof module !== "object" || module === null)) throw new Error(`Tailwind module ${id} exports no plugin or config.`);
  return { path: resolved, base: path.dirname(resolved), module: module as TailwindModule };
};

/**
 * The app's Tailwind (through vis-page.css) for exactly these classes. Compiled in process so every stylesheet read goes
 * through the arc tree; the app's `@source` scan is skipped, since a vis page draws only what its own file holds.
 */
async function compileCss(candidates: readonly string[]) {
  const compiler = await tailwind.compile(`@import ${JSON.stringify(visPageCss.replaceAll("\\", "/"))};`, {
    base: path.dirname(visPageCss),
    loadStylesheet: async (id, base) => {
      const resolved = isPathLike(id) ? path.resolve(base, id) : packageStylesheet(id, base);
      cssReads.add(resolved);
      return { path: resolved, base: path.dirname(resolved), content: await arcTree.readFile(resolved, "utf8") };
    },
    loadModule: loadTailwindModule,
  });
  const css = tailwindNode.optimize(compiler.build([...candidates]), { minify: true }).code;
  // The app serves `app/client/static` at its root, so its stylesheets name fonts by `/fonts/...`; the vis page is served
  // from the project root under its own path, where only relative URLs reach those files.
  return css.replace(/url\((["']?)\/(?!\/)/gu, "url($1app/client/static/");
}

if (mode === "css") {
  process.stdout.write(await compileCss(collectTailwindCandidates(await arcTree.readFile(entry, "utf8"))));
} else {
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
    nodePaths: mode === "kit" ? [path.join(app, "node_modules")] : [root, path.join(app, "node_modules")],
    plugins: [...(mode === "kit" ? [kitPlugin] : []), skillPlugin, arcTreePlugin],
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
  // Class names balance their brackets; an unbalanced code token like `for(var` would otherwise swallow the candidates
  // after it. `<` and `>` stay in tokens: child and sibling selectors like `[&>*]:flex` are class names.
  const css = await compileCss(collectTailwindCandidates(script));
  const bundleInputs = Object.keys(bundled.metafile.inputs)
    .filter((input) => !input.startsWith("<stdin>") && !input.endsWith("vis-entry.tsx"))
    .map((input) => path.resolve(root, input));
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
  process.stdout.write(JSON.stringify({ document, inputs: watchedInputs([...bundleInputs, ...cssReads]) }));
}
