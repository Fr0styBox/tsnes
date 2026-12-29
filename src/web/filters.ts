/**
 * Optional picture filters: WebGL2 fragment shaders that redraw the
 * console's small frame at the display's full resolution.
 *
 * They run on the GPU after a frame is finished, so the cores never know
 * about them and emulation (and TAS replay) is unaffected. The shader runs
 * once per *display* pixel and works out what to show from the nearby
 * *source* pixels, which is why it can draw curves and scanlines finer
 * than the console's own pixels.
 */

/** What a console's games were made to be seen on. A Game Boy never had
 *  scanlines, and a TV set has no dots with gaps between them. */
export type Screen = "tv" | "lcd";

/** Settings choices, in menu order. "off" bypasses WebGL entirely. `only`: makes
 *  sense for one kind of screen. */
const FILTERS = [
  { id: "off", label: "Off", hint: "Sharp, square pixels" },
  { id: "smooth", label: "Smooth", hint: "Rounds off the corners of pixel art" },
  { id: "soft", label: "Soft", hint: "Gentle blur" },
  { id: "scanlines", label: "Scanlines", hint: "Dark lines between rows, flat screen", only: "tv" },
  { id: "crt", label: "CRT", hint: "Old TV: curved glass, scanlines, colour mask and glow", only: "tv" },
  { id: "lcd", label: "LCD", hint: "The console's own screen: a grid of dots, and paler colours", only: "lcd" },
] as const;

export type FilterId = (typeof FILTERS)[number]["id"];
type ShaderId = Exclude<FilterId, "off">;

export function filtersFor(screen: Screen) {
  return FILTERS.filter((f) => !("only" in f) || f.only === screen);
}

/** Guards against stale or hand-edited saved settings. */
export function isFilterFor(screen: Screen, value: unknown): value is FilterId {
  return filtersFor(screen).some((f) => f.id === value);
}

// One triangle big enough to cover the whole viewport.
const VERTEX = `#version 300 es
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

/** Shared by every filter; each adds `vec3 shade(vec2 uv)`, where uv runs
 *  0..1 from the picture's top left. */
const PRELUDE = `#version 300 es
precision highp float;
precision highp int;
uniform sampler2D uFrame;
uniform vec2 uSize;   // source picture, in console pixels
uniform vec4 uRect;   // where it goes on the canvas: x, y, width, height
uniform float uLines; // scanlines from top to bottom
uniform vec3 uGap;    // LCD: what is between the dots
out vec4 outColor;

vec3 px(ivec2 p) {
  return texelFetch(uFrame, clamp(p, ivec2(0), ivec2(uSize) - 1), 0).rgb;
}
// Light adds up linearly but pixel values are gamma encoded, so beams and
// glow are mixed in linear light (gamma 2.2) and converted back at the end.
vec3 toLinear(vec3 c) { return pow(c, vec3(2.2)); }
vec3 toGamma(vec3 c) { return pow(max(c, 0.0), vec3(1.0 / 2.2)); }
`;

const MAIN = `
void main() {
  vec2 uv = (gl_FragCoord.xy - uRect.xy) / uRect.zw;
  outColor = vec4(shade(vec2(uv.x, 1.0 - uv.y)), 1.0);
}`;

/**
 * A CRT draws each row as one sweep of a beam whose spot is bright in the
 * middle and fades out before the next row: that gap is the scanline.
 * Brighter rows make a fatter spot, so highlights close the gap.
 * Needs `vec3 row(float x, int y)`: linear colour along one line.
 */
const BEAM = `
vec3 beam(vec2 uv) {
  float y = uv.y * uLines - 0.5;
  float line = floor(y);
  vec3 sum = vec3(0.0);
  for (int i = -1; i <= 2; i++) {
    float at = line + float(i);
    if (at < 0.0 || at >= uLines) continue;
    vec3 c = row(uv.x * uSize.x, int((at + 0.5) * uSize.y / uLines));
    vec3 width = mix(vec3(0.27), vec3(0.42), sqrt(c));
    vec3 d = (y - at) / width;
    sum += c * exp(-0.5 * d * d);
  }
  // Below about 3 display pixels per line the gaps can't be drawn evenly
  // and would turn into broad bands, so fade to a plain picture.
  float room = smoothstep(2.0, 3.0, uRect.w / uLines);
  return mix(row(uv.x * uSize.x, int(uv.y * uSize.y)), sum, room);
}`;

const SHADERS: Record<ShaderId, string> = {
  /**
   * Edge smoothing after Hyllian's xBR. For each corner of a pixel, ask
   * whether a diagonal edge runs across it: are colours more alike along
   * that diagonal than across it? If so, cut the corner off along a line
   * and fill it with the neighbour's colour. Two extra slopes (1:2 and
   * 2:1) keep shallow and steep edges from looking like staircases.
   */
  smooth: `
