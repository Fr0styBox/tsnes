/**
 * Draws the scene of gpu-scene.ts with WebGPU.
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
 * Compared to WebGL (gl-bench.ts), nearly everything is said once, before
 * drawing, and checked then. So a draw needs only three or four short commands.
 * The emulator still uses WebGL 2, because phones without WebGPU have it.
 *
 * As there, programs and textures come first, and what is done for each picture
 * is in draw().
 *
 * gpu-scene.ts の場面を WebGPU で描く。
 *
 * == WebGPU の概要 ==
 *
 * - パイプライン（pipeline）は、WGSL という言語で書いた 2 つの小さなプログラム
 *   と、設定からなる。片方は頂点ごとに実行され、画面上の位置を決める。もう片方
 *   はピクセルごとに実行され、色を決める。作るにはコンパイルが必要なので時間が
 *   かかり、描画中に別のものに切り替えるのにもコストがかかる。
 * - バインドグループ（bind group）は、プログラムから見えるもの。テクスチャや
 *   数値が入る。
 * - コマンドは、まずエンコーダ（encoder）でリストに書き込む。リストはパス
 *   （pass）に分かれ、1 つのパスは同じ画像に描く。できあがったら全部まとめて
 *   渡し、グラフィックスチップがあとで独自に処理する。
 *
 * WebGL（gl-bench.ts）と違い、ほとんどのことを描画の前に 1 回だけ指定し、検査も
 * そのときに済む。そのため、1 回の描画に必要なのは短いコマンド 3〜4 個だけに
 * なる。それでもエミュレーターが WebGL 2 を使うのは、WebGPU のない
 * スマートフォンにも WebGL 2 はあるため。
 *
 * gl-bench.ts と同じく、先にプログラムとテクスチャを用意し、画像ごとの処理は
 * draw()にある。
 */

import {
  BATCHES, hasHoles, hasTwo, HEIGHT, INDICES_PER_STRIP, isMixed, makeIndices, makeVertices, MATRICES, measure, Motion,
  type Output, type Painter, partner, PASSES, passStart, pipelineOf, PIPELINES, stages, STRIPS, type Test, TESTS,
  TEXTURE, textureOf, textures, UNIFORM, UNIFORM_USED, VERTEX_BYTES, WIDTH,
} from "./gpu-scene";

/** Program text. `run` is different each time: browsers keep compiled
 *  programs, and the first time is what we want to measure. The text has both
 *  programs: "vertex" runs for each vertex, and "pixel" for each pixel, with a
 *  mixture of what the three corners have returned. "group" and "binding" say in
 *  which bind group something is, and where.
 *  プログラムのテキスト。`run` は毎回違う値にする。ブラウザはコンパイル済みの
 *  プログラムを保存しておくが、ここで測りたいのは初回の時間だから。テキストには
 *  両方のプログラムが入っている。"vertex"は頂点ごとに、"pixel"はピクセルごとに
 *  実行され、後者は 3 つの頂点が返した値を混ぜたものを受け取る。"group"と
 *  "binding"は、どのバインドグループのどこにあるかを表す。 */
const shader = (n: number, run: number): string => /* wgsl */ `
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
  ${hasTwo(n) ? "let tex1 = vec4i(textureSample(t1, s, p.uv.yx * 1.5) * 255);" : ""}
  var prev = vec4i(${run % 256}, ${(run >> 8) % 256}, ${n}, 255);
${stages(n, "vec4i")}
  ${hasHoles(n) ? "if (tex0.a < 40) { discard; }" : ""}
  return vec4f(prev) / 255${isMixed(n) ? " * vec4f(1, 1, 1, 0.7)" : ""};
}`;

