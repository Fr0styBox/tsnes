/**
 * Can this device's graphics chip draw what Melee sends, 60 times a second?
 *
 * Nothing here emulates anything. It draws a made-up picture that is as much
 * work as one of a fight in Melee. How much that is was counted in the
 * command stream (docs/GAMECUBE-POC.md): 4,700 draw commands, which can be
 * joined into 850 where nothing changes in between, with 70,000 vertices, 90
 * different settings of the pixel stages, and 190 textures. If even this is
 * too slow, the real thing doesn't need to be written.
 *
 * == WebGPU in short ==
 *
 *   - A PIPELINE is two small programs, in the language WGSL, and settings:
 *     one runs per vertex and says where it is on the screen, one runs per
 *     pixel and says which colour it gets. Making one means compiling, which
 *     is slow; changing from one to another while drawing isn't free either.
 *   - A BIND GROUP is what the programs may look at: textures, numbers.
 *   - Commands are first written into a list by an ENCODER, in PASSES that
 *     draw to the same picture, and then handed in all at once. The graphics
 *     chip works on them later, on its own.
 *
 * So there are two costs: our processor time for writing the list, and the
 * graphics chip's time for doing it. Both have to fit into a 60th of a
 * second, but they may overlap.
 *
 * Phones draw in TILES: small squares, each in fast memory of its own, copied
 * to and from normal memory at the start and end of a pass. That makes many
 * passes expensive. A GameCube game that copies the screen to a texture in
 * the middle of a picture, as Melee does six times, forces a new pass.
 */

const BATCHES = 850;
/** Per batch: strips of triangles, each one a draw command of the game. */
const STRIPS = 5;
const STRIP = 16; // vertices
const PIPELINES = 90;
const TEXTURES = 190;
const TEXTURE = 128; // width and height
const PASSES = 6;
/** How often each pixel is drawn over. Not counted yet, but assumed. */
const LAYERS = 6;

const VERTEX_BYTES = 32;
const VERTICES = BATCHES * STRIPS * STRIP;
const INDICES_PER_STRIP = 3 * (STRIP - 2);
/** Offsets into a buffer of settings have to be multiples of this. */
const UNIFORM = 256;
const MATRICES = 1000; // 3 x 4 each: 12,000 numbers. Melee changes 33,000

/** The GameCube draws pictures of 640 by 528 at most. */
const WIDTH = 640;
const HEIGHT = 528;

const FIELD = 1000 / 59.94;

export interface Output {
  now(text: string): void;
  line(text: string): void;
}

/** The same random numbers every time. */
function random(seed: number): () => number {
  let x = seed;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) / 2 ** 32;
  };
}

/**
 * Programs like those that a GameCube game needs. Its pixel unit, TEV, has
 * up to 16 stages. Each calculates, with whole numbers,
 *
 *   d + a * (1 - c) + b * c
 *
 * from textures, light, constants and the result of the stage before. Which
 * of them goes where is a setting, so each setting becomes a program.
 *
 * `run` is different each time: browsers keep compiled programs, and the
 * first time is what we want to measure.
 */
