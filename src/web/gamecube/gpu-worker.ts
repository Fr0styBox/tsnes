/** Runs a graphics test in a worker, where the emulator would draw. */

import { glBench } from "./gl-bench";
import { gpuBench } from "./gpu-bench";
import type { Output } from "./gpu-scene";
import { optimizerWarning } from "./optimized";

export type Kind = "WebGPU" | "WebGL 2";
const BENCHES: Readonly<Record<Kind, typeof gpuBench>> = { "WebGPU": gpuBench, "WebGL 2": glBench };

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
