/**
 * gamecube.html: the second stage of the GameCube feasibility study. Is this
 * device fast enough for a real game's processor work? Nothing is drawn. The
 * page only starts the worker and shows what it reports; like gekko.html, it
 * isn't linked from the app.
 */

import type { Message } from "./game-worker";
import { KeepAwake } from "./keep-awake";

const find = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const now = find("now");
const report = find("report");
const copy = find<HTMLButtonElement>("copy");
const choose = find("choose");
const file = find<HTMLInputElement>("file");
const served = find<HTMLButtonElement>("served");
const stop = find<HTMLButtonElement>("stop");

/** Where the development server offers a disc image (vite.config.ts). */
const DISC = "/gamecube-disc";
const MINUTES = 12;
/** The limit agreed on before measuring, for a game with 60 pictures per
 *  second; twice that for 30. */
const LIMIT = 12;

function verdict(slow: number, minutes: number): string {
  if (Number.isNaN(slow)) return "No result.";
  const meaning = slow <= LIMIT ? "fast enough" : slow <= 2 * LIMIT ? "fast enough for games with 30 pictures per second" : "too slow";
  return `19 of 20 fields took less than ${slow.toFixed(1)} ms: ${meaning}.` + (minutes >= 10 ? "" : " Only 10 minutes or more decide.");
}

let hasServed = false;
function start(source: File | string): void {
  choose.hidden = served.hidden = copy.hidden = true;
  stop.hidden = report.hidden = false;
  report.textContent = `${navigator.userAgent}\n${new Date().toISOString()}, ${navigator.hardwareConcurrency} cores\n\n`;
  const awake = new KeepAwake();
  void awake.start().then((method) => {
    if (!method) report.textContent += "This browser can't keep the screen on. Please touch it now and then.\n";
  });
  let hidden = document.hidden;
  const watch = (): void => void (hidden ||= document.hidden);
  document.addEventListener("visibilitychange", watch);
  const worker = new Worker(new URL("./game-worker.ts", import.meta.url), { type: "module" });
  const finish = (text: string): void => {
    now.textContent = text;
    report.textContent += `\n${text}\n`;
    if (hidden) report.textContent += "The page was in the background for a while: please repeat.\n";
    choose.hidden = copy.hidden = false;
    served.hidden = !hasServed;
    stop.hidden = true;
    document.removeEventListener("visibilitychange", watch);
    awake.stop();
    worker.terminate();
  };
  worker.onmessage = (e: MessageEvent<Message>) => {
    const m = e.data;
    if (m.type === "now") now.textContent = m.text;
    else if (m.type === "line") report.textContent += `${m.text}\n`;
    else finish(verdict(m.slow, m.minutes));
  };
  worker.onerror = (e) => finish(`Failed: ${e.message}`);
  stop.onclick = () => worker.postMessage("stop");
  worker.postMessage({ source, minutes: MINUTES });
}

file.onchange = () => file.files?.[0] && start(file.files[0]);
served.onclick = () => start(new URL(DISC, location.href).href);
void fetch(DISC, { headers: { Range: "bytes=0-3" } }).then((r) => {
  served.hidden = !(hasServed = r.status === 206);
}, () => {});
copy.onclick = () => {
  // The clipboard API needs a secure page; selecting the text always works.
  const select = (): void => getSelection()?.selectAllChildren(report);
  if (navigator.clipboard) navigator.clipboard.writeText(report.textContent ?? "").then(() => (copy.textContent = "Copied"), select);
  else select();
};
