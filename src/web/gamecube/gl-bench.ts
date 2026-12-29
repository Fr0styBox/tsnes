/**
 * Draws the scene of gpu-scene.ts with WebGL 2.
 *
 * WebGL is from a time when a graphics chip was one big set of switches: "use
 * this program", "use this texture", "draw". Each is a call that the browser
 * checks and passes on right away, instead of writing a list. What is missing
 * compared to WebGPU, and what is done instead:
 *
 *   - Programs can't read big arrays of numbers. But they can read textures,
 *     so the matrices are the "colours" of one, three texels each.
 *   - Nothing says when the graphics chip is done. A FENCE is a mark in the
 *     queue of commands; we look every few milliseconds if it has gone by.
 *   - Writing to a buffer that the chip still reads makes everybody wait.
 *     So there are three of each, used in turn.
 *
 * The emulator draws with WebGL 2 as well (renderer.ts). To learn about it, this
 * file is the better one to begin with.
 *
 * == The order of things ==
 *
 *   1. Programs: text is compiled, once.
 *   2. Textures and buffers: made and filled, once. A "vertex array" keeps what
 *      is where in a vertex.
 *   3. For each picture: send new numbers, then for each batch say what to use,
 *      and draw.
 *
 * gpu-scene.ts の場面を WebGL 2 で描く。
 *
 * WebGL は、グラフィックスチップが大きなスイッチの集まりだった時代のもの。
 * 「このプログラムを使う」、「このテクスチャを使う」、「描く」といった操作の 1
 * つずつが関数呼び出しになっている。ブラウザはそれをリストにまとめず、呼ばれる
 * たびに検査してすぐに渡す。WebGPU にあって WebGL にないものと、その代わりの
 * 方法は次のとおり。
 *
 * - プログラムは大きな数値の配列を読めない。ただしテクスチャは読めるので、行列
 *   をテクスチャの「色」として渡す。1 つの行列が 3 テクセルになる。
 * - グラフィックスチップの処理が終わっても、知らせは来ない。フェンス（fence）は
 *   コマンドのキューに付ける目印で、そこを通り過ぎたかどうかを数ミリ秒ごとに
 *   調べる。
 * - チップがまだ読んでいるバッファに書き込むと、全体が待たされる。そのため、
 *   どのバッファも 3 つずつ用意し、順番に使う。
 *
 * エミュレーターの描画にも WebGL 2 を使っている（renderer.ts）。WebGL 2 を学ぶ
 * なら、このファイルから読むほうがよい。
 *
 * == 処理の順番 ==
 *
 * 1. プログラム: テキストを 1 回だけコンパイルする。
 * 2. テクスチャとバッファ: 1 回だけ作り、中身を入れる。頂点のどこに何があるか
 *    は、「頂点配列」（vertex array）が覚えておく。
 * 3. 画像ごと: 新しい数値を送り、バッチごとに使うものを指定して描く。
 */

import {
  BATCHES, hasHoles, hasTwo, HEIGHT, INDICES_PER_STRIP, isMixed, makeIndices, makeVertices, MATRICES, measure, Motion,
  type Output, type Painter, partner, PASSES, passStart, pipelineOf, PIPELINES, stages, STRIPS, type Test, TESTS,
  TEXTURE, textureOf, textures, UNIFORM, UNIFORM_USED, VERTEX_BYTES, WIDTH,
} from "./gpu-scene";

/** Begins both programs. The block has to be laid out like Motion.uniforms.
 *  両方のプログラムの先頭に置く部分。ブロックの並びは、Motion.uniforms と同じ
 *  でなければならない。 */
const HEAD = `#version 300 es
precision highp float; precision highp int; precision highp sampler2D;
layout(std140) uniform Uniforms { mat4 projection; vec4 light, ambient; ivec4 colour; vec4 place; } u;`;

/** Runs once per vertex: fetches its matrix, moves it, and gives it some light.
 *  "out" is what the pixels get, mixed from the three corners.
 *  頂点ごとに 1 回実行される。頂点の行列を読んで位置を動かし、光を当てる。"out"
 *  はピクセルに渡る値で、三角形の 3 つの頂点の値を混ぜたものになる。 */
const VERTEX = `${HEAD}
uniform sampler2D matrices;
layout(location = 0) in vec3 position; layout(location = 1) in vec4 normal; layout(location = 2) in vec4 colour;
layout(location = 3) in vec2 uv; layout(location = 4) in uint matrix;
out vec4 vColour; out vec2 vUv;
void main() {
  int i = int(matrix);
  mat3x4 m = mat3x4(texelFetch(matrices, ivec2(0, i), 0), texelFetch(matrices, ivec2(1, i), 0), texelFetch(matrices, ivec2(2, i), 0));
  vec3 n = normalize(vec4(normal.xyz, 0) * m);
  vec4 light = u.ambient + u.light.w * max(dot(n, u.light.xyz), 0.0);
  gl_Position = u.projection * vec4(vec4(position, 1) * m, 1);
  vColour = clamp(colour * light, 0.0, 1.0);
  vUv = uv * u.place.xy + u.place.zw;
}`;

