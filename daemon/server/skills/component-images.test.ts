/* No production exports. Protect that saved component trees carry their images inline, and project image files load only from inside the project. */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { testProjectIds } from "workbench-shared/workbench/test-identities";
import { readThreadComponentTree } from "workbench-shared/workbench/thread/thread-component-tree";
import type { ResolvedProject } from "../lib/project";
import { inlineComponentImages, readProjectImageFile, type ComponentImageLoaders } from "./component-images";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
const HTML = Buffer.from("<html></html>");
const element = (type: string, props: Record<string, unknown>) => ({ $workbench: "element" as const, type, props }) as never;
const unreachable = async (): Promise<never> => { throw new Error("not this loader"); };

test("public images in img src and style url() become data URLs, and failed or non-image ones are dropped", async () => {
  const tree = readThreadComponentTree(element("div", { children: [
    element("img", { src: "https://img.example.test/avatar.png", alt: "Chiri" }),
    element("img", { src: "https://img.example.test/page.png", alt: "page" }),
    element("img", { src: "https://img.example.test/missing.png", alt: "missing" }),
    element("div", { style: { backgroundImage: 'url("https://img.example.test/avatar.png")' } }),
  ] }), { imageSources: true });
  const fetched: string[] = [];
  const loaders: ComponentImageLoaders = {
    remote: async url => {
      fetched.push(url);
      if (url.endsWith("missing.png")) throw new Error("HTTP 404");
      return url.endsWith("page.png") ? HTML : PNG;
    },
    local: unreachable,
  };
  const inlined = await inlineComponentImages(tree, loaders);
  const json = JSON.stringify(inlined);
  assert.equal(json.includes("https://"), false, "no remote URL survives");
  assert.equal(fetched.filter(url => url.endsWith("avatar.png")).length, 1, "a repeated image is fetched once");
  const [avatar, page, missing, background] = (inlined.props.children as { props: Record<string, unknown> }[]);
  assert.equal(avatar!.props.src, `data:image/png;base64,${PNG.toString("base64")}`);
  assert.equal(page!.props.src, undefined, "bytes decide the type, not the name");
  assert.equal(missing!.props.alt, "missing");
  assert.match(JSON.stringify(background!.props.style), /data:image\/png;base64/u);
  assert.deepEqual(readThreadComponentTree(inlined), inlined, "the inlined tree passes the strict check");
});

test("project image paths load through the local loader and inline like public ones", async () => {
  const tree = readThreadComponentTree(element("div", { children: [
    element("img", { src: "C:/game/temp/sim/base@0.png" }),
    element("img", { src: "temp/sim/diff@0.png" }),
  ] }), { imageSources: true });
  const read: string[] = [];
  const inlined = await inlineComponentImages(tree, { remote: unreachable, local: async source => { read.push(source); return PNG; } });
  assert.deepEqual(read, ["C:/game/temp/sim/base@0.png", "temp/sim/diff@0.png"]);
  assert.equal(JSON.stringify(inlined).includes("temp/sim"), false, "no path survives");
});

test("strict trees still refuse image sources, and only img elements may name them", () => {
  assert.throws(() => readThreadComponentTree(element("img", { src: "https://img.example.test/a.png" })));
  assert.throws(() => readThreadComponentTree(element("img", { src: "C:/game/a.png" })));
  assert.throws(() => readThreadComponentTree(element("div", { style: { background: "url(https://img.example.test/a.png)" } })));
  assert.throws(() => readThreadComponentTree(element("div", { src: "https://img.example.test/a.png" }), { imageSources: true }));
  assert.throws(() => readThreadComponentTree(element("img", { src: "file:///C:/game/a.png" }), { imageSources: true }),
    "other schemes are not image sources");
  assert.throws(() => readThreadComponentTree(element("img", { src: "C:/game/notes.txt" }), { imageSources: true }),
    "local sources must name an image file");
});

test("project image files read only from inside the project's roots", async () => {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "wb-component-images-")));
  try {
    const root = path.join(base, "game");
    await fs.mkdir(path.join(root, "temp"), { recursive: true });
    await fs.writeFile(path.join(root, "temp", "frame.png"), PNG);
    await fs.writeFile(path.join(base, "secret.png"), PNG);
    const project: ResolvedProject = {
      id: testProjectIds.project, kind: "git", root, rootPath: root, roots: [{ id: "game", name: "game", root, rootPath: root }],
    };
    assert.deepEqual(await readProjectImageFile(project, "temp/frame.png", 1024), PNG);
    assert.deepEqual(await readProjectImageFile(project, path.join(root, "temp", "frame.png"), 1024), PNG);
    await assert.rejects(readProjectImageFile(project, "../secret.png", 1024), "relative escape");
    await assert.rejects(readProjectImageFile(project, path.join(base, "secret.png"), 1024), "absolute path outside the roots");
    await assert.rejects(readProjectImageFile(project, "temp/frame.png", 4), "over the size cap");
    await fs.mkdir(path.join(root, "folder.png"));
    await assert.rejects(readProjectImageFile(project, "folder.png", 1024), "not a file");
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});