// Eyes notice brightness steps far more than hue steps: weigh them so.
float dist(vec3 a, vec3 b) {
  vec3 d = a - b;
  float y = dot(d, vec3(0.299, 0.587, 0.114));
  return abs(y) + 0.3 * abs(d.b - y) + 0.3 * abs(d.r - y);
}
// Loose on purpose: a black drop shadow on a dark background has to count
// as one colour, or the ends of thin letters get cut off.
bool same(vec3 a, vec3 b) { return dist(a, b) < 0.22; }

// Pixel layout, turned so the corner in question is bottom right:
//        B  C
//     D  E  F  F4
//     G  H  I  I4
//        H5 I5
void corner(ivec2 p, ivec2 r, ivec2 d, vec2 f, float aa, inout vec3 color) {
  vec3 E = px(p), F = px(p + r), H = px(p + d);
  if (E == F || E == H) return;
  vec3 B = px(p - d), C = px(p - d + r), D = px(p - r), G = px(p - r + d);
  vec3 I = px(p + r + d), F4 = px(p + 2 * r), I4 = px(p + 2 * r + d);
  vec3 H5 = px(p + 2 * d), I5 = px(p + 2 * d + r);

  float along = dist(E, C) + dist(E, G) + dist(I, H5) + dist(I, F4) + 4.0 * dist(H, F);
  float across = dist(H, D) + dist(H, I5) + dist(F, I4) + dist(F, B) + 4.0 * dist(E, I);
  if (along >= across) return;
  // Leave the corners of real squares alone.
  bool edge = (!same(F, B) && !same(F, C)) || (!same(H, D) && !same(H, G))
    || (same(E, I) && ((!same(F, F4) && !same(F, I4)) || (!same(H, H5) && !same(H, I5))))
    || same(E, G) || same(E, C);
  if (!edge) return;

  float cut = smoothstep(1.5 - aa, 1.5 + aa, f.x + f.y);
  float fg = dist(F, G), hc = dist(H, C);
  if (2.0 * fg <= hc && E != G && D != G)
    cut = max(cut, smoothstep(1.0 - aa, 1.0 + aa, 0.5 * f.x + f.y));
  if (fg >= 2.0 * hc && E != C && B != C)
    cut = max(cut, smoothstep(1.0 - aa, 1.0 + aa, f.x + 0.5 * f.y));
  color = mix(color, dist(E, F) <= dist(E, H) ? F : H, cut);
}
vec3 shade(vec2 uv) {
  vec2 pos = uv * uSize;
  ivec2 p = ivec2(floor(pos));
  vec2 f = fract(pos);
  float aa = clamp(0.7 * uSize.y / uRect.w, 0.02, 0.5); // about a display pixel
  vec3 color = px(p);
  ivec2 X = ivec2(1, 0), Y = ivec2(0, 1);
  corner(p, X, Y, f, aa, color);
  corner(p, -X, Y, vec2(1.0 - f.x, f.y), aa, color);
  corner(p, X, -Y, vec2(f.x, 1.0 - f.y), aa, color);
  corner(p, -X, -Y, 1.0 - f, aa, color);
  return color;
}`,

  /** Bicubic scaling with the Mitchell-Netravali curve: a compromise
   *  between blurry (plain bilinear) and ringing (sharper cubics). */
  soft: `
vec4 weights(float t) {
  vec4 d = abs(vec4(-1.0, 0.0, 1.0, 2.0) - t);
  vec4 near = (7.0 * d * d * d - 12.0 * d * d + 16.0 / 3.0) / 6.0;
  vec4 far = (-7.0 / 3.0 * d * d * d + 12.0 * d * d - 20.0 * d + 32.0 / 3.0) / 6.0;
  return mix(near, far, step(1.0, d));
}
vec3 shade(vec2 uv) {
  vec2 pos = uv * uSize - 0.5;
  ivec2 p = ivec2(floor(pos));
  vec4 wx = weights(fract(pos.x)), wy = weights(fract(pos.y));
  vec3 sum = vec3(0.0);
  for (int y = 0; y < 4; y++)
    for (int x = 0; x < 4; x++)
      sum += px(p + ivec2(x - 1, y - 1)) * wx[x] * wy[y];
  return clamp(sum, 0.0, 1.0);
}`,

  scanlines: `
