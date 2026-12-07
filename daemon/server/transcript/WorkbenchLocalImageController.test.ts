/*
 * No production exports. Protects that local images are served live from disk by absolute path, never cached, and that
 * missing files, relative paths and non-image files are refused.
 */
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test } from "node:test";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import WorkbenchLocalImageController, { LOCAL_IMAGE_ROUTE } from "./WorkbenchLocalImageController";

test("serves an image file as it is on disk now and refuses anything else", async (t) => {
  const temporary = await WorkbenchTemporaryDirectory.create("wb-local-image-");
  const controller = new WorkbenchLocalImageController();
  const server = createServer((request, response) => void controller.handleHttpRequest(request, response));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await temporary.dispose();
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = (filePath: string) => fetch(`${origin}${LOCAL_IMAGE_ROUTE}?path=${encodeURIComponent(filePath)}`);
  const image = path.join(temporary.path, "shot.PNG");

  await writeFile(image, "first");
  const first = await get(image);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("content-type"), "image/png");
  assert.equal(first.headers.get("cache-control"), "no-store");
  assert.equal(await first.text(), "first");

  await writeFile(image, "second version");
  assert.equal(await (await get(image)).text(), "second version", "a changed file serves its new bytes");

  const notes = path.join(temporary.path, "notes.txt");
  await writeFile(notes, "secret");
  assert.equal((await get(notes)).status, 400, "only image files are served");
  assert.equal((await get("shot.png")).status, 400, "relative paths are refused");
  assert.equal((await get(path.join(temporary.path, "gone.png"))).status, 404, "a missing file is simply unavailable");
  const folder = path.join(temporary.path, "folder.png");
  await mkdir(folder);
  assert.equal((await get(folder)).status, 404, "a folder named like an image is not a file");
});
