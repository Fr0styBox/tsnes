/**
 * From the graphics chip's settings to programs for today's.
 *
 * The GameCube's chip can't be programmed, but it has so many switches that
 * it comes close. All of them together would make a program that is much too
 * slow, since most are off. So each combination that a game uses gets a
 * program of its own, with only what is on. Melee needs about 130 in its
 * first two fights.
 *
 * What isn't a switch but a number, such as a colour or a matrix, isn't part
 * of the program (picture.ts, "Blocks"). Otherwise there would be thousands.
 *
 * The language is GLSL ES 3.00, that of WebGL 2.
 */

import type { ProgramKey } from "./picture";

const HEAD = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp isampler2D;
`;

/** Does a stage use the constant that is chosen for it? */
const usesConstant = (c: number, a: number): boolean =>
  [12, 8, 4, 0].some((s) => ((c >> s) & 15) === 14) || [13, 10, 7, 4].some((s) => ((a >> s) & 7) === 6);

/** What a program reads of the table of colours (picture.ts, addColours): which
 *  of the four registers, and whether it needs constants. The vertex program
 *  looks it up and passes it on: that is once per vertex, not per pixel. */
function coloursOf({ stages }: ProgramKey): { registers: number[]; constants: boolean } {
  const read = new Set<number>();
  let constants = false;
  for (let i = 0; i < stages.length; i += 4) {
    const [c, a] = [stages[i], stages[i + 1]];
    for (const s of [12, 8, 4, 0]) if (((c >> s) & 15) < 8) read.add(((c >> s) & 15) >> 1);
    for (const s of [13, 10, 7, 4]) if (((a >> s) & 7) < 4) read.add((a >> s) & 7);
    constants ||= usesConstant(c, a);
  }
  return { registers: [...read].sort(), constants };
}
/** The variables for that, which are the same for the whole triangle. */
const passed = (key: ProgramKey, way: "in" | "out"): string => {
  const { registers, constants } = coloursOf(key);
  return registers.map((i) => `flat ${way} ivec4 start${i};\n`).join("") + (constants ? `flat ${way} ivec4 constants;\n` : "");
};

/** Lights 0 to 7 that are on for a channel. */
const lightsOf = (control: number): number[] => {
  const mask = ((control >> 2) & 15) | ((control >> 7) & 0xf0);
  return [0, 1, 2, 3, 4, 5, 6, 7].filter((i) => (mask >> i) & 1);
};

/**
 * One channel: a colour or an alpha. Without light it's just the material's.
 * With it, light is added up, beginning with that of the surroundings, and
 * the material is multiplied by it. Both can be constant or come with the
 * vertex. `part` is "rgb" or "a".
 */
function channel(i: number, control: number, part: "rgb" | "a"): string {
  const type = part === "a" ? "float" : "vec3";
  const own = `colour${i}.${part}`;
  const material = control & 1 ? own : `l.material[${i}].${part}`;
  if (!(control & 2)) return `  result${i}.${part} = ${material};\n`;
  const attenuation = (control >> 9) & 3;
  const diffuse = (control >> 7) & 3;
  let text = `  { ${type} sum = ${control & 64 ? own : `l.ambient[${i}].${part}`};\n`;
  for (const n of lightsOf(control)) {
    const light = `l.lights[${n}]`;
    text += "    { ";
    if (attenuation === 3) { // a spotlight: weaker with the angle and the distance
      text += `vec3 to = ${light}.position.xyz - p; float d = length(to); to /= d;
      float angle = max(dot(to, ${light}.direction.xyz), 0.0);
      float weight = max(dot(${light}.angle.xyz, vec3(1, angle, angle * angle)), 0.0) / dot(${light}.distance.xyz, vec3(1, d, d * d));\n`;
    } else if (attenuation === 1) { // a highlight: "direction" is halfway between the light and us
      text += `vec3 to = normalize(${light}.position.xyz - p);
      float angle = dot(n, to) >= 0.0 ? max(dot(n, ${light}.direction.xyz), 0.0) : 0.0;
      vec3 far = ${diffuse ? `normalize(${light}.distance.xyz)` : `${light}.distance.xyz`};
      float weight = max(dot(${light}.angle.xyz, vec3(1, angle, angle * angle)), 0.0) / dot(far, vec3(1, angle, angle * angle));\n`;
    } else text += `vec3 to = normalize(${light}.position.xyz - p); float weight = 1.0;\n`;
    if (diffuse) text += `      weight *= ${diffuse === 2 ? "max(dot(n, to), 0.0)" : "dot(n, to)"};\n`;
    text += `      sum += weight * ${light}.colour.${part}; }\n`;
  }
  return `${text}    result${i}.${part} = ${material} * clamp(sum, 0.0, 1.0); }\n`;
}

/** Where a texture coordinate is made from. */
function source(row: number): string {
  if (row === 0) return "vec4(position, 1)";
  if (row === 1) return "vec4(normal.xyz * NORMAL, 1)";
  return `vec4(${row === 6 ? "uv1" : "uv0"}, 1, 1)`;
}

export function vertexShader(key: ProgramKey): string {
  const { channels, control, coordinates, second } = key;
  let text = `${HEAD}
