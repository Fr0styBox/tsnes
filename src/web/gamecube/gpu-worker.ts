/** Runs the graphics test in a worker, where the emulator would draw. */

import { gpuBench } from "./gpu-bench";

export type Message = { type: "now" | "line" | "failed"; text: string } | { type: "done" };

const send = (m: Message): void => postMessage(m);

onmessage = (e: MessageEvent<OffscreenCanvas>) => {
  gpuBench(e.data, { now: (text) => send({ type: "now", text }), line: (text) => send({ type: "line", text }) }).then(
    () => send({ type: "done" }),
    (error: unknown) => send({ type: "failed", text: error instanceof Error ? error.message : String(error) }),
  );
};