/** Runs once per pixel. `run` is in the text for a reason, see gpu-bench.ts.
 *  ピクセルごとに 1 回実行される。テキストに `run` を入れる理由は、gpu-bench.ts
 *  を参照。 */
const pixel = (n: number, run: number): string => `${HEAD}
uniform sampler2D t0, t1;
in vec4 vColour; in vec2 vUv;
out vec4 result;
void main() {
  ivec4 light = ivec4(vColour * 255.0);
  ivec4 tex0 = ivec4(texture(t0, vUv) * 255.0);
  ${hasTwo(n) ? "ivec4 tex1 = ivec4(texture(t1, vUv.yx * 1.5) * 255.0);" : ""}
  ivec4 prev = ivec4(${run % 256}, ${(run >> 8) % 256}, ${n}, 255);
${stages(n, "ivec4")}
  ${hasHoles(n) ? "if (tex0.a < 40) discard;" : ""}
  result = vec4(prev) / 255.0${isMixed(n) ? " * vec4(1, 1, 1, 0.7)" : ""};
}`;

/** In turn, so that we never write to what is being read. One more than
 *  there are pictures at the same time.
 *  読み込み中のものに書き込まないように、順番に使う。同時に処理する画像の数より
 *  1 つ多い。 */
const TURNS = 3;

/** Everything from finding out what graphics chip it is to the last test.
 *  グラフィックスチップの種類を調べるところから、最後のテストまでのすべて。 */