layout(std140) uniform Transform {
  vec4 projection; vec2 projection2; float ortho, pointSize;
  vec2 size, origin; float depthRange, depthFar, unused0, unused1;
  vec4 matrix[${6 * Math.max(coordinates.length, 1)}];
} t;
struct Light { vec4 colour, angle, distance, position, direction; };
layout(std140) uniform Lights { vec4 ambient[2], material[2]; Light lights[8]; } l;
uniform sampler2D matrices;
uniform isampler2D colours;
uniform float zoom; // pixels that we draw for one of the console's

layout(location = 0) in vec3 position;
layout(location = 1) in vec4 normal;
layout(location = 2) in vec4 colour0;
layout(location = 3) in vec4 colour1;
layout(location = 4) in uint which;
layout(location = 5) in vec2 uv0;
layout(location = 6) in vec2 uv1;
out vec4 light0, light1;
${coordinates.map((_, i) => `out vec3 at${i};\n`).join("")}${passed(key, "out")}
const float NORMAL = 2.0; // 16 bits with 14 behind the point, but WebGL thinks 15

vec4 row(int n, int i) { return texelFetch(matrices, ivec2((n & 127) * 6 + i, n >> 7), 0); }
ivec4 colour(int n, int i) { return texelFetch(colours, ivec2((n & 127) * 5 + i, n >> 7), 0); }

