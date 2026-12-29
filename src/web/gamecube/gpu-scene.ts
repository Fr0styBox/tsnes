/**
 * Can this device's graphics chip draw what Melee sends, 60 times a second?
 *
 * Nothing here emulates anything. It is a made-up picture that is as much
 * work as one of a fight in Melee. How much that is was counted in what the
 * game sends to its graphics chip: 4,700 draw commands, which can be joined
 * into 850 where nothing changes in between, with 70,000 vertices, 90
 * different settings of the pixel stages, and 190 textures. A device that is too
 * slow for this is too slow for the real thing.
 *
 * It is drawn in two ways, to compare them: with WebGPU (gpu-bench.ts), and
 * with WebGL 2 (gl-bench.ts), which is older, but which every phone has. This
 * file has what they share: the scene, and measuring.
 *
 * There are two costs: our processor time for telling the graphics chip what
 * to do, and the chip's time for doing it. Both have to fit into a 60th of a
 * second, but they may overlap.
 *
 * Phones draw in TILES: small squares, each in fast memory of its own, copied
 * to and from normal memory at the start and end of a pass. That makes many
 * passes expensive. A GameCube game that copies the screen to a texture in
 * the middle of a picture, as Melee does six times, forces a new pass.
 */

/** What is drawn with one set of settings. */
export const BATCHES = 850;
/** Per batch: strips of triangles, each one a draw command of the game. */
export const STRIPS = 5;
const STRIP = 16; // vertices
export const INDICES_PER_STRIP = 3 * (STRIP - 2);
/** Different programs with their settings. "Pipeline" is WebGPU's name. */
export const PIPELINES = 90;
export const TEXTURES = 190;
export const TEXTURE = 128; // width and height
/** In between, the screen is copied to a texture. */
export const PASSES = 6;
/** How often each pixel is drawn over. This one isn't counted, but assumed. */
const LAYERS = 6;

/** Position (3 floats), normal and colour (4 bytes each), texture coordinates
 *  (2 floats), number of its matrix. */
export const VERTEX_BYTES = 32;
/** Settings per batch. Offsets into a buffer have to be multiples of this. */
export const UNIFORM = 256;
/** Bytes that they really have: see Motion. */
export const UNIFORM_USED = 128;
export const MATRICES = 1000; // 3 x 4 each: 12,000 numbers. Melee changes 33,000

/** The GameCube draws pictures of 640 by 528 at most. */
export const WIDTH = 640;
export const HEIGHT = 528;

const FIELD = 1000 / 59.94;

/** Where text goes: what is being done now, and lines of the report. */
export interface Output {
  now(text: string): void;
  line(text: string): void;
}

/** The same random numbers every time, from 0 to 1 ("xorshift"). So all devices
 *  draw the same scene. */
export function random(seed: number): () => number {
  let x = seed;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) / 2 ** 32;
  };
}

/** What kind of pipeline number `n` is: with a second texture, with holes
 *  where the texture is transparent, or mixed with what is behind it. */
export const hasTwo = (n: number): boolean => n % 2 === 1;
export const hasHoles = (n: number): boolean => n % 3 === 0;
export const isMixed = (n: number): boolean => n % 3 === 1;

/**
 * Pixel programs like those that a GameCube game needs. Its pixel unit, TEV,
 * has up to 16 stages. Each calculates, with whole numbers,
 *
 *   d + a * (1 - c) + b * c
 *
 * from textures, light, constants and the result of the stage before. Which
 * of them goes where is a setting, so each setting becomes a program. (The real
 * ones are made in cores/gamecube/gx/shader.ts.)
 *
 * Returns the stages of pipeline `n`. `int4` is what the language calls four
 * whole numbers; apart from that, WGSL and GLSL look the same here.
 */
export function stages(n: number, int4: "vec4i" | "ivec4"): string {
  const pick = random(n * 7919 + 1);
  const inputs = ["prev", "light", "tex0", hasTwo(n) ? "tex1" : "tex0", "u.colour", `${int4}(128)`];
  const input = (): string => inputs[Math.floor(pick() * inputs.length)];
  let text = "";
  for (let i = 0; i < 1 + (n % 4); i++) {
    const [b, c, d] = [input(), input(), i === 0 ? `${int4}(0)` : "prev"];
    const a = i === 0 ? "tex0" : input();
    text += `  prev = clamp((${a} * (${int4}(256) - ${c}) + ${b} * ${c}) / 256 + ${d} / 2, ${int4}(0), ${int4}(255));\n`;
  }
  return text;
}