export async function glBench(canvas: OffscreenCanvas | HTMLCanvasElement, out: Output): Promise<void> {
  const gl = canvas.getContext("webgl2", {
    alpha: false, antialias: false, depth: false, powerPreference: "high-performance",
  }) as WebGL2RenderingContext | null;
  if (!gl) throw new Error("there is no WebGL 2 here");
  // Extensions are what not every browser or chip has. This one tells its name.
  // 拡張機能は、ブラウザやチップによってはないもの。これを使うとチップの名前が
  // わかる。
  const names = gl.getExtension("WEBGL_debug_renderer_info");
  out.line(`graphics chip: ${gl.getParameter(names ? names.UNMASKED_RENDERER_WEBGL : gl.RENDERER) as string}`);
  /** How long the chip worked on something; not every browser tells.
   *  チップがある処理にかけた時間。対応していないブラウザもある。 */
  const timer = gl.getExtension("EXT_disjoint_timer_query_webgl2") as { TIME_ELAPSED_EXT: number; GPU_DISJOINT_EXT: number } | null;
  /** Lets us ask if compiling is done, instead of waiting for it.
   *  コンパイルが終わったかどうかを、終わりを待たずに確かめるためのもの。 */
  const parallel = gl.getExtension("KHR_parallel_shader_compile");

  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

  const run = Math.floor(Math.random() * 65536);
  /** Hands a program to the compiler, and doesn't wait for it.
   *  プログラムをコンパイラに渡す。終わりは待たない。 */
  const compile = (n: number): WebGLProgram => {
    const program = gl.createProgram();
    // The first line makes the text a new one, see gpu-bench.ts.
    // 先頭に入れた数で、テキストが毎回新しいものになる。gpu-bench.ts を参照。
    for (const [type, text] of [[gl.VERTEX_SHADER, `${VERTEX}\n// ${run} ${n}`], [gl.FRAGMENT_SHADER, pixel(n, run)]] as const) {
      const part = gl.createShader(type)!;
      gl.shaderSource(part, text);
      gl.compileShader(part);
      gl.attachShader(program, part);
    }
    gl.linkProgram(program);
    return program;
  };
  /** Waits for it. / コンパイルが終わるのを待つ。 */
  const finished = async (program: WebGLProgram): Promise<void> => {
    if (parallel) while (!gl.getProgramParameter(program, parallel.COMPLETION_STATUS_KHR)) await sleep(1);
    if (gl.getProgramParameter(program, gl.LINK_STATUS)) return;
    const logs = (gl.getAttachedShaders(program) ?? []).map((s) => gl.getShaderInfoLog(s));
    throw new Error(`a program can't be compiled: ${[gl.getProgramInfoLog(program), ...logs].filter(Boolean).join("; ")}`);
  };
  out.now("Compiling...");
  let start = performance.now();
  const programs = [compile(0)];
  await finished(programs[0]);
  const one = performance.now() - start;
  start = performance.now();
  for (let n = 1; n < PIPELINES; n++) programs.push(compile(n));
  for (const p of programs) await finished(p);
  out.line(`compiling: the first program ${one.toFixed(0)} ms, ${PIPELINES - 1} more ${(performance.now() - start).toFixed(0)} ms`);
  // Programs find blocks and textures in numbered places. These say which one is
  // where: the block in place 0, the two textures in 0 and 1, matrices in 2.
  // プログラムは、ブロックとテクスチャを番号の付いた場所から探す。どれがどこに
  // あるかをここで指定する。ブロックは 0 番、2 つのテクスチャは 0 番と 1 番、
  // 行列は 2 番。
  for (const p of programs) {
    gl.useProgram(p);
    gl.uniformBlockBinding(p, gl.getUniformBlockIndex(p, "Uniforms"), 0);
    gl.uniform1i(gl.getUniformLocation(p, "t0"), 0);
    gl.uniform1i(gl.getUniformLocation(p, "t1"), 1);
    gl.uniform1i(gl.getUniformLocation(p, "matrices"), 2);
  }

  /** An empty texture. `filter`: how to read between texels, smoothed or not.
   *  空のテクスチャ。`filter` は、テクセルの間を読むときに滑らかにするか
   *  どうか。 */
  const texture = (filter: number, format: number, width: number, height: number): WebGLTexture => {
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texStorage2D(gl.TEXTURE_2D, 1, format, width, height);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    return t;
  };
  gl.activeTexture(gl.TEXTURE0);
  const images = Array.from(textures(), (texels) => {
    const t = texture(gl.LINEAR, gl.RGBA8, TEXTURE, TEXTURE);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, TEXTURE, TEXTURE, gl.RGBA, gl.UNSIGNED_BYTE, texels);
    return t;
  });

  const [vertices, indices, motion] = [makeVertices(), makeIndices(), new Motion()];
  const indexBuffer = gl.createBuffer();
  const turns = Array.from({ length: TURNS }, () => {
    const array = gl.createVertexArray();
    gl.bindVertexArray(array);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer);
    const vertexBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vertexBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, vertices.byteLength, gl.DYNAMIC_DRAW);
    // What is where in a vertex: location, how many numbers, their type, if whole
    // numbers become 0 to 1 (or -1 to 1), bytes per vertex, and where it begins.
    // 頂点のどこに何があるか。順に、location、数の個数、型、整数を 0〜1（または
    // -1〜1）に変換するかどうか、1 頂点のバイト数、開始位置。
    for (let i = 0; i < 5; i++) gl.enableVertexAttribArray(i);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, VERTEX_BYTES, 0);
    gl.vertexAttribPointer(1, 4, gl.BYTE, true, VERTEX_BYTES, 12);
    gl.vertexAttribPointer(2, 4, gl.UNSIGNED_BYTE, true, VERTEX_BYTES, 16);
    gl.vertexAttribPointer(3, 2, gl.FLOAT, false, VERTEX_BYTES, 20);
    gl.vertexAttribIPointer(4, 1, gl.UNSIGNED_INT, VERTEX_BYTES, 28);
    const uniformBuffer = gl.createBuffer();
    gl.bindBuffer(gl.UNIFORM_BUFFER, uniformBuffer);
    gl.bufferData(gl.UNIFORM_BUFFER, BATCHES * UNIFORM, gl.DYNAMIC_DRAW);
    return { array, vertexBuffer, uniformBuffer, matrices: texture(gl.NEAREST, gl.RGBA32F, 3, MATRICES) };
  });
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
  let turn = 0;

  /** For one test. It draws to a texture and not to the canvas, as the emulator
   *  has to: a "framebuffer" with a texture for colours, and memory for depths.
   *  1 つのテスト用。エミュレーターがそうする必要があるように、キャンバスでは
   *  なくテクスチャに描く。色を入れるテクスチャと深度用のメモリを持つ
   *  「フレームバッファ」を使う。 */
  const painter = (test: Test): Painter => {
    const [width, height] = [WIDTH * test.scale, HEIGHT * test.scale];
    gl.activeTexture(gl.TEXTURE0);
    const colour = texture(gl.LINEAR, gl.RGBA8, width, height);
    const copy = texture(gl.LINEAR, gl.RGBA8, width, height);
    const depth = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, depth);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, width, height);
    const target = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, target);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, colour, 0);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depth);

    return {
      async draw(frame, visible) {
        motion.to(frame);
        const now = turns[turn = (turn + 1) % TURNS];
        // The clock runs for all that is sent until endQuery().
        // endQuery()までに送ったもの全部の時間が測られる。
        const query = timer && gl.createQuery();
        if (query) gl.beginQuery(timer.TIME_ELAPSED_EXT, query);
        gl.bindVertexArray(now.array);
        gl.bindBuffer(gl.ARRAY_BUFFER, now.vertexBuffer);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, vertices);
        gl.bindBuffer(gl.UNIFORM_BUFFER, now.uniformBuffer);
        gl.bufferSubData(gl.UNIFORM_BUFFER, 0, motion.uniforms);
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, now.matrices);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 3, MATRICES, gl.RGBA, gl.FLOAT, motion.matrices);

        gl.bindFramebuffer(gl.FRAMEBUFFER, target);
        gl.viewport(0, 0, width, height);
        gl.enable(gl.DEPTH_TEST);
        gl.depthFunc(gl.LEQUAL);
        gl.depthMask(true);
        gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ZERO);
        gl.clearColor(0.1, 0.1, 0.2, 1);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        for (let p = 0; p < PASSES; p++) {
          for (let n = passStart(p), end = passStart(p + 1); n < end; n++) {
            const program = pipelineOf(n);
            gl.useProgram(programs[program]);
            if (isMixed(program)) gl.enable(gl.BLEND);
            else gl.disable(gl.BLEND);
            gl.depthMask(!isMixed(program));
            const image = textureOf(n);
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, images[image]);
            gl.activeTexture(gl.TEXTURE1);
            gl.bindTexture(gl.TEXTURE_2D, images[partner(image)]);
            gl.bindBufferRange(gl.UNIFORM_BUFFER, 0, now.uniformBuffer, n * UNIFORM, UNIFORM_USED);
            // Where its indices begin, in bytes: 4 for each.
            // インデックスの開始位置（バイト）。1 つが 4 バイト。
            const first = 4 * n * STRIPS * INDICES_PER_STRIP;
            if (test.joined) gl.drawElements(gl.TRIANGLES, STRIPS * INDICES_PER_STRIP, gl.UNSIGNED_INT, first);
            else for (let i = 0; i < STRIPS; i++) {
              // As a game that sets something before each of its draws.
              // 描画のたびに、その前に何かを設定するゲームと同じようにする。
              if (i) gl.bindBufferRange(gl.UNIFORM_BUFFER, 0, now.uniformBuffer, n * UNIFORM, UNIFORM_USED);
              gl.drawElements(gl.TRIANGLES, INDICES_PER_STRIP, gl.UNSIGNED_INT, first + 4 * i * INDICES_PER_STRIP);
            }
          }
          if (p < PASSES - 1) { // the end of a pass: copy what is there so far
                                // パスの終わり。ここまでに描いたものをコピーする
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, copy);
            gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 0, 0, width, height);
          }
        }
        if (visible) { // copied, and made to fit / 大きさを合わせてコピーする
          gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
          gl.blitFramebuffer(0, 0, width, height, 0, 0, canvas.width, canvas.height, gl.COLOR_BUFFER_BIT, gl.LINEAR);
        }
        if (query) gl.endQuery(timer.TIME_ELAPSED_EXT);
        const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)!;
        gl.flush();
        // Results only change between tasks, so wait for a new one each time.
        // 結果が変わるのはタスクとタスクの間だけなので、毎回新しいタスクになる
        // のを待つ。
        do await sleep(1);
        while (gl.getSyncParameter(fence, gl.SYNC_STATUS) !== gl.SIGNALED);
        gl.deleteSync(fence);
        if (!query) return null;
        while (!gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE)) await sleep(1);
        const ns = gl.getQueryParameter(query, gl.QUERY_RESULT) as number;
        gl.deleteQuery(query);
        // "Disjoint": something happened in between, such as a new clock speed.
        // "disjoint"は、途中でクロック周波数が変わるなどして、測定が途切れた
        // ことを表す。
        return gl.getParameter(timer!.GPU_DISJOINT_EXT) || !ns ? null : ns / 1e6;
      },
      async colours() { // each pixel as one number of 32 bits / 各ピクセルを 32 ビットの 1 つの数として読む
        const pixels = new Uint32Array(width * height);
        gl.bindFramebuffer(gl.FRAMEBUFFER, target);
        gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(pixels.buffer));
        return new Set(pixels).size;
      },
      close() {
        gl.deleteFramebuffer(target);
        gl.deleteRenderbuffer(depth);
        gl.deleteTexture(colour);
        gl.deleteTexture(copy);
      },
    };
  };

  for (const test of TESTS) await measure(test, painter(test), out);
  const error = gl.getError();
  if (error) out.line(`problem: WebGL error ${error}`);
}