function shader(n: number, run: number): string {
  const pick = random(n * 7919 + 1);
  const stages = 1 + (n % 4);
  const two = n % 2 === 1; // two textures
  const inputs = ["prev", "light", "tex0", two ? "tex1" : "tex0", "u.colour", "vec4i(128)"];
  const input = (): string => inputs[Math.floor(pick() * inputs.length)];
  let tev = "";
  for (let i = 0; i < stages; i++) {
    const [b, c, d] = [input(), input(), i === 0 ? "vec4i(0)" : "prev"];
    tev += `  prev = clamp((${i === 0 ? "tex0" : input()} * (vec4i(256) - ${c}) + ${b} * ${c}) / 256 + ${d} / 2, vec4i(0), vec4i(255));\n`;
  }
  return /* wgsl */ `
struct Uniforms { projection: mat4x4f, light: vec4f, ambient: vec4f, colour: vec4i, texture: vec4f }
@group(0) @binding(0) var<uniform> u: Uniforms;
@group(0) @binding(1) var<storage, read> matrices: array<mat3x4f>;
@group(1) @binding(0) var s: sampler;
@group(1) @binding(1) var t0: texture_2d<f32>;
@group(1) @binding(2) var t1: texture_2d<f32>;

struct Vertex {
  @location(0) position: vec3f, @location(1) normal: vec4f, @location(2) colour: vec4f,
  @location(3) uv: vec2f, @location(4) matrix: u32,
}
struct Pixel { @builtin(position) at: vec4f, @location(0) colour: vec4f, @location(1) uv: vec2f }

@vertex fn vertex(v: Vertex) -> Pixel {
  let m = matrices[v.matrix];
  let p = vec4f(v.position, 1) * m;
  let normal = normalize(vec4f(v.normal.xyz, 0) * m);
  let light = u.ambient + u.light.w * max(dot(normal, u.light.xyz), 0);
  return Pixel(u.projection * vec4f(p, 1), clamp(v.colour * light, vec4f(0), vec4f(1)), v.uv * u.texture.xy + u.texture.zw);
}

@fragment fn pixel(p: Pixel) -> @location(0) vec4f {
  let light = vec4i(p.colour * 255);
  let tex0 = vec4i(textureSample(t0, s, p.uv) * 255);
  ${two ? "let tex1 = vec4i(textureSample(t1, s, p.uv.yx * 1.5) * 255);" : ""}
  var prev = vec4i(${run % 256}, ${(run >> 8) % 256}, ${n}, 255);
${tev}
  ${n % 3 === 0 ? "if (tex0.a < 40) { discard; }" : ""}
  return vec4f(vec4f(prev) / 255) ${n % 3 === 1 ? "* vec4f(1, 1, 1, 0.7)" : ""};
}`;
}

/** Median and slowest 5%. */
function spread(times: number[]): string {
  if (!times.length) return "unknown";
  const sorted = Float64Array.from(times).sort();
  return `${sorted[sorted.length >> 1].toFixed(1)} ms, slowest 5% from ${sorted[Math.floor(sorted.length * 0.95)].toFixed(1)}`;
}

/** What to draw, how, and what came of it. */
interface Test {
  name: string;
  /** Pixels in each direction, compared to the console. */
  scale: number;
  /** Draw commands one by one, or joined. */
  joined: boolean;
}
const TESTS: readonly Test[] = [
  { name: "joined, 640 x 528", scale: 1, joined: true },
  { name: "joined, 1280 x 1056", scale: 2, joined: true },
  { name: "not joined, 640 x 528", scale: 1, joined: false },
];

