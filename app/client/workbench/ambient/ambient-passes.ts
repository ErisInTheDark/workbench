/*
 * Exports:
 * - AmbientBakeLayer: one baked layer's area in CSS pixels and how it tiles.
 * - MAX_BAKE_LAYERS: how many layers one scene can bake.
 * - AmbientBakePass: layers painted once into textures by a bake program, a band at a time across frames so a repaint
 *   never stalls one; the layers already shown stay until a repaint finishes.
 * - AmbientSpritePass: instanced quads drawn over the main pass from CPU-built instance data, blended back to front.
 */
import type { AmbientUniforms } from "./ambient-gl";

export type AmbientBakeLayer = { height: number; width: number; repeat: "none" | "x" | "xy" };

export const MAX_BAKE_LAYERS = 4;

type BakeTarget = { area: AmbientBakeLayer; height: number; texture: WebGLTexture; width: number };

export class AmbientBakePass {
  #current: readonly BakeTarget[] | null = null;
  #pending: { targets: readonly BakeTarget[]; layer: number; row: number } | null = null;
  readonly #framebuffer: WebGLFramebuffer | null;

  constructor(
    private readonly gl: WebGL2RenderingContext,
    private readonly program: WebGLProgram,
    private readonly uniforms: AmbientUniforms,
  ) {
    this.#framebuffer = gl.createFramebuffer();
  }

  /** True once every layer has been painted at least once. */
  get ready() { return this.#current !== null; }

  /** True while a repaint still needs frames. */
  get busy() { return this.#pending !== null; }

  /*
   * Starts repainting every layer, one texel per CSS pixel; an unfinished repaint is dropped. Areas round to whole
   * texels so a layer's pixels stay exactly its own grid; `sharp` samples those pixels crisply instead of blending.
   */
  request(layers: readonly AmbientBakeLayer[], sharp: boolean) {
    const { gl } = this;
    if (this.#pending) this.#delete(this.#pending.targets);
    const maxSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
    const texels = (css: number) => Math.max(1, Math.round(css));
    const filter = sharp ? gl.NEAREST : gl.LINEAR;
    const targets = layers.slice(0, MAX_BAKE_LAYERS).flatMap(layer => {
      const texture = gl.createTexture();
      if (!texture) return [];
      const width = Math.min(maxSize, texels(layer.width));
      const height = Math.min(maxSize, texels(layer.height));
      const area = {
        ...layer,
        width: width < maxSize ? texels(layer.width) : layer.width,
        height: height < maxSize ? texels(layer.height) : layer.height,
      };
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, layer.repeat === "none" ? gl.CLAMP_TO_EDGE : gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, layer.repeat === "xy" ? gl.REPEAT : gl.CLAMP_TO_EDGE);
      return [{ area, height, texture, width }];
    });
    gl.bindTexture(gl.TEXTURE_2D, null);
    this.#pending = { targets, layer: 0, row: 0 };
  }

  /** Paints up to `budget` texels of a pending repaint; leaves the default framebuffer bound and the viewport changed. */
  step(budget: number) {
    const pending = this.#pending;
    if (!pending) return;
    const { gl, uniforms } = this;
    gl.useProgram(this.program);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.#framebuffer);
    gl.enable(gl.SCISSOR_TEST);
    let left = budget;
    while (left > 0 && pending.layer < pending.targets.length) {
      const target = pending.targets[pending.layer];
      if (!target) break;
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target.texture, 0);
      gl.viewport(0, 0, target.width, target.height);
      const rows = Math.max(1, Math.min(target.height - pending.row, Math.ceil(left / target.width)));
      gl.scissor(0, pending.row, target.width, rows);
      gl.uniform1i(uniforms.get("u_layer"), pending.layer);
      gl.uniform2f(uniforms.get("u_bakeTexels"), target.width, target.height);
      gl.uniform2f(uniforms.get("u_bakeArea"), target.area.width, target.area.height);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      left -= rows * target.width;
      pending.row += rows;
      if (pending.row >= target.height) {
        pending.layer += 1;
        pending.row = 0;
      }
    }
    gl.disable(gl.SCISSOR_TEST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (pending.layer < pending.targets.length) return;
    if (this.#current) this.#delete(this.#current);
    this.#current = pending.targets;
    this.#pending = null;
  }

  /** Binds the shown layers to texture units 0.. and sets their areas on the main program's `u_bakeArea`. */
  bind(main: AmbientUniforms) {
    const { gl } = this;
    const areas = new Float32Array(MAX_BAKE_LAYERS * 2);
    (this.#current ?? []).forEach((target, index) => {
      gl.activeTexture(gl.TEXTURE0 + index);
      gl.bindTexture(gl.TEXTURE_2D, target.texture);
      areas.set([target.area.width, target.area.height], index * 2);
    });
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform2fv(main.get("u_bakeArea"), areas);
  }

  #delete(targets: readonly BakeTarget[]) {
    for (const target of targets) this.gl.deleteTexture(target.texture);
  }
}

export class AmbientSpritePass {
  readonly #vao: WebGLVertexArrayObject | null;
  readonly #buffer: WebGLBuffer | null;
  readonly #floats: number;
  #count = 0;

  constructor(
    private readonly gl: WebGL2RenderingContext,
    program: WebGLProgram,
    attributes: readonly (readonly [name: string, size: 1 | 2 | 3 | 4])[],
  ) {
    this.#floats = attributes.reduce((sum, [, size]) => sum + size, 0);
    this.#vao = gl.createVertexArray();
    this.#buffer = gl.createBuffer();
    gl.bindVertexArray(this.#vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.#buffer);
    let offset = 0;
    for (const [name, size] of attributes) {
      const location = gl.getAttribLocation(program, name);
      if (location >= 0) {
        gl.enableVertexAttribArray(location);
        gl.vertexAttribPointer(location, size, gl.FLOAT, false, this.#floats * 4, offset * 4);
        gl.vertexAttribDivisor(location, 1);
      }
      offset += size;
    }
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
  }

  /** Replaces every instance: `floats-per-instance` values each, in attribute order, drawn first to last. */
  upload(data: Float32Array) {
    const { gl } = this;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.#buffer);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    this.#count = Math.floor(data.length / Math.max(1, this.#floats));
  }

  /** Draws every instance over the frame with premultiplied blending; the program must be in use. */
  draw() {
    const { gl } = this;
    if (!this.#count) return;
    gl.bindVertexArray(this.#vao);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.#count);
    gl.disable(gl.BLEND);
    gl.bindVertexArray(null);
  }
}
