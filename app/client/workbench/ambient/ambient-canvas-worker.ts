/*
 * No exports: the module worker behind AmbientCanvasWorkerClient. Each transferred canvas runs its own scene here, so
 * ambient particles animate without waking the page's main thread every frame.
 */
import AmbientCanvasScene from "./AmbientCanvasScene";
import type { AmbientCanvasWorkerRequest } from "./AmbientCanvasWorkerClient";

declare function addEventListener(type: "message", listener: (event: MessageEvent<AmbientCanvasWorkerRequest>) => void): void;

const scenes = new Map<number, AmbientCanvasScene>();

addEventListener("message", ({ data: request }) => {
  if (request.type === "start") {
    const scene = AmbientCanvasScene.start(request.canvas, request.settings);
    if (scene) scenes.set(request.id, scene);
    return;
  }
  const scene = scenes.get(request.id);
  if (!scene) return;
  if (request.type === "resize") scene.resize(request.size);
  else if (request.type === "colors") scene.setColors(request.colors);
  else if (request.type === "motion") scene.setMoving(request.moving);
  else {
    scene.dispose();
    scenes.delete(request.id);
  }
});
