/**
 * Draws the pictures that gx/picture.ts makes, with WebGL 2. render-worker.ts
 * says when.
 *
 * == A picture's way ==
 *
 * draw() first sends what is new: shader programs to the compiler, textures,
 * and the big arrays with vertices, matrices and constants. Then it goes
 * through the list of records. Each DRAW becomes one call to drawElements(),
 * after setting what is different from the last one: program, blocks, textures,
 * depth, blending.
 *
 * == The screen ==
 *
 * The GameCube's graphics chip draws into 2 MB of memory of its own, EFB,
 * 640 x 528 pixels. That is `screen` here, a texture. Its first row is the
 * top one, as on the GameCube, while WebGL thinks of it as the bottom one.
 * As long as everybody agrees, it doesn't matter, and copies from the screen
 * can be used like all other textures. Only what goes to the canvas is
 * turned around.
 *
 * == WebGL in short ==
 *
 * It's a big set of switches: "bind" this texture, this buffer, "use" this
 * program, and what is drawn next goes by all that. A FRAMEBUFFER is what is
 * drawn to: textures for colour and depth, or, if it's null, the canvas.
 * Textures and blocks are handed to programs through numbered places, "units"
 * and "binding points". Ours are always the same:
 *
 *   texture units 0-7   the game's 8 maps        blocks 0   Transform
 *                 8     table of matrices               1   Lights
 *                 9     table of colours                2   Pixels
 *
 * (gl-bench.ts explains some more of WebGL's peculiarities.)
 */

import {
  C, COLOUR_WORDS, COPY, DRAW, MATRIX_FLOATS, type Picture, PIXELS_BYTES, PIXELS_BYTES_INDIRECT, type ProgramKey, R, RECORD, SHOW,
} from "../../cores/gamecube/gx/picture";
import { mapsOf, pixelShader, vertexShader } from "../../cores/gamecube/gx/shader";
import { decodeTexture, levelSize, textureBytes } from "../../cores/gamecube/gx/texture";
import { VERTEX_WORDS } from "../../cores/gamecube/gx/vertices";

const WIDTH = 640;
const HEIGHT = 528;
/** Entries per row of the textures that hold matrices and colours. */
const PER_ROW = 128;
/** Sets of buffers. While the graphics chip still reads one, writing to it would
 *  mean waiting. One more than there are pictures on their way, usually. */
const TURNS = 3;

interface Program {
  program: WebGLProgram;
  shaders: WebGLShader[];
  /** Becomes true when it's compiled and set up. */
  ready: boolean;
  /** Which of the 8 maps it reads. */
  maps: number[];
  /** Bytes of its first block, which has room for as many matrices as it has
   *  texture coordinates; and of its third, which is longer with indirect
   *  textures. The second always has the same size. */
  transform: number;
  pixels: number;
  /** Where to set the alpha for the screen, if it isn't the pixel's own, and what
   *  it was set to last. -1: none. */
  alphaPlace: WebGLUniformLocation | null;
  alpha: number;
  /** When it was given to the compiler. */
  since: number;
}
/** Numbers for the vertex programs to look things up in: a texture, as WebGL 2
 *  has nothing better for long tables. */
interface Table {
  texture: WebGLTexture;
  /** How many rows it has room for. */
  rows: number;
}
interface Image {
  texture: WebGLTexture;
  width: number;
  height: number;
  /** For drawing into it, if it's a copy of the screen. */
  target: WebGLFramebuffer | null;
}

/** One triangle that is twice as wide and high as what is drawn to, and so covers
 *  all of it. Its corners are made from the numbers 0 to 2, without a buffer.
 *  `part` is which part of the screen: left, top, width, height, from 0 to 1. */
const COPY_VERTEX = `#version 300 es
uniform vec4 part; out vec2 at;
void main() {
  vec2 p = vec2((gl_VertexID & 1) * 2, gl_VertexID & 2);
  at = part.xy + p * part.zw;
  gl_Position = vec4(p * 2.0 - 1.0, 0, 1);
}`;
/** Which parts of the screen's colour go where, by format. 16 is added for
 *  brightness, 32 for depth, and 64 if the screen has alpha: see copy() in
 *  gx/picture.ts. Of the formats for depth, only 6 is known from a game.
 *  Brightness goes from 16 to 235, as on television, not from 0 to 255. */
