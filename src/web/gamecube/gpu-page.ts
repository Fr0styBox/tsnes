/**
 * webgpu.html: before the third stage of the GameCube feasibility study. Does
 * WebGPU work in a worker on this device, and is it fast enough for as much
 * drawing as Melee does? (gpu-bench.ts) If it doesn't work in a worker, the
 * same is tried on the page itself.
 */

import { gpuBench } from "./gpu-bench";
import type { Message } from "./gpu-worker";
import { KeepAwake } from "./keep-awake";

const find = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const now = find("now");
const report = find("report");
const start = find<HTMLButtonElement>("start");
const copy = find<HTMLButtonElement>("copy");

const line = (text: string): void => void (report.textContent += `${text}\n`);

/** A canvas that was given to a worker can't be taken back, so each try gets
 *  a new one. */
function newCanvas(): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = 640;
  canvas.height = 528;
  find("picture").replaceChildren(canvas);
  return canvas;
}

/** Returns what went wrong, or null. */
function inWorker(): Promise<string | null> {
  return new Promise((resolve) => {
    const worker = new Worker(new URL("./gpu-worker.ts", import.meta.url), { type: "module" });
    const finish = (problem: string | null): void => {
      worker.terminate();
      resolve(problem);
    };
    worker.onmessage = (e: MessageEvent<Message>) => {
      const m = e.data;
      if (m.type === "now") now.textContent = m.text;
      else if (m.type === "line") line(m.text);
      else finish(m.type === "failed" ? m.text : null);
    };
    worker.onerror = (e) => finish(e.message);
    const canvas = newCanvas().transferControlToOffscreen();
    worker.postMessage(canvas, [canvas]);
  });
}

start.onclick = async () => {
  start.hidden = copy.hidden = true;
  report.hidden = false;
  report.textContent = `${navigator.userAgent}\n${new Date().toISOString()}, screen ${screen.width} x ${screen.height} x ${devicePixelRatio}\n\n`;
  const awake = new KeepAwake();
  void awake.start();
  let hidden = document.hidden;
  const watch = (): void => void (hidden ||= document.hidden);
  document.addEventListener("visibilitychange", watch);
  line("In a worker:");
  const problem = await inWorker().catch(String);
  if (problem) {
    line(`failed: ${problem}\n\nOn the page:`);
    await gpuBench(newCanvas(), { now: (text) => void (now.textContent = text), line }).catch((e: unknown) => line(`failed: ${String(e)}`));
  }
  if (hidden) line("\nThe page was in the background for a while: please repeat.");
  now.textContent = "Done.";
  document.removeEventListener("visibilitychange", watch);
  awake.stop();
  start.hidden = copy.hidden = false;
};

// Browsers have WebGPU only for secure pages. "localhost" counts as one, an
// address in the local network doesn't.
if (!isSecureContext) {
  start.hidden = true;
  now.textContent = "This page isn't secure, so the browser doesn't offer WebGPU. Open it as http://localhost:… (see docs/GAMECUBE-POC.md).";
}

copy.onclick = () => {
  const select = (): void => getSelection()?.selectAllChildren(report);
  navigator.clipboard.writeText(report.textContent ?? "").then(() => (copy.textContent = "Copied"), select);
};
