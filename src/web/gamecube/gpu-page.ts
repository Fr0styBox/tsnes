/**
 * webgpu.html: do WebGPU and WebGL 2 work in a worker on this device, and are
 * they fast enough for as much drawing as Melee does? (gpu-scene.ts) What
 * doesn't work in a worker is tried on the page itself.
 *
 * The app uses WebGL 2, in a worker. WebGPU is the newer interface, but fewer
 * browsers have it, and many small draw commands slow it down more.
 *
 * webgpu.html: この端末では WebGPU と WebGL 2 がワーカーの中で動くか、また、
 * スマブラ DX と同じ量の描画（gpu-scene.ts）をこなせる速さがあるかを調べる
 * ページ。ワーカーで動かないものは、ページ自体で試す。
 *
 * アプリはワーカーの中で WebGL 2 を使っている。WebGPU のほうが新しいが、対応
 * するブラウザは少なく、小さな描画コマンドが多いと遅くなりやすい。
 */

import { glBench } from "./gl-bench";
import { gpuBench } from "./gpu-bench";
import type { Kind, Message } from "./gpu-worker";
import { KeepAwake } from "./keep-awake";

const find = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const now = find("now");
const report = find("report");
const start = find<HTMLButtonElement>("start");
const copy = find<HTMLButtonElement>("copy");

const line = (text: string): void => void (report.textContent += `${text}\n`);

/** A canvas that was given to a worker can't be taken back, so each try gets
 *  a new one.
 *  ワーカーに渡したキャンバスは取り戻せないので、試すたびに新しく作る。 */
function newCanvas(): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = 640; // as big as the memory that a GameCube draws into
                      // ゲームキューブが描画するメモリと同じ大きさ
  canvas.height = 528;
  find("picture").replaceChildren(canvas);
  return canvas;
}

/** Try it in a worker (gpu-worker.ts). Returns what went wrong, or null.
 *  ワーカー（gpu-worker.ts）で試す。問題があればその内容を、なければ null を
 *  返す。 */
function inWorker(kind: Kind): Promise<string | null> {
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
    worker.postMessage({ canvas, kind }, [canvas]);
  });
}

start.onclick = async () => {
  start.hidden = copy.hidden = true;
  report.hidden = false;
  report.textContent = `${navigator.userAgent}\n${new Date().toISOString()}, screen ${screen.width} x ${screen.height} x ${devicePixelRatio}\n\n`;
  const awake = new KeepAwake();
  void awake.start();
  // Browsers slow down pages that nobody sees, which spoils the result.
  // 誰も見ていないページはブラウザが遅くするので、測定結果が正しくなくなる。
  let hidden = document.hidden;
  const watch = (): void => void (hidden ||= document.hidden);
  document.addEventListener("visibilitychange", watch);
  for (const [kind, bench] of [["WebGPU", gpuBench], ["WebGL 2", glBench]] as const) {
    if (kind === "WebGPU" && !isSecureContext) {
      line("WebGPU: not tried, as this page isn't secure.");
      continue;
    }
    line(`\n${kind}, in a worker:`);
    const problem = await inWorker(kind).catch(String);
    if (!problem) continue;
    line(`failed: ${problem}\n\n${kind}, on the page:`);
    await bench(newCanvas(), { now: (text) => void (now.textContent = text), line }).catch((e: unknown) => line(`failed: ${String(e)}`));
  }
  if (hidden) line("\nThe page was in the background for a while: please repeat.");
  now.textContent = "Done.";
  document.removeEventListener("visibilitychange", watch);
  awake.stop();
  start.hidden = copy.hidden = false;
};

// Browsers have WebGPU only for secure pages. "localhost" counts as one, an
// address in the local network doesn't.
// ブラウザは、セキュアなページでしか WebGPU を使わせない。"localhost"はセキュア
// とみなされるが、ローカルネットワークのアドレスはそうではない。
if (!isSecureContext) {
  now.textContent = "This page isn't secure, so only WebGL 2 can be tested. For WebGPU too, open it as http://localhost:… (through a USB cable: adb reverse tcp:4173 tcp:4173).";
}

copy.onclick = () => {
  const select = (): void => getSelection()?.selectAllChildren(report);
  if (navigator.clipboard) navigator.clipboard.writeText(report.textContent ?? "").then(() => (copy.textContent = "Copied"), select);
  else select(); // also only for secure pages / これもセキュアなページだけ
};