/** One texture after the other: a colour and a pattern, some of it
 *  transparent. */
export function* textures(): Generator<Uint8Array<ArrayBuffer>> {
  const chance = random(1234567);
  for (let n = 0; n < TEXTURES; n++) {
    const texels = new Uint8Array(TEXTURE * TEXTURE * 4);
    const [r, g, b, bits] = [chance() * 255, chance() * 255, chance() * 255, 3 + Math.floor(chance() * 3)];
    for (let i = 0; i < TEXTURE * TEXTURE; i++) {
      const light = ((i >> bits) ^ (i >> (7 + bits))) & 1 ? 1 : 0.6;
      texels.set([r * light, g * light, b * light, light === 1 ? 255 : 30], 4 * i);
    }
    yield texels;
  }
}
/** Which second texture goes with texture `n`. */
export const partner = (n: number): number => (n * 7 + 3) % TEXTURES;

/** A batch is a patch somewhere on the screen, at some depth; all together
 *  cover it LAYERS times. */
export function makeVertices(): Float32Array<ArrayBuffer> {
  const chance = random(7654321);
  const vertices = new Float32Array(BATCHES * STRIPS * STRIP * VERTEX_BYTES / 4);
  const bits = new Uint32Array(vertices.buffer);
  const side = Math.sqrt((LAYERS * 4) / BATCHES); // the screen is 2 by 2
  for (let n = 0, at = 0; n < BATCHES; n++) {
    const [x, y, z] = [chance() * 2 - 1, chance() * 2 - 1, chance() * 0.9 + 0.05];
    for (let strip = 0; strip < STRIPS; strip++) {
      for (let i = 0; i < STRIP; i++, at += VERTEX_BYTES / 4) {
        // A strip goes from left to right, up and down: / \ / \ /
        const u = (i >> 1) / (STRIP / 2 - 1);
        const v = (strip + (i & 1)) / STRIPS;
        vertices.set([x + (u - 0.5) * side, y + (v - 0.5) * side, z], at);
        bits[at + 3] = 0x7f0000; // the normal: towards us
        bits[at + 4] = 0xffffffff;
        vertices.set([u, v], at + 5);
        bits[at + 7] = n % MATRICES;
      }
    }
  }
  return vertices;
}

/** Strips can't be joined, but triangles can: every three neighbours. */
export function makeIndices(): Uint32Array<ArrayBuffer> {
  const indices = new Uint32Array(BATCHES * STRIPS * INDICES_PER_STRIP);
  for (let strip = 0, at = 0; strip < BATCHES * STRIPS; strip++) {
    for (let i = 0; i < STRIP - 2; i++) for (let k = 0; k < 3; k++) indices[at++] = strip * STRIP + i + k;
  }
  return indices;
}

/** Everything moves a little, so that everything has to be sent anew. A matrix
 *  has 3 rows of 4: here, a 1 in each row for "no turning", and in the fourth
 *  column how far it's moved. */
export class Motion {
  readonly matrices = new Float32Array(MATRICES * 12);
  readonly uniforms = new Float32Array(BATCHES * UNIFORM / 4);
  private readonly bits = new Int32Array(this.uniforms.buffer);

  to(frame: number): void {
    const { matrices, uniforms, bits } = this;
    for (let n = 0; n < MATRICES; n++) {
      const m = 12 * n;
      matrices[m] = matrices[m + 5] = matrices[m + 10] = 1;
      matrices[m + 3] = Math.sin(frame * 0.02 + n) * 0.1;
      matrices[m + 7] = Math.cos(frame * 0.02 + n) * 0.1;
    }
    for (let n = 0; n < BATCHES; n++) {
      const at = n * UNIFORM / 4;
      uniforms[at] = uniforms[at + 5] = uniforms[at + 10] = uniforms[at + 15] = 1; // projection: none
      uniforms[at + 18] = 1; //                 light from the front,
      uniforms[at + 19] = 0.7; //               and how strong
      uniforms.fill(0.3, at + 20, at + 24); //  from everywhere
      bits.fill(200, at + 24, at + 28); //      a constant colour
      uniforms[at + 28] = uniforms[at + 29] = 1; // texture: size and place
      uniforms[at + 30] = frame * 0.001;
    }
  }
}

