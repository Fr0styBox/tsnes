/**
 * gekko.html: is this device fast enough for a GameCube's processor? The
 * page only starts the worker and shows what it reports. It isn't linked
 * from the app; it is the first stage of a feasibility study.
 */

import type { Message } from "./bench-worker";
import { KeepAwake } from "./keep-awake";

const find = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const now = find("now");
const report = find("report");
const copy = find<HTMLButtonElement>("copy");
const buttons = [find<HTMLButtonElement>("quick"), find<HTMLButtonElement>("full")];

/** The limits agreed on before measuring. */
function verdict(ns: number, sustained: boolean): string {
  if (Number.isNaN(ns)) return "No result.";
  const meaning = ns <= 2 ? "fast enough to go on" : ns <= 3.5 ? "enough for 30 fps or lighter games" : "too slow so far";
  return `${ns.toFixed(2)} ns per instruction: ${meaning}.` + (sustained ? "" : " Only the full test decides.");
}

function start(full: boolean): void {
  for (const b of buttons) b.disabled = true;
  copy.hidden = true;
  report.hidden = false;
  report.textContent = `${navigator.userAgent}\n${new Date().toISOString()}, ${navigator.hardwareConcurrency} cores\n\n`;
  const awake = new KeepAwake();
  void awake.start().then((method) => {
    if (!method) report.textContent += "This browser can't keep the screen on. Please touch it now and then.\n";
  });
  let hidden = document.hidden;
  const watch = (): void => void (hidden ||= document.hidden);
  document.addEventListener("visibilitychange", watch);
  const worker = new Worker(new URL("./bench-worker.ts", import.meta.url), { type: "module" });
  const finish = (text: string): void => {
    now.textContent = text;
    report.textContent += `\n${text}\n`;
    if (hidden) report.textContent += "The page was in the background for a while: please repeat.\n";
    for (const b of buttons) b.disabled = false;
    copy.hidden = false;
    document.removeEventListener("visibilitychange", watch);
    awake.stop();
    worker.terminate();
  };
  worker.onmessage = (e: MessageEvent<Message>) => {
    const m = e.data;
    if (m.type === "now") now.textContent = m.text;
    else if (m.type === "line") report.textContent += `${m.text}\n`;
    else finish(verdict(m.ns, m.sustained));
  };
  worker.onerror = (e) => finish(`Failed: ${e.message}`);
  worker.postMessage({ full });
}

buttons.forEach((b, i) => (b.onclick = () => start(i === 1)));
copy.onclick = () => {
  // The clipboard API needs a secure page; selecting the text always works.
  const select = (): void => getSelection()?.selectAllChildren(report);
  if (navigator.clipboard) navigator.clipboard.writeText(report.textContent ?? "").then(() => (copy.textContent = "Copied"), select);
  else select();
};