vec3 row(float x, int y) {
  // Hard pixel edges, blended over just one display pixel so that uneven
  // scales don't make some columns wider than others.
  float at = floor(x + 0.5);
  float t = clamp((x - at) * uRect.z / uSize.x + 0.5, 0.0, 1.0);
  return toLinear(mix(px(ivec2(int(at) - 1, y)), px(ivec2(int(at), y)), t));
}
${BEAM}
vec3 shade(vec2 uv) {
  return toGamma(min(beam(uv) * 1.15, 1.0));
}`,

  crt: `
vec3 row(float x, int y) {
  // The beam can't change brightness instantly: neighbours run together.
  float at = floor(x - 0.5);
  vec3 sum = vec3(0.0);
  float total = 0.0;
  for (int i = -1; i <= 2; i++) {
    float d = (x - (at + float(i) + 0.5)) / 0.48;
    float w = exp(-0.5 * d * d);
    sum += toLinear(px(ivec2(int(at) + i, y))) * w;
    total += w;
  }
  return sum / total;
}
${BEAM}
vec3 shade(vec2 uv) {
  // Bulging glass: push the picture in towards the corners.
  vec2 c = uv * 2.0 - 1.0;
  c *= 1.0 + vec2(0.022, 0.032) * c.yx * c.yx;
  // Rounded screen corners, as the distance outside a rounded box.
  vec2 aspect = vec2(uRect.z / uRect.w, 1.0);
  vec2 q = abs(c) * aspect - (aspect - 0.07);
  float outside = length(max(q, 0.0)) - 0.07;
  float glass = 1.0 - smoothstep(-0.008, 0.002, outside);
  if (glass == 0.0) return vec3(0.0);
  vec2 p = c * 0.5 + 0.5;

  vec3 light = beam(p);
  // Light scattering in the glass: add a little of a very small copy.
  light += 0.08 * toLinear(textureLod(uFrame, p, 3.0).rgb);

  // Aperture grille: the picture is made of red, green and blue stripes.
  // Stripes get wider on dense displays, or they'd be too fine to see.
  float stripe = max(1.0, floor(uRect.w / uLines / 4.0));
  int phase = int(gl_FragCoord.x / stripe) % 3;
  vec3 mask = vec3(0.78);
  mask[phase] = 1.0;
  light *= mask * 1.5;

  // Tubes are dimmer away from the centre.
  light *= 1.0 - 0.14 * dot(c, c) * 0.5;
  return toGamma(min(light, 1.0)) * glass;
}`,

  /**
   * A handheld's screen. Its dots don't touch: there are thin lines between
   * them, where the wires run.
   *
   * On the first Game Boy, a dot is a shutter in front of a greenish mirror,
   * and the lines are always open. So they are as light as the lightest shade,
   * and only show next to darker dots. That changed with the Color. Each of its
   * dots is made of a red, a green and a blue one, and the space around them is
   * covered in black.
   */
  lcd: `
const float LINE = 0.16; // width of a line, in dots

// How much of a display pixel is covered by a line. at: where its middle is,
// size: how big it is, both in dots. The lines are at whole numbers.
// Working out the exact share, instead of yes or no, makes all lines look
// equally wide even if a dot isn't a whole number of display pixels.
float line(float at, float size) {
  float away = abs(at - floor(at + 0.5));
  float overlap = min(away + 0.5 * size, 0.5 * LINE) - max(away - 0.5 * size, -0.5 * LINE);
  float share = max(overlap, 0.0) / size;
  // With less than about 3 display pixels for a dot there is no room for
  // lines. Spread them out evenly then.
  return mix(LINE, share, smoothstep(2.0, 3.0, 1.0 / size));
}

// The Color's filters weren't pure. Its red lets some green through, and so on
// with every pair, so that nothing on it is as colourful as the numbers say.
// Games were painted with that in mind and look garish without it. (One
// column each for red, green and blue. All rows add up to 1, or white would
// have a tint.)
const mat3 IMPURE = mat3(
  0.80, 0.09, 0.07,
  0.15, 0.74, 0.15,
  0.05, 0.17, 0.78);

