/**
 * The performance monitor on the page: a small box in the top left corner of the
 * game's picture. monitor.ts has the numbers, and explains them.
 *
 * The text changes once a second, when the page renders anyway. The graph
 * follows every frame, so it's drawn separately, on a canvas.
 *
 * ページに表示するパフォーマンスモニター。ゲームの画像の左上に重ねる小さな枠。
 * 数値とその説明は monitor.ts にある。
 *
 * 文字が変わるのは 1 秒に 1 回で、ページが再描画されるときに更新される。グラフは
 * フレームごとに変わるので、別に canvas に描く。
 */

import { useEffect, useLayoutEffect, useRef } from "preact/hooks";
import type { EmuHost } from "./emu-host";
import { GRAPH_FRAMES, type Line, type Monitor, MONITOR_MODES } from "./monitor";

/** Pixels of the canvas: 2 for each frame, of which 1 stays empty.
 *  canvas のピクセル数。1 フレームに 2 ピクセルを使い、そのうち 1 つは空ける。 */
const BAR = 2;
const WIDTH = BAR * GRAPH_FRAMES;
const HEIGHT = 48;

/** One bar per frame, the newest on the right. The line in the middle is the time
 *  that a frame may take; bars that cross it also have another color.
 *  1 フレームに 1 本の棒を描く。右端が最新。中央の線は、1 フレームにかけてよい時
 *  間を示す。線を越えた棒は、色も変える。 */
function drawGraph(g: CanvasRenderingContext2D, { times, count, budget }: Monitor, colors: Record<"ok" | "warn" | "line", string>): void {
  g.clearRect(0, 0, WIDTH, HEIGHT);
  const scale = HEIGHT / (2 * budget);
  for (let i = 0; i < GRAPH_FRAMES; i++) {
    const ms = times[(count + i) % GRAPH_FRAMES]; // from the oldest on / 古いものから順に
    if (!ms) continue;
    const height = Math.min(HEIGHT, Math.max(1, ms * scale));
    g.fillStyle = ms > budget ? colors.warn : colors.ok;
    g.fillRect(i * BAR, HEIGHT - height, BAR - 1, height);
  }
  g.fillStyle = colors.line;
  g.fillRect(0, HEIGHT / 2, WIDTH, 1);
}

function Graph({ monitor }: { monitor: Monitor }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const g = ref.current!.getContext("2d")!;
    const css = getComputedStyle(ref.current!);
    const [ok, warn, line] = ["--color-ok", "--color-warn", "--color-ink-dim"].map((name) => css.getPropertyValue(name));
    let drawn = -1;
    let id = 0;
    const tick = (): void => {
      id = requestAnimationFrame(tick);
      if (monitor.count === drawn) return; // paused / 一時停止中
      drawn = monitor.count;
      drawGraph(g, monitor, { ok, warn, line });
    };
    tick();
    return () => cancelAnimationFrame(id);
  }, [monitor]);
  return <canvas ref={ref} width={WIDTH} height={HEIGHT} />;
}

const Rows = ({ lines }: { lines: readonly Line[] }) => (
  <dl>
    {lines.map(({ label, value, bad }) => (
      <div key={label} class={bad ? "text-warn" : ""}>
        <dt>{label}</dt>
        <dd>{value}</dd>
      </div>
    ))}
  </dl>
);

/** Has to be in the same box as the game's canvas. `top`: so much at the top of
 *  that box is taken by something else.
 *  ゲームの canvas と同じ要素の中に置くこと。`top` は、その要素の上端のうち、ほか
 *  のものが使っている高さ。 */
export function MonitorView({ host, top = 0 }: { host: EmuHost; top?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const { monitor, video } = host;

  // The picture moves when the window changes, and with whatever the page shows
  // beside it. The page renders for the latter, and with it this.
  // 画像の位置は、ウィンドウの大きさや、ページが画像の横に何を表示しているかで変
  // わる。後者の場合はページが再描画されるので、ここも一緒に更新される。
  const place = (): void => {
    const box = ref.current;
    if (!box) return;
    const from = box.offsetParent!.getBoundingClientRect();
    const picture = video.pictureBox();
    box.style.left = `${picture.left - from.left}px`;
    box.style.top = `${Math.max(top, picture.top - from.top)}px`;
  };
  useLayoutEffect(place);
  useEffect(() => {
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, []);

  if (!host.machine || monitor.mode === "off") return null;
  return (
    <div ref={ref} class="monitor">
      {monitor.mode === "small" || !monitor.head.length ? (
        monitor.summary || "..."
      ) : (
        <>
          <Rows lines={monitor.head} />
          <Graph monitor={monitor} />
          <Rows lines={monitor.lines} />
        </>
      )}
    </div>
  );
}

/** The buttons for the settings. / 設定画面に置くボタン。 */
export const MonitorChoice = ({ host, button }: { host: EmuHost; button: string }) => (
  <>
    {MONITOR_MODES.map((mode) => (
      <button
        class={`${button} capitalize ${host.monitor.mode === mode ? "btn-active" : ""}`}
        onClick={() => host.setMonitor(mode)}
      >
        {mode}
      </button>
    ))}
  </>
);
