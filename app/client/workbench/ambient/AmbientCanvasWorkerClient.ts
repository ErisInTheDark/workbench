/*
 * Exports:
 * - AmbientCanvasRenderer: a running scene's controls, whether it draws in the worker or on the page.
 * - AmbientCanvasWorker: the slice of a Worker the client drives.
 * - AmbientCanvasWorkerRequest: the worker's message protocol.
 * - default AmbientCanvasWorkerClient: one ambient worker shared by every canvas, started on first use; once it fails,
 *   live canvases are told to redraw on the page and later canvases stay there.
 */
import frontendJavaScriptGeneration from "workbench-shared/frontend-generation";
import type { AmbientCanvasSize } from "./ambient-scenes";
import type AmbientCanvasScene from "./AmbientCanvasScene";
import type { AmbientCanvasSettings } from "./AmbientCanvasScene";

export type AmbientCanvasRenderer = Pick<AmbientCanvasScene, "dispose" | "resize" | "setColors" | "setMoving">;
export type AmbientCanvasWorker = Pick<Worker, "postMessage" | "terminate"> & { onerror: ((event: ErrorEvent) => void) | null };

export type AmbientCanvasWorkerRequest =
  | { type: "start"; id: number; canvas: OffscreenCanvas; settings: AmbientCanvasSettings }
  | { type: "resize"; id: number; size: AmbientCanvasSize }
  | { type: "colors"; id: number; colors: readonly string[] }
  | { type: "motion"; id: number; moving: boolean }
  | { type: "stop"; id: number };

type TransferableCanvas = Partial<Pick<HTMLCanvasElement, "transferControlToOffscreen">>;

export default class AmbientCanvasWorkerClient {
  #failed = false;
  #nextId = 0;
  #worker: AmbientCanvasWorker | null = null;
  readonly #failureListeners = new Map<number, () => void>();

  constructor(private readonly createWorker: () => AmbientCanvasWorker = () => new Worker(
    `/assets/ambient-canvas.js?v=${frontendJavaScriptGeneration}`, { type: "module" },
  )) {}

  /** Null leaves the canvas untouched for the page to draw; after a transfer, `onFailure` means the canvas is lost. */
  attach(canvas: TransferableCanvas, settings: AmbientCanvasSettings, onFailure: () => void): AmbientCanvasRenderer | null {
    if (this.#failed || !canvas.transferControlToOffscreen) return null;
    const worker = this.#connect();
    const id = this.#nextId += 1;
    const offscreen = canvas.transferControlToOffscreen();
    this.#failureListeners.set(id, onFailure);
    worker.postMessage({ type: "start", id, canvas: offscreen, settings } satisfies AmbientCanvasWorkerRequest, [offscreen]);
    const send = (request: AmbientCanvasWorkerRequest) => {
      if (this.#failureListeners.has(id)) this.#worker?.postMessage(request);
    };
    return {
      resize: size => send({ type: "resize", id, size }),
      setColors: colors => send({ type: "colors", id, colors }),
      setMoving: moving => send({ type: "motion", id, moving }),
      dispose: () => {
        send({ type: "stop", id });
        this.#failureListeners.delete(id);
      },
    };
  }

  #connect(): AmbientCanvasWorker {
    if (this.#worker) return this.#worker;
    const worker = this.createWorker();
    worker.onerror = event => {
      event.preventDefault();
      this.#fail();
    };
    this.#worker = worker;
    return worker;
  }

  #fail() {
    this.#failed = true;
    this.#worker?.terminate();
    this.#worker = null;
    const listeners = [...this.#failureListeners.values()];
    this.#failureListeners.clear();
    for (const listener of listeners) listener();
  }
}