/**
 * A browser may have WebGPU and still not offer a graphics chip for it: null
 * instead of an adapter. It never says why. Reasons are a chip or driver on
 * its list of bad ones, and settings: acceleration off, or a phone in its
 * most secure mode. Asking in another way sometimes helps, and says a little.
 *
 * WebGPU があるブラウザでも、使えるグラフィックスチップがないことがある。その
 * ときはアダプタの代わりに null が返り、理由は示されない。考えられる理由は、
 * チップやドライバがブラウザのブロックリストに載っていることと、設定の問題。
 * 設定では、アクセラレーションが無効になっている場合や、スマートフォンが最も
 * 安全なモードになっている場合がある。別の方法で要求すると成功することもあり、
 * 手がかりにもなる。
 */
async function findAdapter(gpu: GPU, out: Output): Promise<GPUAdapter> {
  const ways: [string, GPURequestAdapterOptions][] = [
    ["fast", { powerPreference: "high-performance" }],
    ["any", {}],
    // A smaller WebGPU for older chips. The scene needs more than it has.
    // 古いチップ向けの、機能を減らした WebGPU。この場面には足りない。
    ["compatibility", { featureLevel: "compatibility" }],
    // Drawn by the processor: far too slow.
    // プロセッサで描画する方法。遅すぎて使えない。
    ["software", { forceFallbackAdapter: true }],
  ];
  const found: string[] = [];
  for (const [name, options] of ways) {
    const adapter = await gpu.requestAdapter(options).catch(() => null);
    if (adapter && (name === "fast" || name === "any")) return adapter;
    if (adapter) found.push(name);
  }
  out.line(`asked for a graphics chip in ${ways.length} ways; offered: ${found.join(", ") || "none"}`);
  throw new Error("WebGPU is there, but no graphics chip for it");
}

/** Everything from finding a graphics chip to the last test.
 *  グラフィックスチップを探すところから、最後のテストまでのすべて。 */
