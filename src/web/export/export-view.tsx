/**
 * The panel for making a video from the movie that was recorded or played last.
 *
 * 最後に記録または再生したムービーから動画を作るためのパネル。
 */

import { useState } from "preact/hooks";
import type { EmuHost } from "../emu-host";
import { SCALES, VideoExporter, videoSize } from "./exporter";

const LONGEST_EXTRA = 600;

function duration(seconds: number): string {
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

export function ExportPanel({ host }: { host: EmuHost }) {
  const { exporter, machine, movieSession, video } = host;
  const [, setChosen] = useState(0);
  const changed = (): void => setChosen((n) => n + 1);

  if (!VideoExporter.supported) {
    return <span class="text-ink-dim">This browser can't make videos. That takes WebCodecs, for pictures and for sound.</span>;
  }
  if (exporter.progress !== null) {
    const left = exporter.secondsLeft;
    return (
      <>
        <progress class="accent-accent-2 w-60" value={exporter.progress} />
        <span>
          {Math.floor(100 * exporter.progress)}%{left !== null && `, about ${duration(left)} left`}
        </span>
        <button class="btn" onClick={() => exporter.cancel()}>
          Cancel
        </button>
      </>
    );
  }
  return (
    <>
      {!host.canExportVideo && (
        <span class="text-ink-dim">
          {machine?.system === "gamecube"
            ? "Videos can't be made from GameCube movies yet."
            : "Record or play a movie first. The video is made from that."}
        </span>
      )}
      {machine && host.canExportVideo && (
        <>
          <label class="flex items-center gap-2">
            <span class="text-ink-dim">size</span>
            <select
              class="btn"
              value={exporter.scale}
              onChange={(e) => {
                exporter.scale = Number(e.currentTarget.value);
                changed();
              }}
            >
              {SCALES.map((scale) => {
                const { width, height } = videoSize(machine, video.overscan, scale);
                return (
                  <option value={scale}>
                    {width}x{height} ({scale}x)
                  </option>
                );
              })}
            </select>
          </label>
          <label class="flex items-center gap-2" title="Many movies end before the ending is seen, because nothing more has to be pressed">
            <span class="text-ink-dim">go on for</span>
            <input
              class="btn w-20"
              type="number"
              min="0"
              max={LONGEST_EXTRA}
              value={exporter.extraSeconds}
              onChange={(e) => {
                exporter.extraSeconds = Math.min(LONGEST_EXTRA, Math.max(0, Number(e.currentTarget.value) || 0));
                changed();
              }}
            />
            <span class="text-ink-dim">s after the last input</span>
          </label>
          <label class="flex items-center gap-2">
            <input type="checkbox" checked={host.inputsShown} onChange={(e) => host.showInputs(e.currentTarget.checked)} />
            <span class="text-ink-dim">show inputs</span>
          </label>
          <button class="btn" onClick={() => host.exportVideo()}>
            Make MP4
          </button>
          <span class="text-ink-dim text-sm">
            {duration(movieSession.movie.length / machine.nominalFps() + exporter.extraSeconds)} long, from power-on, with the
            picture filter that is on now. The game can go on meanwhile.
          </span>
        </>
      )}
      {exporter.result && <span class={exporter.failed ? "text-accent" : "text-ok"}>{exporter.result}</span>}
    </>
  );
}
