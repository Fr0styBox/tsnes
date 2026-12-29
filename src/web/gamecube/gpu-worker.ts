/** Runs a graphics test in a worker, as the emulator draws in one as well. The
 *  page (gpu-page.ts) says which, and gets lines of text back. The scene is in
 *  gpu-scene.ts.
 *  グラフィックスのテストをワーカーで実行する。エミュレーターも描画をワーカーで
 *  しているため。どのテストかはページ（gpu-page.ts）が指定し、結果を文字列の行
 *  で受け取る。描く場面は gpu-scene.ts にある。 */

import { glBench } from "./gl-bench";
import { gpuBench } from "./gpu-bench";
import type { Output } from "./gpu-scene";
import { optimizerWarning } from "./optimized";

export type Kind = "WebGPU" | "WebGL 2";
const BENCHES: Readonly<Record<Kind, typeof gpuBench>> = { "WebGPU": gpuBench, "WebGL 2": glBench };

/** "now": what it's doing. "line": for the report.
 *  "now"はいま何をしているか、"line"はレポートに載せる 1 行。 */
export type Message = { type: "now" | "line" | "failed"; text: string } | { type: "done" };

const send = (m: Message): void => postMessage(m);

onmessage = (e: MessageEvent<{ canvas: OffscreenCanvas; kind: Kind }>) => {
  const out: Output = { now: (text) => send({ type: "now", text }), line: (text) => send({ type: "line", text }) };
  const warning = optimizerWarning();
  if (warning) out.line(warning);
  BENCHES[e.data.kind](e.data.canvas, out).then(
    () => send({ type: "done" }),
    (error: unknown) => send({ type: "failed", text: error instanceof Error ? error.message : String(error) }),
  );
};