export async function gpuBench(canvas: OffscreenCanvas | HTMLCanvasElement, out: Output): Promise<void> {
  const { gpu } = navigator;
  if (!gpu) throw new Error("there is no WebGPU here");
  const adapter = await gpu.requestAdapter({ powerPreference: "high-performance" });
  if (!adapter) throw new Error("WebGPU is there, but no graphics chip for it");
  // The time that the graphics chip needed; not every one can tell.
  const timed = adapter.features.has("timestamp-query");
  const device = await adapter.requestDevice({ requiredFeatures: timed ? ["timestamp-query"] : [] });
  const problems = new Set<string>();
  device.addEventListener("uncapturederror", (e) => problems.add(e.error.message));
  void device.lost.then((l) => problems.add(`device lost: ${l.message}`));
  const { info } = adapter;
  out.line(`graphics chip: ${[info.vendor, info.architecture, info.device, info.description].filter(Boolean).join(" ") || "no name"}`);
  out.line(`can also: ${[...adapter.features].sort().join(", ")}`);

  const context = canvas.getContext("webgpu") as GPUCanvasContext | null;
  if (!context) throw new Error("WebGPU can't draw on this canvas");
  const format = gpu.getPreferredCanvasFormat();
  context.configure({ device, format });

  // Pipelines. All have the same kinds of inputs.
  const both = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT;
  const numbers = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: both, buffer: { type: "uniform", hasDynamicOffset: true } },
      { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
    ],
  });
  const images = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: {} },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: {} },
    ],
  });
  const layout = device.createPipelineLayout({ bindGroupLayouts: [numbers, images] });
  const run = Math.floor(Math.random() * 65536);
  const describePipeline = (n: number): GPURenderPipelineDescriptor => {
    const module = device.createShaderModule({ code: shader(n, run) });
    return {
      layout,
      vertex: {
        module,
        buffers: [{
          arrayStride: VERTEX_BYTES,
          attributes: [
            { shaderLocation: 0, offset: 0, format: "float32x3" },
            { shaderLocation: 1, offset: 12, format: "snorm8x4" },
            { shaderLocation: 2, offset: 16, format: "unorm8x4" },
            { shaderLocation: 3, offset: 20, format: "float32x2" },
            { shaderLocation: 4, offset: 28, format: "uint32" },
          ],
        }],
      },
      fragment: {
        module,
        targets: [{
          format: "rgba8unorm",
          blend: n % 3 === 1 ? {
            color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha" },
            alpha: { srcFactor: "one", dstFactor: "zero" },
          } : undefined,
        }],
      },
      primitive: { topology: "triangle-list" },
      depthStencil: { format: "depth24plus", depthCompare: "less-equal", depthWriteEnabled: n % 3 !== 1 },
    };
  };
  out.now("Compiling...");
  // One alone, for how long a picture would be late when something new
  // appears; then the others together.
  let start = performance.now();
  const pipelines = [await device.createRenderPipelineAsync(describePipeline(0))];
  const one = performance.now() - start;
  start = performance.now();
  pipelines.push(...await Promise.all(Array.from({ length: PIPELINES - 1 }, (_, i) => device.createRenderPipelineAsync(describePipeline(i + 1)))));
  out.line(`compiling: the first pipeline ${one.toFixed(0)} ms, ${PIPELINES - 1} more ${(performance.now() - start).toFixed(0)} ms`);

  // Textures: a colour and a pattern, some of it transparent.
  const chance = random(1234567);
  const sampler = device.createSampler({ magFilter: "linear", minFilter: "linear", addressModeU: "repeat", addressModeV: "repeat" });
  const textures = Array.from({ length: TEXTURES }, () => {
    const texture = device.createTexture({
      size: [TEXTURE, TEXTURE], format: "rgba8unorm", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    const texels = new Uint8Array(TEXTURE * TEXTURE * 4);
    const [r, g, b, bits] = [chance() * 255, chance() * 255, chance() * 255, 3 + Math.floor(chance() * 3)];
    for (let i = 0; i < TEXTURE * TEXTURE; i++) {
      const light = ((i >> bits) ^ (i >> (7 + bits))) & 1 ? 1 : 0.6;
      texels.set([r * light, g * light, b * light, light === 1 ? 255 : 30], 4 * i);
    }
    device.queue.writeTexture({ texture }, texels, { bytesPerRow: 4 * TEXTURE }, [TEXTURE, TEXTURE]);
    return texture.createView();
  });
  const imageGroups = textures.map((view, i) => device.createBindGroup({
    layout: images,
    entries: [
      { binding: 0, resource: sampler }, { binding: 1, resource: view },
      { binding: 2, resource: textures[(i * 7 + 3) % TEXTURES] },
    ],
  }));

  // Vertices. A batch is a patch somewhere on the screen, at some depth; all
  // together cover it LAYERS times.
  const vertices = new Float32Array(VERTICES * VERTEX_BYTES / 4);
  const vertexBits = new Uint32Array(vertices.buffer);
  const side = Math.sqrt((LAYERS * 4) / BATCHES); // the screen is 2 by 2
  for (let n = 0, at = 0; n < BATCHES; n++) {
    const [x, y, z] = [chance() * 2 - 1, chance() * 2 - 1, chance() * 0.9 + 0.05];
    for (let strip = 0; strip < STRIPS; strip++) {
      for (let i = 0; i < STRIP; i++, at += VERTEX_BYTES / 4) {
        const u = (i >> 1) / (STRIP / 2 - 1);
        const v = (strip + (i & 1)) / STRIPS;
        vertices.set([x + (u - 0.5) * side, y + (v - 0.5) * side, z], at);
        vertexBits[at + 3] = 0x7f0000; // the normal: towards us
        vertexBits[at + 4] = 0xffffffff;
        vertices.set([u, v], at + 5);
        vertexBits[at + 7] = n % MATRICES;
      }
    }
  }
  const indices = new Uint32Array(BATCHES * STRIPS * INDICES_PER_STRIP);
  for (let strip = 0, at = 0; strip < BATCHES * STRIPS; strip++) {
    for (let i = 0; i < STRIP - 2; i++) for (let k = 0; k < 3; k++) indices[at++] = strip * STRIP + i + k;
  }
  const buffer = (size: number, usage: number): GPUBuffer => device.createBuffer({ size, usage: usage | GPUBufferUsage.COPY_DST });
  const vertexBuffer = buffer(vertices.byteLength, GPUBufferUsage.VERTEX);
  const indexBuffer = buffer(indices.byteLength, GPUBufferUsage.INDEX);
  device.queue.writeBuffer(indexBuffer, 0, indices);
  const matrices = new Float32Array(MATRICES * 12);
  const matrixBuffer = buffer(matrices.byteLength, GPUBufferUsage.STORAGE);
  const uniforms = new Float32Array(BATCHES * UNIFORM / 4);
  const uniformBits = new Int32Array(uniforms.buffer);
  const uniformBuffer = buffer(uniforms.byteLength, GPUBufferUsage.UNIFORM);
  const numberGroup = device.createBindGroup({
    layout: numbers,
    entries: [
      { binding: 0, resource: { buffer: uniformBuffer, size: 128 } },
      { binding: 1, resource: { buffer: matrixBuffer } },
    ],
  });

  // To the canvas: one triangle that covers everything.
  const show = device.createShaderModule({
    code: /* wgsl */ `
@group(0) @binding(0) var picture: texture_2d<f32>;
@group(0) @binding(1) var s: sampler;
struct Pixel { @builtin(position) at: vec4f, @location(0) uv: vec2f }
@vertex fn vertex(@builtin(vertex_index) i: u32) -> Pixel {
  let p = vec2f(f32(i & 1) * 4, f32(i >> 1) * 4);
  return Pixel(vec4f(p.x - 1, 1 - p.y, 0, 1), p / 2);
}
@fragment fn pixel(p: Pixel) -> @location(0) vec4f { return vec4f(textureSample(picture, s, p.uv).rgb, 1); }`,
  });
  const showPipeline = device.createRenderPipeline({
    layout: "auto", vertex: { module: show }, fragment: { module: show, targets: [{ format }] },
  });

  // The graphics chip notes the time at the start and at the end.
  const stamps = timed ? device.createQuerySet({ type: "timestamp", count: 2 }) : null;
  const stampBuffer = timed ? device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC }) : null;

  async function measure(test: Test): Promise<void> {
    const size = [WIDTH * test.scale, HEIGHT * test.scale];
    const target = (format: GPUTextureFormat, usage: number): GPUTexture => device.createTexture({ size, format, usage });
    const colour = target("rgba8unorm", GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | GPUTextureUsage.TEXTURE_BINDING);
    const depth = target("depth24plus", GPUTextureUsage.RENDER_ATTACHMENT);
    const copy = target("rgba8unorm", GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING);
    const [colourView, depthView] = [colour.createView(), depth.createView()];
    const showGroup = device.createBindGroup({
      layout: showPipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: colourView }, { binding: 1, resource: sampler }],
    });
    /** Free buffers for reading the times back. */
    const spare: GPUBuffer[] = [];
    let times: number[] = []; //  of the graphics chip
    let lists: number[] = []; //  of us, writing the list of commands
    let waits: number[] = []; //  from handing in until done
    let working = 0; //           pictures the graphics chip hasn't finished
    let done = 0;

    const draw = (frame: number, visible: boolean): Promise<void> => {
      const began = performance.now();
      // Everything moves a little, so everything is sent anew.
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
        uniforms.fill(0.3, at + 20, at + 24);
        uniformBits.fill(200, at + 24, at + 28);
        uniforms[at + 28] = uniforms[at + 29] = 1;
        uniforms[at + 30] = frame * 0.001;
      }
      device.queue.writeBuffer(vertexBuffer, 0, vertices);
      device.queue.writeBuffer(matrixBuffer, 0, matrices);
      device.queue.writeBuffer(uniformBuffer, 0, uniforms);
      const encoder = device.createCommandEncoder();
      for (let p = 0; p < PASSES; p++) {
        const load = p === 0 ? "clear" : "load";
        const pass = encoder.beginRenderPass({
          colorAttachments: [{ view: colourView, loadOp: load, storeOp: "store", clearValue: [0.1, 0.1, 0.2, 1] }],
          depthStencilAttachment: { view: depthView, depthLoadOp: load, depthStoreOp: "store", depthClearValue: 1 },
          timestampWrites: stamps && (p === 0 || p === PASSES - 1) ? {
            querySet: stamps, ...(p === 0 ? { beginningOfPassWriteIndex: 0 } : { endOfPassWriteIndex: 1 }),
          } : undefined,
        });
        pass.setVertexBuffer(0, vertexBuffer);
        pass.setIndexBuffer(indexBuffer, "uint32");
        for (let n = Math.floor((BATCHES * p) / PASSES), end = Math.floor((BATCHES * (p + 1)) / PASSES); n < end; n++) {
          pass.setPipeline(pipelines[(n * 31) % PIPELINES]);
          pass.setBindGroup(1, imageGroups[(n * 17) % TEXTURES]);
          pass.setBindGroup(0, numberGroup, [n * UNIFORM]);
          const first = n * STRIPS * INDICES_PER_STRIP;
          if (test.joined) pass.drawIndexed(STRIPS * INDICES_PER_STRIP, 1, first);
          else for (let i = 0; i < STRIPS; i++) {
            if (i) pass.setBindGroup(0, numberGroup, [n * UNIFORM]);
            pass.drawIndexed(INDICES_PER_STRIP, 1, first + i * INDICES_PER_STRIP);
          }
        }
        pass.end();
        if (p < PASSES - 1) encoder.copyTextureToTexture({ texture: colour }, { texture: copy }, size);
      }
      if (visible) {
        const pass = encoder.beginRenderPass({
          colorAttachments: [{ view: context!.getCurrentTexture().createView(), loadOp: "clear", storeOp: "store" }],
        });
        pass.setPipeline(showPipeline);
        pass.setBindGroup(0, showGroup);
        pass.draw(3);
        pass.end();
      }
      let reader: GPUBuffer | undefined;
      if (stamps) {
        reader = spare.pop() ?? device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        encoder.resolveQuerySet(stamps, 0, 2, stampBuffer!, 0);
        encoder.copyBufferToBuffer(stampBuffer!, 0, reader, 0, 16);
      }
      device.queue.submit([encoder.finish()]);
      const sent = performance.now();
      lists.push(sent - began);
      working++;
      return device.queue.onSubmittedWorkDone().then(async () => {
        working--;
        done++;
        waits.push(performance.now() - sent);
        if (!reader) return;
        await reader.mapAsync(GPUMapMode.READ);
        const [from, to] = new BigUint64Array(reader.getMappedRange());
        if (to > from) times.push(Number(to - from) / 1e6);
        reader.unmap();
        spare.push(reader);
      });
    };
    const results = (): string => `list of commands ${spread(lists)}; ` +
      (timed ? `graphics chip ${spread(times)}` : `until drawn ${spread(waits)}`);
    const reset = (): void => {
      [times, lists, waits, done] = [[], [], [], 0];
    };

    // As fast as possible, for how much is left over. Two at a time, so that
    // the graphics chip doesn't wait for us.
    out.now(`${test.name}: as fast as possible`);
    for (let i = 0; i < 20; i++) await draw(i, false); // warm up
    reset();
    let begin = performance.now();
    const line = async (): Promise<void> => {
      for (let i = 0; performance.now() - begin < 8000; i++) await draw(i, false);
    };
    await Promise.all([line(), line()]);
    out.line(`${test.name}, as fast as possible: ${((1000 * done) / (performance.now() - begin)).toFixed(0)} pictures per second; ${results()}`);

    // At the speed of the game.
    reset();
    begin = performance.now();
    let [due, late, shown] = [begin, 0, begin];
    for (let i = 0; ;) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const now = performance.now();
      if (now - begin > 20_000) break;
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
        out.now(`${test.name}: ${(20 - (now - begin) / 1000).toFixed(0)} s left`);
      }
    }
    await device.queue.onSubmittedWorkDone();
    out.line(`${test.name}, at normal speed: ${((1000 * done) / (performance.now() - begin)).toFixed(1)} pictures per second, ${late} missed; ${results()}`);

    // Is there a picture at all? Count colours.
    const row = Math.ceil((size[0] * 4) / 256) * 256;
    const pixels = device.createBuffer({ size: row * size[1], usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const encoder = device.createCommandEncoder();
    encoder.copyTextureToBuffer({ texture: colour }, { buffer: pixels, bytesPerRow: row }, size);
    device.queue.submit([encoder.finish()]);
    await pixels.mapAsync(GPUMapMode.READ);
    const colours = new Set(new Uint32Array(pixels.getMappedRange())).size;
    if (colours < 1000) out.line(`the picture is wrong: only ${colours} colours`);
    for (const x of [colour, depth, copy, pixels, ...spare]) x.destroy();
  }

  for (const test of TESTS) await measure(test);
  for (const p of problems) out.line(`problem: ${p}`);
  device.destroy();
}