vec3 shade(vec2 uv) {
  vec2 at = uv * uSize;
  vec2 size = uSize / uRect.zw;
  vec3 light = toLinear(px(ivec2(floor(at))));
  bool color = uGap == vec3(0.0);
  if (color) light = IMPURE * light * 1.15; // the black takes light away
  float between = 1.0 - (1.0 - line(at.x, size.x)) * (1.0 - line(at.y, size.y));
  light = mix(light, toLinear(uGap), between * (color ? 0.5 : 0.6));
  return toGamma(min(light, 1.0));
}`,
};

interface Program {
  program: WebGLProgram;
  size: WebGLUniformLocation | null;
  rect: WebGLUniformLocation | null;
  lines: WebGLUniformLocation | null;
  gap: WebGLUniformLocation | null;
}

/** Draws console frames through one of the shaders onto its own canvas. */
export class FilterRenderer {
  private programs = new Map<ShaderId, Program>();
  private texWidth = 0;
  private texHeight = 0;

  private constructor(private gl: WebGL2RenderingContext) {
    this.init();
  }

  /** Null when the browser has no (working) WebGL2. */
  static create(canvas: HTMLCanvasElement): FilterRenderer | null {
    const gl = canvas.getContext("webgl2", {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
    });
    return gl && new FilterRenderer(gl);
  }

  /** Also called after the browser hands back a lost GPU context, which
   *  takes every texture and program with it. */
  init(): void {
    const gl = this.gl;
    this.programs.clear();
    this.texWidth = this.texHeight = 0;
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.clearColor(0, 0, 0, 1);
  }

  /** Compiles on first use. Throws with the driver's log on failure. */
  prepare(id: ShaderId): Program {
    const known = this.programs.get(id);
    if (known) return known;
    const gl = this.gl;
    const program = gl.createProgram()!;
    for (const [type, source] of [
      [gl.VERTEX_SHADER, VERTEX],
      [gl.FRAGMENT_SHADER, PRELUDE + SHADERS[id] + MAIN],
    ] as const) {
      const shader = gl.createShader(type)!;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        throw new Error(`${id} filter: ${gl.getShaderInfoLog(shader)}`);
      }
      gl.attachShader(program, shader);
      gl.deleteShader(shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(`${id} filter: ${gl.getProgramInfoLog(program)}`);
    }
    const made: Program = {
      program,
      size: gl.getUniformLocation(program, "uSize"),
      rect: gl.getUniformLocation(program, "uRect"),
      lines: gl.getUniformLocation(program, "uLines"),
      gap: gl.getUniformLocation(program, "uGap"),
    };
    this.programs.set(id, made);
    return made;
  }

  /** Draws `height` rows of an RGBA frame, starting at `firstRow`, as
   *  large as fits the canvas. `gap`: see Machine.lcdGap. */
  draw(
    id: ShaderId,
    rgba: Uint8ClampedArray,
    width: number,
    firstRow: number,
    height: number,
    gap: number,
  ): void {
    const gl = this.gl;
    const p = this.prepare(id);
    if (width !== this.texWidth || height !== this.texHeight) {
      this.texWidth = width;
      this.texHeight = height;
      gl.texImage2D(
        gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE,
        rgba, firstRow * width * 4,
      );
    } else {
      gl.texSubImage2D(
        gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE,
        rgba, firstRow * width * 4,
      );
    }
    // The smaller copies feed the CRT's glow. A texture without them is
    // incomplete and reads as black, so the others need them once too;
    // redoing it every frame costs next to nothing at this size.
    gl.generateMipmap(gl.TEXTURE_2D);

    const { width: cw, height: ch } = gl.canvas;
    const scale = Math.min(cw / width, ch / height);
    const w = Math.round(width * scale);
    const h = Math.round(height * scale);
    const x = (cw - w) >> 1;
    const y = (ch - h) >> 1;
    gl.viewport(0, 0, cw, ch);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.viewport(x, y, w, h);
    gl.useProgram(p.program);
    gl.uniform2f(p.size, width, height);
    gl.uniform4f(p.rect, x, y, w, h);
    // Anything above 300 rows is interlaced; TVs showed those as two
    // fields of half as many lines.
    gl.uniform1f(p.lines, height > 300 ? height / 2 : height);
    gl.uniform3f(p.gap, (gap & 0xff) / 255, ((gap >> 8) & 0xff) / 255, ((gap >> 16) & 0xff) / 255);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
}