const COPY_PIXEL = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D screen, far; uniform int format; in vec2 at; out vec4 result;
void main() {
  int f = format & 15;
  if ((format & 32) != 0) {
    // 24 bits: high, middle and low ones. (Not "+ 0.5": a float has 24 bits as
    // well, so the farthest depth would become one more, which here is 0.)
    int z = int(round(texture(far, at).r * 16777215.0));
    vec4 c = vec4(ivec4(z >> 16, z >> 8, z, 255) & 255) / 255.0;
    result = f == 0 || f == 1 || f == 8 ? c.rrrr : f == 3 ? c.gggr : f == 9 ? c.gggg : f == 10 ? c.bbbb : f == 11 ? c.rrrg : f == 12 ? c.bbbg : c;
    return;
  }
  vec4 c = texture(screen, at);
  if ((format & 64) == 0) c.a = 1.0;
  if ((format & 16) != 0) c.rgb = vec3(dot(c.rgb, vec3(0.257, 0.504, 0.098)) + 16.0 / 255.0);
  result = f == 0 || f == 1 || f == 8 ? c.rrrr : f == 2 || f == 3 ? c.rrra : f == 7 ? c.aaaa :
    f == 9 ? c.gggg : f == 10 ? c.bbbb : f == 11 ? c.rrrg : f == 12 ? c.gggb : f == 4 ? vec4(c.rgb, 1) : c;
}`;

export class Renderer {
  /** For measurements. `blocked`: milliseconds in which everything waited for
   *  a compiler. `fresh`: programs that weren't compiled ahead. `slowest`: the
   *  longest it took until a program could be used. `left`: draws left out
   *  because their program wasn't ready. `draws`, `textures`: how many. */
  stats = { fresh: 0, blocked: 0, slowest: 0, left: 0, draws: 0, textures: 0 };
  /** What went wrong, for the report; each only once. */
  readonly problems = new Set<string>();
  readonly gl: WebGL2RenderingContext;

  /** By the ids that records use. */
  private readonly programs = new Map<number, Program>();
  /** The same by their settings, as text (JSON). */
  private readonly known = new Map<string, Program>();
  /** Textures, also by id. */
  private readonly images = new Map<number, Image>();
  /** Ways to read a texture, see sampler(). */
  private readonly samplers = new Map<number, WebGLSampler>();
  /** One is used per picture, see TURNS. A "vertex array" remembers which buffers
   *  belong together, and what is where in a vertex. */
  private readonly turns: { array: WebGLVertexArrayObject; vertices: WebGLBuffer; indices: WebGLBuffer; blocks: WebGLBuffer; sizes: number[]; matrices: Table; colours: Table }[];
  private turn = 0;
  private readonly screen: Image;
  /** How far away everything on it is. A texture, so that it can be copied. */
  private readonly far: WebGLTexture;
  private readonly copyProgram: WebGLProgram;
  private readonly copyPlaces: { part: WebGLUniformLocation | null; format: WebGLUniformLocation | null };
  /** For drawing without vertices from a buffer. */
  private readonly nothing: WebGLVertexArrayObject;
  /** Instead of a texture that isn't there. */
  private readonly white: WebGLTexture;

  /** `scale`: how many pixels to draw for each of the console's, in both
   *  directions. */
  constructor(private readonly canvas: OffscreenCanvas | HTMLCanvasElement, private readonly scale: number) {
    // The canvas only gets finished pictures, so it needs neither depth nor alpha.
    const gl = canvas.getContext("webgl2", {
      alpha: false, antialias: false, depth: false, powerPreference: "high-performance",
    }) as WebGL2RenderingContext | null;
    if (!gl) throw new Error("there is no WebGL 2 here");
    this.gl = gl;
    this.parallel = gl.getExtension("KHR_parallel_shader_compile") as { COMPLETION_STATUS_KHR: number } | null;
    // The screen: a texture for colours and one for depths, with 24 bits as on
    // the console.
    this.screen = this.newTarget(WIDTH * scale, HEIGHT * scale);
    this.far = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.far);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.DEPTH_COMPONENT24, WIDTH * scale, HEIGHT * scale);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); // it can't be smoothed
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.screen.target);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, this.far, 0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    this.nothing = gl.createVertexArray();
    this.white = this.newTexture(1, 1);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));

    this.copyProgram = this.link(COPY_VERTEX, COPY_PIXEL).program;
    this.copyPlaces = { part: gl.getUniformLocation(this.copyProgram, "part"), format: gl.getUniformLocation(this.copyProgram, "format") };
    gl.useProgram(this.copyProgram);
    gl.uniform1i(gl.getUniformLocation(this.copyProgram, "far"), 1);

    // Vertices, see gx/vertices.ts. For each part: how many numbers of which
    // type, if whole numbers become 0 to 1 (or -1 to 1), bytes per vertex, and
    // where in it the part begins. "IPointer" is for numbers that stay whole. The
    // first number is the "location" in the vertex program.
    this.turns = Array.from({ length: TURNS }, () => {
      const [array, vertices, indices, blocks] = [gl.createVertexArray(), gl.createBuffer(), gl.createBuffer(), gl.createBuffer()];
      const size = 4 * VERTEX_WORDS;
      gl.bindVertexArray(array);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indices);
      gl.bindBuffer(gl.ARRAY_BUFFER, vertices);
      for (let i = 0; i < 7; i++) gl.enableVertexAttribArray(i);
      gl.vertexAttribPointer(0, 3, gl.FLOAT, false, size, 0);
      gl.vertexAttribPointer(1, 4, gl.SHORT, true, size, 12);
      gl.vertexAttribPointer(2, 4, gl.UNSIGNED_BYTE, true, size, 20);
      gl.vertexAttribPointer(3, 4, gl.UNSIGNED_BYTE, true, size, 24);
      gl.vertexAttribIPointer(4, 1, gl.UNSIGNED_INT, size, 28);
      gl.vertexAttribPointer(5, 2, gl.FLOAT, false, size, 32);
      gl.vertexAttribPointer(6, 2, gl.FLOAT, false, size, 40);
      return { array, vertices, indices, blocks, sizes: [0, 0, 0], matrices: { texture: gl.createTexture(), rows: 0 }, colours: { texture: gl.createTexture(), rows: 0 } };
    });
    // For what is the same in a whole triangle, one of its corners decides, by
    // default the last. Metal and Vulkan take the first, so the browser would
    // have to rearrange all triangles. In ours, the corners agree anyway.
    const corner = gl.getExtension("WEBGL_provoking_vertex") as { FIRST_VERTEX_CONVENTION_WEBGL: number; provokingVertexWEBGL(which: number): void } | null;
    corner?.provokingVertexWEBGL(corner.FIRST_VERTEX_CONVENTION_WEBGL);
  }

  // ---- programs ----------------------------------------------------------------------

  /** Text to program: compiled one by one, then joined. All this only hands it to
   *  the browser, see `parallel`. */
  private link(vertex: string, pixel: string): { program: WebGLProgram; shaders: WebGLShader[] } {
    const { gl } = this;
    const program = gl.createProgram();
    const shaders = [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, pixel]].map(([type, text]) => {
      const shader = gl.createShader(type as number)!;
      gl.shaderSource(shader, text as string);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
      return shader;
    });
    gl.linkProgram(program);
    return { program, shaders };
  }

  /** A program that a picture brings. It may be known by its settings, from the
   *  list of the last time. Then only its id is new. */
  private add(id: number, key: ProgramKey): void {
    const settings = JSON.stringify(key);
    if (!this.known.has(settings)) {
      this.compile(settings);
      this.stats.fresh++;
    }
    this.programs.set(id, this.known.get(settings)!);
  }

  private compile(settings: string): void {
    const key = JSON.parse(settings) as ProgramKey;
    const program: Program = {
      ...this.link(vertexShader(key), pixelShader(key)), ready: false, maps: mapsOf(key),
      transform: 64 + 96 * Math.max(key.coordinates.length, 1), pixels: key.indirect ? PIXELS_BYTES_INDIRECT : PIXELS_BYTES,
      alphaPlace: null, alpha: -1, since: performance.now(),
    };
    this.known.set(settings, program);
    this.pending.push(program);
  }

  /** The settings of all programs, for the next time (remember.ts). */
  get learned(): string[] {
    return [...this.known.keys()];
  }
  /** Including those that are still being compiled. */
  get programCount(): number {
    return this.known.size;
  }
  /** Compile what was used the last time. Returns how to go on: call that now
   *  and then, until it says that it's done, which is 1. */
  compileAhead(all: readonly string[]): () => number {
    for (const settings of all) if (!this.known.has(settings)) this.compile(settings);
    return () => {
      this.finishPrograms(30);
      if (this.pending.length) return 1 - this.pending.length / this.known.size;
      this.stats.blocked = this.stats.slowest = 0; // of interest is what comes now
      return 1;
    };
  }

  /**
   * Compiling a program takes a phone about 40 ms, and a new fight needs dozens
   * of them at once: it would stand still for seconds. But compileShader() and
   * linkProgram() only hand the text over. The waiting begins with the first
   * question about the result, and with this extension there is one that can be
   * asked without waiting: is it done?
   *
   * What needs a program that isn't done is left out of the picture. So for a
   * moment, some things are missing in a new scene, while the rest moves. If
   * the picture is copied to a texture just then, and that is kept, it stays
   * incomplete. We accept that here.
   */
  readonly parallel: { COMPLETION_STATUS_KHR: number } | null;
  /** Programs that aren't ready, oldest first. */
  private readonly pending: Program[] = [];

  /** Get those ready that are compiled. The questions take time as well, so
   *  only ask for some, and stop after `most` milliseconds. */
  private finishPrograms(most: number): void {
    const { gl, parallel, pending } = this;
    const start = performance.now();
    let busy = 0;
    for (let i = 0; i < pending.length && busy < 4 && performance.now() - start < most;) {
      if (parallel && !gl.getProgramParameter(pending[i].program, parallel.COMPLETION_STATUS_KHR)) {
        busy++;
        i++;
      } else this.prepare(pending.splice(i, 1)[0]);
    }
  }

  /** The program is compiled. If not, this waits for it. */
  private prepare(p: Program): void {
    const { gl } = this;
    const start = performance.now();
    p.ready = true;
    if (!gl.getProgramParameter(p.program, gl.LINK_STATUS)) {
      this.problems.add(`program: ${gl.getProgramInfoLog(p.program) ?? ""} ${p.shaders.map((s) => gl.getShaderInfoLog(s) ?? "").join(" ")}`);
    }
    // Tell it once and for all in which places it finds its blocks and textures.
    // (A program that doesn't use one of them has no place for it.)
    gl.useProgram(p.program);
    ["Transform", "Lights", "Pixels"].forEach((name, i) => {
      const block = gl.getUniformBlockIndex(p.program, name);
      if (block !== gl.INVALID_INDEX) gl.uniformBlockBinding(p.program, block, i);
    });
    for (const map of p.maps) gl.uniform1i(gl.getUniformLocation(p.program, `map${map}`), map);
    gl.uniform1i(gl.getUniformLocation(p.program, "matrices"), 8);
    gl.uniform1i(gl.getUniformLocation(p.program, "colours"), 9);
    gl.uniform1f(gl.getUniformLocation(p.program, "zoom"), this.scale);
    p.alphaPlace = gl.getUniformLocation(p.program, "constantAlpha");
    gl.uniform1f(p.alphaPlace, p.alpha);
    for (const s of p.shaders) gl.deleteShader(s);
    const now = performance.now();
    this.stats.blocked += now - start;
    this.stats.slowest = Math.max(this.stats.slowest, now - p.since);
  }

  // ---- textures ----------------------------------------------------------------------

  /** Texture unit 0 is used for making them, which changes what is bound there:
   *  see forget(). */
  private newTexture(width: number, height: number, levels = 1): WebGLTexture {
    const { gl } = this;
    const texture = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texStorage2D(gl.TEXTURE_2D, levels, gl.RGBA8, width, height);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return texture;
  }
  /** A texture that can be drawn to. */
  private newTarget(width: number, height: number): Image {
    const { gl } = this;
    const texture = this.newTexture(width, height);
    const target = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, target);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    return { texture, width, height, target };
  }
  private remove(id: number): void {
    const image = this.images.get(id);
    if (!image) return;
    this.gl.deleteTexture(image.texture);
    if (image.target) this.gl.deleteFramebuffer(image.target);
    this.images.delete(id);
  }

  /** How to read a texture: beyond its edges, smoothed or not, and which of
   *  its levels. `mode` is explained at R and findTextures() in picture.ts. In
   *  WebGL, that is a "sampler", an object of its own, as one texture may be read
   *  in different ways. MAG is for textures that are enlarged, MIN for smaller
   *  ones. In names like LINEAR_MIPMAP_NEAREST, the first part is about texels,
   *  the second about levels: mix the nearest ones, or take only one. */
  private sampler(mode: number): WebGLSampler {
    const { gl } = this;
    let s = this.samplers.get(mode);
    if (!s) {
      s = gl.createSampler();
      const wrap = (v: number): number => (v === 1 ? gl.REPEAT : v === 2 ? gl.MIRRORED_REPEAT : gl.CLAMP_TO_EDGE);
      gl.samplerParameteri(s, gl.TEXTURE_WRAP_S, wrap(mode & 3));
      gl.samplerParameteri(s, gl.TEXTURE_WRAP_T, wrap((mode >> 2) & 3));
      gl.samplerParameteri(s, gl.TEXTURE_MAG_FILTER, mode & 16 ? gl.LINEAR : gl.NEAREST);
      const smooth = (mode & 128) !== 0;
      gl.samplerParameteri(s, gl.TEXTURE_MIN_FILTER, [
        smooth ? gl.LINEAR : gl.NEAREST,
        smooth ? gl.LINEAR_MIPMAP_NEAREST : gl.NEAREST_MIPMAP_NEAREST,
        smooth ? gl.LINEAR_MIPMAP_LINEAR : gl.NEAREST_MIPMAP_LINEAR,
      ][(mode >> 5) & 3] ?? gl.LINEAR);
      gl.samplerParameterf(s, gl.TEXTURE_MIN_LOD, ((mode >> 8) & 255) / 16);
      gl.samplerParameterf(s, gl.TEXTURE_MAX_LOD, ((mode >> 16) & 255) / 16);
      this.samplers.set(mode, s);
    }
    return s;
  }

  // ---- a picture ---------------------------------------------------------------------

  /** Send `length` bytes to one of this turn's buffers: 0 vertices, 1 indices, 2
   *  blocks. A buffer that is too small is replaced by a larger one. */
  private fill(kind: number, at: number, bytes: ArrayBuffer, length: number): void {
    const { gl } = this;
    const turn = this.turns[this.turn];
    const target = [gl.ARRAY_BUFFER, gl.ELEMENT_ARRAY_BUFFER, gl.UNIFORM_BUFFER][kind];
    gl.bindBuffer(target, [turn.vertices, turn.indices, turn.blocks][kind]);
    if (length > turn.sizes[kind]) gl.bufferData(target, (turn.sizes[kind] = Math.ceil(length * 1.5)), gl.DYNAMIC_DRAW);
    if (length) gl.bufferSubData(target, at, new Uint8Array(bytes, 0, length));
  }

  /** Send a table: `count` entries of `words` words each, to a texture at `unit`.
   *  Four words are a texel, so an entry is a few neighbours in a row. Textures
   *  can't be very wide, so there are several rows. Smoothing must be off: it
   *  would mix the numbers of neighbours. */
  private fillTable(unit: number, table: Table, bytes: ArrayBuffer, count: number, words: number, floats: boolean): void {
    const { gl } = this;
    const [inside, format, type] = floats ? [gl.RGBA32F, gl.RGBA, gl.FLOAT] : [gl.RGBA32I, gl.RGBA_INTEGER, gl.INT];
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, table.texture);
    const rows = Math.max(Math.ceil(count / PER_ROW), 1);
    const width = (PER_ROW * words) / 4;
    if (rows > table.rows) {
      table.rows = rows * 2;
      gl.texImage2D(gl.TEXTURE_2D, 0, inside, width, table.rows, 0, format, type, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    }
    const whole = rows * PER_ROW * words;
    const Words = floats ? Float32Array : Int32Array;
    // The array may end before the last row does.
    const all = 4 * whole <= bytes.byteLength ? new Words(bytes, 0, whole) : new Words(whole);
    if (all.buffer !== bytes) all.set(new Words(bytes));
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, rows, format, type, all);
  }

  /** Draw a whole picture, and show it. */
  draw(p: Picture): void {
    const { gl, stats } = this;
    // Before anything new is sent: a question may have to wait until the
    // browser's graphics process is done with all that was sent before.
    this.finishPrograms(4);
    for (const { id, key } of p.programs) this.add(id, key);
    for (const t of p.textures) {
      const texture = this.newTexture(t.width, t.height, t.levels);
      for (let level = 0, at = 0; level < t.levels; level++) {
        const [w, h] = [levelSize(t.width, level), levelSize(t.height, level)];
        const texels = decodeTexture(t.format, w, h, t.bytes.subarray(at), t.palette, t.paletteFormat);
        gl.texSubImage2D(gl.TEXTURE_2D, level, 0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(texels.buffer));
        at += textureBytes(t.format, w, h);
      }
      this.images.set(t.id, { texture, width: t.width, height: t.height, target: null });
      stats.textures++;
    }

    // The big arrays, into the buffers that weren't used for the longest time.
    this.turn = (this.turn + 1) % TURNS;
    const turn = this.turns[this.turn];
    gl.bindVertexArray(turn.array);
    this.fill(0, 0, p.vertices, 4 * VERTEX_WORDS * p.vertexCount);
    this.fill(1, 0, p.indices, 4 * p.indexCount);
    this.fill(2, 0, p.blocks, p.blockBytes);
    this.fillTable(8, turn.matrices, p.matrices, p.matrixCount, MATRIX_FLOATS, true);
    this.fillTable(9, turn.colours, p.colours, p.colourCount, COLOUR_WORDS, false);

    // And now the list.
    this.toScreen();
    const r = new Int32Array(p.records, 0, p.recordCount * RECORD);
    for (let at = 0; at < r.length; at += RECORD) {
      if (r[at] === DRAW) this.drawTriangles(r, at, turn.blocks);
      else {
        if (r[at] === COPY) this.copy(r, at);
        else if (r[at] === SHOW) this.show(r, at);
        this.clear(r, at);
        gl.bindVertexArray(turn.array);
        this.toScreen();
      }
    }
    for (const id of p.gone) this.remove(id); // only now: this picture may have used them
  }

  // ---- not too far ahead ---------------------------------------------------------------

  // Calls to WebGL return long before anything is drawn: they are put into a
  // queue. So it's easy to send more than the graphics chip can do, and then all
  // is seen later and later. A FENCE is a mark in that queue, and one can ask if
  // it has gone by.

  /** One mark in the graphics chip's queue behind each picture. */
  private readonly fences: WebGLSync[] = [];
  /** Call this after draw(). */
  mark(): void {
    const { gl } = this;
    this.fences.push(gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)!);
    gl.flush(); // begin now, don't wait for more
  }
  /** Does the graphics chip have fewer than `most` pictures to do? It gets
   *  through with some only between two tasks of this thread, so `most` is
   *  also how many can be drawn in one. */
  keepsUp(most: number): boolean {
    const { gl, fences } = this;
    while (fences.length && gl.getSyncParameter(fences[0], gl.SYNC_STATUS) === gl.SIGNALED) gl.deleteSync(fences.shift()!);
    return fences.length < most;
  }

  /** What was last set, so as not to set it again: each call to WebGL costs
   *  something, and games change only little from one draw to the next. */
  private readonly last = {
    program: -1, state: "", blocks: new Int32Array(3), size: 0, pixels: 0, textures: new Int32Array(8), samplers: new Int32Array(8),
  };
  /** Something else has changed the switches: set everything anew. */
  private forget(): void {
    const { last } = this;
    [last.program, last.state] = [-1, ""];
    last.blocks.fill(-1);
    last.textures.fill(-2); // -1 is "none"
    last.samplers.fill(-1);
  }
  /** Draw to the screen again, after something else. */
  private toScreen(): void {
    const { gl, scale } = this;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.screen.target);
    gl.viewport(0, 0, WIDTH * scale, HEIGHT * scale);
    gl.enable(gl.SCISSOR_TEST);
    this.forget();
  }

  /** One DRAW: the record's words are explained at R in picture.ts. 704 is the
   *  size of the block "Lights". */
  private drawTriangles(r: Int32Array, at: number, blocks: WebGLBuffer): void {
    const { gl, last } = this;
    if (!r[at + R.count]) return;
    const program = this.programs.get(r[at + R.program])!;
    if (!program.ready) {
      this.stats.left++;
      return;
    }
    if (last.program !== r[at + R.program]) {
      gl.useProgram(program.program);
      last.program = r[at + R.program];
    }
    if (last.blocks[0] !== r[at + R.transform] || last.size !== program.transform) {
      last.size = program.transform; // it depends on the program
      gl.bindBufferRange(gl.UNIFORM_BUFFER, 0, blocks, (last.blocks[0] = r[at + R.transform]), program.transform);
    }
    if (last.blocks[1] !== r[at + R.lights]) gl.bindBufferRange(gl.UNIFORM_BUFFER, 1, blocks, (last.blocks[1] = r[at + R.lights]), 704);
    if (last.blocks[2] !== r[at + R.pixels] || last.pixels !== program.pixels) {
      last.pixels = program.pixels;
      gl.bindBufferRange(gl.UNIFORM_BUFFER, 2, blocks, (last.blocks[2] = r[at + R.pixels]), program.pixels);
    }
    for (const map of program.maps) {
      const [id, sampler] = [r[at + R.texture + map], r[at + R.sampler + map]];
      if (last.textures[map] !== id) {
        last.textures[map] = id;
        gl.activeTexture(gl.TEXTURE0 + map);
        gl.bindTexture(gl.TEXTURE_2D, this.images.get(id)?.texture ?? this.white);
      }
      if (last.samplers[map] !== sampler) gl.bindSampler(map, this.sampler((last.samplers[map] = sampler)));
    }
    const draw = (depth: number, blend: number, alpha: number): void => {
      if (alpha !== program.alpha) gl.uniform1f(program.alphaPlace, (program.alpha = alpha));
      if (!this.setState(r, at, depth, blend, alpha >= 0)) return;
      gl.drawElements(r[at + R.points] ? gl.POINTS : gl.TRIANGLES, r[at + R.count], gl.UNSIGNED_INT, 4 * r[at + R.first]);
      this.stats.draws++;
    };
    const [depth, blend] = [r[at + R.depth], r[at + R.blend]];
    if (!r[at + R.alpha]) return draw(depth, blend, -1);
    // The screen shall get another alpha than the one from the program. But if that
    // one is needed for blending (factors 4 and 5), a program can't put out both.
    // So draw it twice: first only colour, then only alpha. The second time, the
    // depth is that of the first (2: "equal"), if it was written.
    const alpha = (r[at + R.alpha] - 1) / 255;
    if (!(blend & 1 && blend & 8 && (((blend >> 8) & 6) === 4 || ((blend >> 5) & 6) === 4) && !(blend & 0x800))) return draw(depth, blend, alpha);
    draw(depth, blend & ~16, -1);
    draw((depth & 17) === 17 ? 1 | (2 << 1) : depth, blend & ~9, alpha);
  }

  /** Depth, blending and so on, from the registers 40 and 41: their bits are at
   *  BP_CHANGES and blending() in picture.ts. `constant`: alpha isn't blended, but
   *  simply written. False if nothing would be seen. */
  private setState(r: Int32Array, at: number, depth: number, blend: number, constant: boolean): boolean {
    const { gl, scale } = this;
    const cull = r[at + R.cull];
    if (cull === 3) return false;
    // "Scissor": the part of the screen to draw to. It may begin outside.
    const x = Math.max(r[at + R.x], 0);
    const y = Math.max(r[at + R.y], 0);
    const [w, h] = [r[at + R.x] + r[at + R.width] - x, r[at + R.y] + r[at + R.height] - y];
    if (w <= 0 || h <= 0) return false;
    const state = `${depth},${blend},${constant},${cull},${x},${y},${w},${h}`;
    if (state === this.last.state) return true;
    this.last.state = state;
    gl.scissor(x * scale, y * scale, w * scale, h * scale);
    if (cull) {
      gl.enable(gl.CULL_FACE);
      gl.cullFace(cull === 1 ? gl.BACK : gl.FRONT);
    } else gl.disable(gl.CULL_FACE);
    if (depth & 1) {
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.NEVER + ((depth >> 1) & 7)); // the same order: never, <, =, <=, >, !=, >=, always
      gl.depthMask((depth & 16) !== 0);
    } else gl.disable(gl.DEPTH_TEST); // which also means that no depth is written
    const colour = (blend & 8) !== 0;
    gl.colorMask(colour, colour, colour, (blend & 16) !== 0);
    if (blend & 1) {
      gl.enable(gl.BLEND);
      if (blend & 0x800) { // the old colour minus the new one, whatever the factors are
        gl.blendEquationSeparate(gl.FUNC_REVERSE_SUBTRACT, constant ? gl.FUNC_ADD : gl.FUNC_REVERSE_SUBTRACT);
        gl.blendFuncSeparate(gl.ONE, gl.ONE, gl.ONE, constant ? gl.ZERO : gl.ONE);
      } else {
        gl.blendEquation(gl.FUNC_ADD);
        // By number. 2 and 3 are "the other colour", so they depend on which of
        // the two is multiplied. WebGL has each "1 minus" right behind its factor.
        const factors = (other: number): number[] =>
          [gl.ZERO, gl.ONE, other, other + 1, gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.DST_ALPHA, gl.ONE_MINUS_DST_ALPHA];
        const [source, target] = [factors(gl.DST_COLOR)[(blend >> 8) & 7], factors(gl.SRC_COLOR)[(blend >> 5) & 7]];
        gl.blendFuncSeparate(source, target, constant ? gl.ONE : source, constant ? gl.ZERO : target);
      }
    } else gl.disable(gl.BLEND);
    return true;
  }

  /** From the screen to a texture. By drawing a triangle, since a program can put
   *  the parts of the colours elsewhere, and read depths; WebGL's own ways to copy
   *  can't. If the copy is half as large, smoothing mixes four pixels to one. */
  private copy(r: Int32Array, at: number): void {
    const { gl, scale } = this;
    const half = r[at + C.half];
    const [width, height] = [(r[at + C.width] >> half) * scale, (r[at + C.height] >> half) * scale];
    let image = this.images.get(r[at + C.texture]);
    if (!image || image.width !== width || image.height !== height || !image.target) {
      this.remove(r[at + C.texture]);
      this.images.set(r[at + C.texture], (image = this.newTarget(width, height)));
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, image.target);
    gl.viewport(0, 0, width, height);
    for (const x of [gl.SCISSOR_TEST, gl.BLEND, gl.DEPTH_TEST, gl.CULL_FACE]) gl.disable(x);
    gl.colorMask(true, true, true, true);
    gl.useProgram(this.copyProgram);
    gl.uniform4f(this.copyPlaces.part, r[at + C.x] / WIDTH, r[at + C.y] / HEIGHT, r[at + C.width] / WIDTH, r[at + C.height] / HEIGHT);
    gl.uniform1i(this.copyPlaces.format, r[at + C.format]);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.screen.texture);
    gl.bindSampler(0, null);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.far);
    gl.bindSampler(1, null);
    gl.bindVertexArray(this.nothing);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /** To the canvas, turned around: its first row is the bottom one. If the canvas
   *  has another size, "blit" makes it fit. The scissor would count here, too. */
  private show(r: Int32Array, at: number): void {
    const { gl, scale, canvas } = this;
    gl.disable(gl.SCISSOR_TEST);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.screen.target);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    const [x, y] = [r[at + C.x] * scale, r[at + C.y] * scale];
    gl.blitFramebuffer(
      x, y, x + r[at + C.width] * scale, y + r[at + C.height] * scale, 0, canvas.height, canvas.width, 0,
      gl.COLOR_BUFFER_BIT, gl.LINEAR,
    );
  }

  /** After a copy, the part of the screen that was copied can be cleared for the
   *  next picture. The scissor limits it, and colour and depth are only cleared if
   *  the game allows writing them. */
  private clear(r: Int32Array, at: number): void {
    if (!r[at + C.clear]) return;
    const { gl, scale } = this;
    this.toScreen();
    const colour = r[at + C.colour];
    gl.scissor(r[at + C.x] * scale, r[at + C.y] * scale, r[at + C.width] * scale, r[at + C.height] * scale);
    gl.clearColor(((colour >> 16) & 255) / 255, ((colour >> 8) & 255) / 255, (colour & 255) / 255, (colour >>> 24) / 255);
    gl.clearDepth(r[at + C.depthValue] / 0xffffff);
    const visible = (r[at + C.blend] & 8) !== 0;
    gl.colorMask(visible, visible, visible, (r[at + C.blend] & 16) !== 0);
    gl.depthMask((r[at + C.depth] & 16) !== 0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  }
}