void main() {
  int m = int(which & 0xffffu);
  vec4 here = vec4(position, 1);
  vec3 p = vec3(dot(row(m, 0), here), dot(row(m, 1), here), dot(row(m, 2), here));
  vec3 n = vec3(dot(row(m, 3).xyz, normal.xyz), dot(row(m, 4).xyz, normal.xyz), dot(row(m, 5).xyz, normal.xyz));
  n = dot(n, n) > 0.0 ? normalize(n) : n;

  // Projection. Then to pixels, and from there to what WebGL wants: -1 to 1
  // for the whole screen. (Everything still has to be divided by w.)
  float w = t.ortho != 0.0 ? 1.0 : -p.z;
  float k = t.ortho != 0.0 ? 1.0 : p.z;
  vec2 xy = vec2(t.projection.x * p.x + t.projection.y * k, t.projection.z * p.y + t.projection.w * k);
  float z = t.projection2.x * p.z + t.projection2.y;
  xy = xy * t.size + w * t.origin;
  gl_Position = vec4(xy / vec2(320, 264) - w, 2.0 * (z * t.depthRange + w * t.depthFar) - w, w);
  gl_PointSize = t.pointSize * zoom; // only used for points

  vec4 result0 = vec4(1), result1 = vec4(1);
`;
  for (let i = 0; i < channels; i++) text += channel(i, control[i], "rgb") + channel(i, control[2 + i], "a");
  text += "  light0 = result0;\n  light1 = result1;\n";
  const { registers, constants } = coloursOf(key);
  for (const i of registers) text += `  start${i} = colour(int(which >> 16), ${i});\n`;
  if (constants) text += "  constants = colour(int(which >> 16), 4);\n";
  coordinates.forEach((c, i) => {
    const type = (c >> 4) & 7;
    const matrix = (k: number): string => `t.matrix[${6 * i + k}]`;
    if (type === 1) { // for bumps, by moving a texture a little towards the light. Not moved here
      const from = (c >> 12) & 7;
      text += `  at${i} = ${from < i ? `at${from}` : "vec3(uv0, 1)"};\n`;
      return;
    }
    if (type >= 2) { // a colour as a place in a texture: for cartoons
      text += `  at${i} = vec3(result${type === 3 ? 1 : 0}.rg, 1);\n`;
      return;
    }
    text += `  { vec4 s = ${source((c >> 7) & 31)};
    vec3 q = vec3(dot(${matrix(0)}, s), dot(${matrix(1)}, s), ${c & 2 ? `dot(${matrix(2)}, s)` : "1.0"});\n`;
    if (second[i] >= 0) {
      if (second[i]) text += "    q = normalize(q);\n";
      text += `    q = vec3(dot(${matrix(3)}, vec4(q, 1)), dot(${matrix(4)}, vec4(q, 1)), dot(${matrix(5)}, vec4(q, 1)));\n`;
    }
    text += `    at${i} = q; }\n`;
  });
  return `${text}}\n`;
}

// ---- pixels --------------------------------------------------------------------------

/**
 * TEV, the colour stages. Each has four inputs, a to d, for colour and for
 * alpha, and calculates, with whole numbers where 255 is 1,
 *
 *   d + a * (1 - c) + b * c       (or minus; then times 1, 2, 4 or a half)
 *
 * or compares a with b, and adds c if it's larger. The result goes to one of
 * four registers, that later stages can use.
 */
const COLOUR_INPUT = [
  "prev.rgb", "prev.aaa", "c0.rgb", "c0.aaa", "c1.rgb", "c1.aaa", "c2.rgb", "c2.aaa",
  "tex.rgb", "tex.aaa", "ras.rgb", "ras.aaa", "ivec3(255)", "ivec3(128)", "constant.rgb", "ivec3(0)",
];
const ALPHA_INPUT = ["prev.a", "c0.a", "c1.a", "c2.a", "tex.a", "ras.a", "constant.a", "0"];
const REGISTER = ["prev", "c0", "c1", "c2"];

/** Constants: eighths, or one of four registers or one part of one. A register
 *  is one number with 8 bits for each part. */
function constant(select: number, alpha: boolean): string {
  const all = (x: string): string => (alpha ? x : `ivec3(${x})`);
  if (select < 8) return all(String(Math.round((255 * (8 - select)) / 8)));
  if (select < 12) return all("0");
  if (select < 16) return alpha ? "0" : `(ivec3(constants.${"xyzw"[select - 12]}) >> ivec3(0, 8, 16) & 255)`;
  return all(`(constants.${"xyzw"[select & 3]} >> ${8 * ((select - 16) >> 2)} & 255)`);
}

/** One stage's calculation, from the number that describes it. (Mind the
 *  brackets: + comes before << in this language, as in most.) */
export function combine(e: number, alpha: boolean): string {
  const inputs = alpha ? ALPHA_INPUT : COLOUR_INPUT;
  const at = (shift: number): string => inputs[(e >> shift) & (alpha ? 7 : 15)];
  const [a, b, c, d] = alpha ? [at(13), at(10), at(7), at(4)] : [at(12), at(8), at(4), at(0)];
  const type = alpha ? "int" : "ivec3";
  const [bias, minus, scale] = [(e >> 16) & 3, (e >> 18) & 1, (e >> 20) & 3];
  let result: string;
  if (bias === 3) {
    // Compare: only red; red and green as one number; all three; or each
    // for itself.
    const test = minus ? "==" : ">";
    const number = (x: string): string => scale === 0 ? `(${x}.r & 255)` :
      scale === 1 ? `((${x}.g & 255) << 8 | (${x}.r & 255))` : `((${x}.b & 255) << 16 | (${x}.g & 255) << 8 | (${x}.r & 255))`;
    if (scale < 3) result = `${d} + (${number("ca")} ${test} ${number("cb")} ? (${c} & 255) : ${type}(0))`; // of the colours, also for alpha
    else if (alpha) result = `${d} + ((${a} & 255) ${test} (${b} & 255) ? (${c} & 255) : 0)`;
    else result = `${d} + (${c} & 255) * ivec3(${minus ? "equal" : "greaterThan"}(${a} & 255, ${b} & 255))`;
  } else {
    const times = (x: string): string => (scale === 1 || scale === 2 ? `(${x} << ${scale})` : x);
    // For rounding, before the division by 256; so that half goes up, also if
    // it's subtracted.
    const half = scale === 3 ? "" : minus ? " + 127" : " + 128";
    const start = times(`(${d}${bias ? (bias === 1 ? " + 128" : " - 128") : ""})`);
    result = `(${start} ${minus ? "-" : "+"} ((${times(`mix8(${a}, ${b}, ${c})`)}${half}) >> 8))${scale === 3 ? " >> 1" : ""}`;
  }
  // Clamped to a colour, or to what a register can hold: 11 bits with sign.
  return (e >> 19) & 1 ? `clamp(${result}, 0, 255)` : `clamp(${result}, -1024, 1023)`;
}

const COMPARE = ["false", "a < REF", "a == REF", "a <= REF", "a > REF", "a != REF", "a >= REF", "true"];

export function pixelShader(key: ProgramKey): string {
  const { coordinates, stages, swaps, alphaTest, fog, depth } = key;
  let text = `${HEAD}
