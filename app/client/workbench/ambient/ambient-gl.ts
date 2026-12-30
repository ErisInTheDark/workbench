/*
 * Exports:
 * - AmbientUniforms: uniform locations of one linked program, looked up once each so drawing a frame allocates nothing.
 * - AmbientLink: a program compiling and linking in the background; polling it never waits for the driver.
 * - AmbientShaderSources: a vertex and fragment shader source pair.
 * - AmbientLinks: named programs compiling together; ready once every one has linked.
 * - linkAmbientProgram: start compiling and linking a vertex and fragment shader, in the background where the browser can.
 * - linkAmbientPrograms: start compiling and linking several named programs at once.
 * - toRgba: any CSS colour as straight-alpha RGBA in 0..1, resolved by the browser's own colour parser.
 */

export class AmbientUniforms {
  readonly #locations = new Map<string, WebGLUniformLocation | null>();

  constructor(private readonly gl: WebGL2RenderingContext, private readonly program: WebGLProgram) {}

  get(name: string) {
    let location = this.#locations.get(name);
    if (location === undefined) {
      location = this.gl.getUniformLocation(this.program, name);
      this.#locations.set(name, location);
    }
    return location;
  }
}

export interface AmbientLink {
  /** The linked program, "pending" while the driver still compiles, or null once it failed (and was logged). */
  poll(): WebGLProgram | "pending" | null;
}

const FAILED: AmbientLink = { poll: () => null };

/*
 * Asking for compile or link status blocks until the driver finishes, which freezes the page for large shaders.
 * KHR_parallel_shader_compile compiles off the calling thread and reports completion without blocking; without it,
 * the first poll waits as a plain compile would.
 */
export function linkAmbientProgram(gl: WebGL2RenderingContext, vertexSource: string, fragmentSource: string): AmbientLink {
  const parallel = gl.getExtension("KHR_parallel_shader_compile");
  const vertex = gl.createShader(gl.VERTEX_SHADER);
  const fragment = gl.createShader(gl.FRAGMENT_SHADER);
  const program = gl.createProgram();
  if (!vertex || !fragment || !program) return FAILED;
  gl.shaderSource(vertex, vertexSource);
  gl.compileShader(vertex);
  gl.shaderSource(fragment, fragmentSource);
  gl.compileShader(fragment);
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);

  let result: WebGLProgram | "pending" | null = "pending";
  return {
    poll() {
      if (result !== "pending") return result;
      if (parallel && !gl.getProgramParameter(program, parallel.COMPLETION_STATUS_KHR)) return "pending";
      if (gl.getProgramParameter(program, gl.LINK_STATUS)) {
        result = program;
      } else {
        const log = gl.getShaderInfoLog(fragment) || gl.getShaderInfoLog(vertex) || gl.getProgramInfoLog(program);
        console.warn(`Ambient canvas shader failed: ${log || "unknown error"}`);
        gl.deleteProgram(program);
        result = null;
      }
      gl.deleteShader(vertex);
      gl.deleteShader(fragment);
      return result;
    },
  };
}

export type AmbientShaderSources = readonly [vertex: string, fragment: string];

/** A scene's passes: the full-screen main pass, plus layers it bakes once and sprites drawn over it. */
export type AmbientPasses<T> = { main: T; bake?: T; sprites?: T };

export interface AmbientLinks {
  /** Every pass's program, "pending" while any still compiles, or null once any failed (the rest are deleted). */
  poll(): AmbientPasses<WebGLProgram> | "pending" | null;
}

export function linkAmbientPrograms(gl: WebGL2RenderingContext, sources: AmbientPasses<AmbientShaderSources>): AmbientLinks {
  const link = (pass: AmbientShaderSources | undefined) => pass ? linkAmbientProgram(gl, ...pass) : null;
  const links = { main: link(sources.main), bake: link(sources.bake), sprites: link(sources.sprites) };
  let result: AmbientPasses<WebGLProgram> | "pending" | null = "pending";
  return {
    poll() {
      if (result !== "pending") return result;
      const main = links.main?.poll() ?? null;
      const bake = links.bake?.poll();
      const sprites = links.sprites?.poll();
      if (main === "pending" || bake === "pending" || sprites === "pending") return "pending";
      if (!main || bake === null || sprites === null) {
        for (const program of [main, bake, sprites]) if (program) gl.deleteProgram(program);
        result = null;
        return result;
      }
      result = { main, ...bake && { bake }, ...sprites && { sprites } };
      return result;
    },
  };
}

let colorProbe: OffscreenCanvasRenderingContext2D | null | undefined;

export function toRgba(color: string): [number, number, number, number] {
  colorProbe ??= typeof OffscreenCanvas === "function"
    ? new OffscreenCanvas(1, 1).getContext("2d", { willReadFrequently: true })
    : null;
  if (!colorProbe) return [1, 1, 1, 1];
  colorProbe.clearRect(0, 0, 1, 1);
  colorProbe.fillStyle = color;
  colorProbe.fillRect(0, 0, 1, 1);
  const [red = 255, green = 255, blue = 255, alpha = 255] = colorProbe.getImageData(0, 0, 1, 1).data;
  return [red / 255, green / 255, blue / 255, alpha / 255];
}