/** Pipeline and texture of a batch: another one each time. */
export const pipelineOf = (batch: number): number => (batch * 31) % PIPELINES;
export const textureOf = (batch: number): number => (batch * 17) % TEXTURES;
/** The first batch of a pass. */
export const passStart = (pass: number): number => Math.floor((BATCHES * pass) / PASSES);

/** What to draw. */
export interface Test {
  name: string;
  /** Pixels in each direction, compared to the console. */
  scale: number;
  /** Draw commands one by one, or joined. */
  joined: boolean;
}
export const TESTS: readonly Test[] = [
  { name: "joined, 640 x 528", scale: 1, joined: true },
  { name: "joined, 1280 x 1056", scale: 2, joined: true },
  { name: "not joined, 640 x 528", scale: 1, joined: false },
];

/** A way to draw it. */
export interface Painter {
  /** Hand in everything for one picture, and show it if `visible`. Resolves
   *  when it has been drawn: with the milliseconds that the graphics chip
   *  worked on it, or null if it can't tell. */
  draw(frame: number, visible: boolean): Promise<number | null>;
  /** Number of different colours in the last picture. */
  colours(): Promise<number>; // tells an empty picture from a real one
  close(): void;
}

/** Median and slowest 5%. */
function spread(times: number[]): string {
  if (!times.length) return "unknown";
  const sorted = Float64Array.from(times).sort();
  return `${sorted[sorted.length >> 1].toFixed(1)} ms, slowest 5% from ${sorted[Math.floor(sorted.length * 0.95)].toFixed(1)}`;
}

/** How long to measure at full speed, and at the speed of a game. */
const FLAT_OUT = 5000; // milliseconds
const NORMAL = 15_000;

/** Draw one test's pictures for a while, and write what came out. */
export async function measure(test: Test, painter: Painter, out: Output): Promise<void> {
  let chip: number[] = []; //   times of the graphics chip
  let ours: number[] = []; //   of us, telling it what to do
  let waits: number[] = []; //  from handing in until done
  let working = 0; //           pictures the graphics chip hasn't finished
  let done = 0;
  const draw = async (frame: number, visible: boolean): Promise<void> => {
    const began = performance.now();
    const result = painter.draw(frame, visible);
    const sent = performance.now();
    ours.push(sent - began);
    working++;
    const time = await result;
    working--;
    done++;
    waits.push(performance.now() - sent);
    if (time !== null) chip.push(time);
  };
  const results = (): string => `commands ${spread(ours)}; ` +
    (chip.length ? `graphics chip ${spread(chip)}` : `until drawn ${spread(waits)}`);
  const reset = (): void => {
    [chip, ours, waits, done] = [[], [], [], 0];
  };

  // As fast as possible, for how much is left over. Two at a time, so that
  // the graphics chip doesn't wait for us.
  out.now(`${test.name}: as fast as possible`);
  for (let i = 0; i < 20; i++) await draw(i, false); // warm up
  reset();
  let begin = performance.now();
  const row = async (): Promise<void> => {
    for (let i = 0; performance.now() - begin < FLAT_OUT; i++) await draw(i, false);
  };
  await Promise.all([row(), row()]);
  out.line(`${test.name}, as fast as possible: ${((1000 * done) / (performance.now() - begin)).toFixed(0)} pictures per second; ${results()}`);

  // At the speed of the game.
  reset();
  begin = performance.now();
  let [due, late, shown] = [begin, 0, begin];
  for (let i = 0; ;) {
    await new Promise((resolve) => requestAnimationFrame(resolve));
    const now = performance.now();
    if (now - begin > NORMAL) break;
    if (now < due - 2) continue; // screens may be faster than 60 per second
    if (working >= 2) continue; //  it doesn't keep up
    while (now > due + FIELD) { //  a picture was missed
      late++;
      due += FIELD;
    }
    due += FIELD;
    void draw(i++, true);
    if (now - shown > 1000) {
      shown = now;
      out.now(`${test.name}: ${((NORMAL - now + begin) / 1000).toFixed(0)} s left`);
    }
  }
  const pace = (1000 * done) / (performance.now() - begin);
  while (working) await new Promise((resolve) => setTimeout(resolve, 5));
  out.line(`${test.name}, at normal speed: ${pace.toFixed(1)} pictures per second, ${late} missed; ${results()}`);

  // Is there a picture at all?
  const colours = await painter.colours();
  if (colours < 1000) out.line(`the picture is wrong: only ${colours} colours`);
  painter.close();
}