layout(std140) uniform Pixels {
  ivec4 test; vec4 scale[4]; vec4 fogColour, fog; ivec4 depth;
} d;
${mapsOf(key).map((m) => `uniform sampler2D map${m};\n`).join("")}
in vec4 light0, light1;
${coordinates.map((_, i) => `in vec3 at${i};\n`).join("")}${passed(key, "in")}
out vec4 result;

// a * (1 - c) + b * c, times 256. 255 has to count as 1, so c is raised a bit.
int mix8(int a, int b, int c) { a &= 255; b &= 255; c &= 255; return (a << 8) + (b - a) * (c + (c >> 7)); }
ivec3 mix8(ivec3 a, ivec3 b, ivec3 c) { a &= 255; b &= 255; c &= 255; return (a << 8) + (b - a) * (c + (c >> 7)); }

void main() {
  ivec4 ${REGISTER.map((name, i) => `${name} = ${coloursOf(key).registers.includes(i) ? `start${i}` : "ivec4(0)"}`).join(", ")};
  ivec4 lit0 = ivec4(light0 * 255.0 + 0.5), lit1 = ivec4(light1 * 255.0 + 0.5);
  ivec4 tex, ras, constant; ivec3 colour, ca, cb; int alpha;
${depth ? "  ivec4 texDepth = ivec4(0);\n" : ""}`;
  /** Parts of a colour in another order: one of four tables. */
  const swap = (table: number): string => {
    const [rg, ba] = [swaps[2 * table], swaps[2 * table + 1]];
    return [rg & 3, rg >> 2, ba & 3, ba >> 2].map((i) => "rgba"[i]).join("");
  };
  for (let i = 0; i < stages.length; i += 4) {
    const [c, a, order, constants] = stages.slice(i, i + 4);
    const [map, coordinate, lit] = [order & 7, (order >> 3) & 7, (order >> 7) & 7];
    text += `  // stage ${i / 4}\n`;
    if (order & 64) {
      const at = coordinate < coordinates.length ? `at${coordinate}` : "vec3(0, 0, 1)";
      const scale = `d.scale[${map >> 1}].${map & 1 ? "zw" : "xy"}`;
      // How much to add to the level that the graphics chip chooses.
      const bias = `float(d.test.${map < 4 ? "z" : "w"} << ${24 - 8 * (map & 3)} >> 24) / 32.0`;
      text += `  tex = ivec4(texture(map${map}, ${at}.xy / ${at}.z * ${scale}, ${bias}) * 255.0 + 0.5).${swap((a >> 2) & 3)};\n`;
      if (depth) text += "  texDepth = tex;\n"; // of these, the last one counts
    } else text += "  tex = ivec4(255);\n";
    text += `  ras = ${lit === 0 ? "lit0" : lit === 1 ? "lit1" : "ivec4(0)"}.${swap(a & 3)};\n`;
    if (usesConstant(c, a)) text += `  constant = ivec4(${constant(constants & 31, false)}, ${constant(constants >> 5, true)});\n`;
    if (((a >> 16) & 3) === 3 || ((c >> 16) & 3) === 3) text += `  ca = ${COLOUR_INPUT[(c >> 12) & 15]}; cb = ${COLOUR_INPUT[(c >> 8) & 15]};\n`;
    text += `  colour = ${combine(c, false)};\n  alpha = ${combine(a, true)};\n`;
    text += `  ${REGISTER[(c >> 22) & 3]}.rgb = colour; ${REGISTER[(a >> 22) & 3]}.a = alpha;\n`;
  }
  // What counts is what the last stage wrote, wherever that went.
  const [c, a] = stages.slice(-4);
  text += `  prev = ivec4(${REGISTER[(c >> 22) & 3]}.rgb, ${REGISTER[(a >> 22) & 3]}.a) & 255;\n`;
  const tests = [COMPARE[alphaTest & 7], COMPARE[(alphaTest >> 3) & 7]].map((t, i) => `(${t.replaceAll("a ", "prev.a ").replace("REF", `d.test.${"xy"[i]}`)})`);
  const pass = `${tests[0]} ${["&&", "||", "!=", "=="][alphaTest >> 6]} ${tests[1]}`;
  if (pass !== "(true) && (true)" && pass !== "(true) || (true)") text += `  if (!(${pass})) discard;\n`;
  if (depth) {
    // A texture can hold how far away each of its pixels is. Then what is drawn
    // isn't flat, though it's only a rectangle: each pixel is compared with
    // the screen by itself. A depth has 24 bits, 8 in each of three colours.
    // Smaller ones have the lower 8 bits as brightness and the rest as alpha.
    const parts = ["ivec4(0, 0, 0, 1)", "ivec4(1, 0, 0, 256)", "ivec4(65536, 256, 1, 0)"][depth & 3] ?? "ivec4(0)";
    text += `  { ivec4 v = texDepth * ${parts};
    int far = v.r + v.g + v.b + v.a + d.depth.x${depth >> 2 === 1 ? " + int(round(gl_FragCoord.z * 16777215.0))" : ""};
    gl_FragDepth = float(far & 0xffffff) / 16777215.0; }\n`;
  }
  if (fog) {
    // The depth that is stored isn't the distance, but goes up less and less.
    // Turn it back, except if there is no perspective.
    text += `  float z = ${depth ? "gl_FragDepth" : "gl_FragCoord.z"};
  float far = clamp(${fog & 1 ? "d.fog.x * z" : "d.fog.x / (d.fog.y - z * d.fog.w)"} - d.fog.z, 0.0, 1.0);\n`;
    const type = fog >> 1;
    if (type >= 4) text += `  far = ${["1.0 - exp2(-8.0 * far)", "1.0 - exp2(-8.0 * far * far)", "exp2(-8.0 * (1.0 - far))", "exp2(-8.0 * (1.0 - far) * (1.0 - far))"][type - 4]};\n`;
    text += "  result = vec4(mix(vec3(prev.rgb) / 255.0, d.fogColour.rgb, far), float(prev.a) / 255.0);\n";
  } else text += "  result = vec4(prev) / 255.0;\n";
  return `${text}}\n`;
}
/** Which textures a program looks at. */
export function mapsOf(key: ProgramKey): number[] {
  const maps = new Set<number>();
  for (let i = 0; i < key.stages.length; i += 4) if (key.stages[i + 2] & 64) maps.add(key.stages[i + 2] & 7);
  return [...maps];
}