export async function gpuBench(canvas: OffscreenCanvas | HTMLCanvasElement, out: Output): Promise<void> {
  const { gpu } = navigator;
  if (!gpu) throw new Error("there is no WebGPU here");
  const adapter = await findAdapter(gpu, out);
  // The time that the graphics chip needed; not every one can tell.
  // グラフィックスチップが使った時間。わからないチップもある。
  const timed = adapter.features.has("timestamp-query");
  const device = await adapter.requestDevice({ requiredFeatures: timed ? ["timestamp-query"] : [] });
  // Errors aren't thrown where they happen, but reported later.
  // エラーは起きた場所で例外になるのではなく、あとで報告される。
  const problems = new Set<string>();
  device.addEventListener("uncapturederror", (e) => problems.add(e.error.message));
  void device.lost.then((l) => l.reason === "destroyed" || problems.add(`device lost: ${l.message}`));
  const { info } = adapter;
  out.line(`graphics chip: ${[info.vendor, info.architecture, info.device, info.description].filter(Boolean).join(" ") || "no name"}`);
  out.line(`can also: ${[...adapter.features].sort().join(", ")}`);

  const context = canvas.getContext("webgpu") as GPUCanvasContext | null;
  if (!context) throw new Error("WebGPU can't draw on this canvas");
  const format = gpu.getPreferredCanvasFormat();
  context.configure({ device, format });

  // Pipelines. All have the same kinds of inputs: group 0 has numbers, and group 1
  // textures. With a "dynamic offset", all batches can share one group, and only
  // say where in the buffer their own numbers begin.
  // パイプライン。入力の種類はどれも同じで、グループ 0 が数値、グループ 1 が
  // テクスチャ。「動的オフセット」（dynamic offset）を使えば、すべてのバッチが
  // 1 つのグループを共有し、自分の数値がバッファのどこから始まるかだけを指定す
  // ればよい。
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
  /** Text and settings to a pipeline. What are single calls in WebGL is all here:
   *  what is where in a vertex, blending, depth.
   *  テキストと設定からパイプラインを作る。頂点のどこに何があるか、ブレンド、
   *  深度など、WebGL では別々の関数で指定するものが、すべてここにまとまって
   *  いる。 */
  const compile = (n: number): Promise<GPURenderPipeline> => {
    const module = device.createShaderModule({ code: shader(n, run) });
    return device.createRenderPipelineAsync({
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
          blend: isMixed(n) ? {
            color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha" },
            alpha: { srcFactor: "one", dstFactor: "zero" },
          } : undefined,
        }],
      },
      primitive: { topology: "triangle-list" },
      depthStencil: { format: "depth24plus", depthCompare: "less-equal", depthWriteEnabled: !isMixed(n) },
    });
  };
  out.now("Compiling...");
  // One alone, for how long a picture would be late when something new
  // appears; then the others together.
  // まず 1 つだけをコンパイルし、新しいものが出てきたときに画像がどれだけ遅れる
  // かを測る。残りはまとめてコンパイルする。
  let start = performance.now();
  const pipelines = [await compile(0)];
  const one = performance.now() - start;
  start = performance.now();
  pipelines.push(...await Promise.all(Array.from({ length: PIPELINES - 1 }, (_, i) => compile(i + 1))));
  out.line(`compiling: the first pipeline ${one.toFixed(0)} ms, ${PIPELINES - 1} more ${(performance.now() - start).toFixed(0)} ms`);

  const sampler = device.createSampler({ magFilter: "linear", minFilter: "linear", addressModeU: "repeat", addressModeV: "repeat" });
  const views = Array.from(textures(), (texels) => {
    const texture = device.createTexture({
      size: [TEXTURE, TEXTURE], format: "rgba8unorm", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    device.queue.writeTexture({ texture }, texels, { bytesPerRow: 4 * TEXTURE }, [TEXTURE, TEXTURE]);
    return texture.createView();
  });
  const imageGroups = views.map((view, n) => device.createBindGroup({
    layout: images,
    entries: [{ binding: 0, resource: sampler }, { binding: 1, resource: view }, { binding: 2, resource: views[partner(n)] }],
  }));

  // `usage` has to say in advance what something will be used for. One buffer of
  // each is enough: writeBuffer() makes a copy, and the order is kept.
  // `usage` には、何に使うかを前もって指定する。どのバッファも 1 つで足りる。
  // writeBuffer()がデータをコピーし、順番も保たれるため。
  const buffer = (size: number, usage: number): GPUBuffer => device.createBuffer({ size, usage: usage | GPUBufferUsage.COPY_DST });
  const [vertices, indices, motion] = [makeVertices(), makeIndices(), new Motion()];
  const vertexBuffer = buffer(vertices.byteLength, GPUBufferUsage.VERTEX);
  const indexBuffer = buffer(indices.byteLength, GPUBufferUsage.INDEX);
  device.queue.writeBuffer(indexBuffer, 0, indices);
  const matrixBuffer = buffer(MATRICES * 48, GPUBufferUsage.STORAGE);
  const uniformBuffer = buffer(BATCHES * UNIFORM, GPUBufferUsage.UNIFORM);
  const numberGroup = device.createBindGroup({
    layout: numbers,
    entries: [
      { binding: 0, resource: { buffer: uniformBuffer, size: UNIFORM_USED } },
      { binding: 1, resource: { buffer: matrixBuffer } },
    ],
  });

  // To the canvas: one triangle that covers everything.
  // キャンバスに表示する。全体を覆う 1 つの三角形を描く。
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
  // グラフィックスチップが、開始と終了の時刻を記録する。
  const stamps = timed ? device.createQuerySet({ type: "timestamp", count: 2 }) : null;
  const stampBuffer = timed ? device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC }) : null;

  /** For one test. It draws to a texture and not to the canvas, as an emulator
   *  has to: games copy from the screen.
   *  1 つのテスト用。ゲームは画面をコピーするので、エミュレーターと同じく、
   *  キャンバスではなくテクスチャに描く。 */
  const painter = (test: Test): Painter => {
    const size = [WIDTH * test.scale, HEIGHT * test.scale];
    const target = (format: GPUTextureFormat, usage: number): GPUTexture => device.createTexture({ size, format, usage });
    const colour = target("rgba8unorm", GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | GPUTextureUsage.TEXTURE_BINDING);
    const depth = target("depth24plus", GPUTextureUsage.RENDER_ATTACHMENT);
    const copy = target("rgba8unorm", GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING);
    const [colourView, depthView] = [colour.createView(), depth.createView()];
    const showGroup = device.createBindGroup({
      layout: showPipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: colourView }, { binding: 1, resource: sampler }],
    });
    /** Free buffers for reading the times back.
     *  時刻を読み戻すための、空いているバッファ。 */
    const spare: GPUBuffer[] = [];

    return {
      draw(frame, visible) {
        motion.to(frame);
        device.queue.writeBuffer(vertexBuffer, 0, vertices);
        device.queue.writeBuffer(matrixBuffer, 0, motion.matrices);
        device.queue.writeBuffer(uniformBuffer, 0, motion.uniforms);
        const encoder = device.createCommandEncoder();
        for (let p = 0; p < PASSES; p++) {
          // The first pass begins with an empty picture. The others need what was
          // there, and all keep what they have drawn.
          // 最初のパスは空の画像から始める。ほかのパスは前の内容を必要とし、
          // どのパスも描いたものを残す。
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
          for (let n = passStart(p), end = passStart(p + 1); n < end; n++) {
            pass.setPipeline(pipelines[pipelineOf(n)]);
            pass.setBindGroup(1, imageGroups[textureOf(n)]);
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
            colorAttachments: [{ view: context.getCurrentTexture().createView(), loadOp: "clear", storeOp: "store" }],
          });
          pass.setPipeline(showPipeline);
          pass.setBindGroup(0, showGroup);
          pass.draw(3);
          pass.end();
        }
        // The times are in the chip's memory. To read them, they are copied to a
        // buffer that can be "mapped": then it's ordinary memory for a while.
        // 時刻はチップのメモリにある。読むには、「マップ」できるバッファに
        // コピーする。マップしている間は、普通のメモリとして読める。
        let reader: GPUBuffer | undefined;
        if (stamps) {
          reader = spare.pop() ?? device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
          encoder.resolveQuerySet(stamps, 0, 2, stampBuffer!, 0);
          encoder.copyBufferToBuffer(stampBuffer!, 0, reader, 0, 16);
        }
        device.queue.submit([encoder.finish()]);
        return device.queue.onSubmittedWorkDone().then(async () => {
          if (!reader) return null;
          await reader.mapAsync(GPUMapMode.READ);
          const [from, to] = new BigUint64Array(reader.getMappedRange());
          reader.unmap();
          spare.push(reader);
          return to > from ? Number(to - from) / 1e6 : null; // from nanoseconds / ナノ秒から変換する
        });
      },
      async colours() {
        const row = Math.ceil((size[0] * 4) / 256) * 256; // rows have to start at multiples of 256
                                                          // 行の先頭は 256 の倍数でなければならない
        const pixels = device.createBuffer({ size: row * size[1], usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        const encoder = device.createCommandEncoder();
        encoder.copyTextureToBuffer({ texture: colour }, { buffer: pixels, bytesPerRow: row }, size);
        device.queue.submit([encoder.finish()]);
        await pixels.mapAsync(GPUMapMode.READ);
        const n = new Set(new Uint32Array(pixels.getMappedRange())).size;
        pixels.destroy();
        return n;
      },
      close() {
        for (const x of [colour, depth, copy, ...spare]) x.destroy();
      },
    };
  };

  for (const test of TESTS) await measure(test, painter(test), out);
  for (const p of problems) out.line(`problem: ${p}`);
  device.destroy();
}
