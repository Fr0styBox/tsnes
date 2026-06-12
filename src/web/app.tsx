/**
 * Application shell: toolbar, screen, status bar, ROM loading.
 * The emulator itself lives in EmuHost; this component is just chrome.
 */

import { useEffect, useRef, useState } from "preact/hooks";
import { EmuHost } from "./emu-host";
import { Input } from "./input";

export function App() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const hostRef = useRef<EmuHost | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const stateFileRef = useRef<HTMLInputElement>(null);
  const movieFileRef = useRef<HTMLInputElement>(null);
  // Bumped by EmuHost whenever display state changes.
  const [, setTick] = useState(0);
  const [error, setError] = useState("");
  const [slot, setSlot] = useState(1);
  const slotRef = useRef(1);
  slotRef.current = slot;

  useEffect(() => {
    const input = new Input();
    input.attach(window);
    const host = new EmuHost(canvasRef.current!, input);
    host.onChange = () => setTick((t) => t + 1);
    input.onHotkey = (code, down) => {
      // Hold Tab to fast-forward.
      if (code === "Tab") {
        host.setSpeed(down ? 8 : 1);
        return true;
      }
      if (!down) return false;
      switch (code) {
        case "KeyP":
          host.togglePause();
          return true;
        case "Backslash":
          host.frameAdvance();
          return true;
        // F1-F4 save slots 1-4; F5-F8 load slots 1-4.
        case "F1":
        case "F2":
        case "F3":
        case "F4":
          void host.saveStateSlot(Number(code[1]));
          return true;
        case "F5":
        case "F6":
        case "F7":
        case "F8":
          void host.loadStateSlot(Number(code[1]) - 4);
          return true;
        default:
          return false;
      }
    };
    hostRef.current = host;
  }, []);

  const loadFile = async (file: File) => {
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      await hostRef.current!.loadRom(bytes, file.name);
      setError("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const host = hostRef.current;
  const session = host?.movieSession;

  return (
    <div
      class="flex min-h-screen flex-col"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        const f = e.dataTransfer?.files[0];
        if (f) void loadFile(f);
      }}
    >
      <div class="bg-panel flex flex-wrap items-center gap-2 border-b border-black px-3 py-2">
        <span class="text-accent font-bold select-none">tsnes</span>
        <button class="btn" onClick={() => fileRef.current?.click()}>
          Open ROM…
        </button>
        <button
          class="btn"
          disabled={!host?.nes}
          onClick={() => host?.togglePause()}
        >
          {host?.state === "paused" ? "Resume (P)" : "Pause (P)"}
        </button>
        <button
          class="btn"
          disabled={!host?.nes}
          onClick={() => host?.frameAdvance()}
          title="Frame advance (\\)"
        >
          Step
        </button>
        <button class="btn" disabled={!host?.nes} onClick={() => host?.reset()}>
          Reset
        </button>

        <span class="text-ink-dim ml-2">slot</span>
        <select
          class="btn"
          value={slot}
          onChange={(e) => setSlot(Number(e.currentTarget.value))}
        >
          {[1, 2, 3, 4].map((n) => (
            <option value={n}>{n}</option>
          ))}
        </select>
        <button
          class="btn"
          disabled={!host?.nes}
          onClick={() => void host?.saveStateSlot(slotRef.current)}
        >
          Save
        </button>
        <button
          class="btn"
          disabled={!host?.nes}
          onClick={() => void host?.loadStateSlot(slotRef.current)}
        >
          Load
        </button>
        <button
          class="btn"
          disabled={!host?.nes}
          onClick={() => host?.exportState()}
          title="Download the current state as a file"
        >
          Export
        </button>
        <button
          class="btn"
          disabled={!host?.nes}
          onClick={() => stateFileRef.current?.click()}
        >
          Import
        </button>

        <input
          ref={fileRef}
          type="file"
          accept=".nes"
          class="hidden"
          onChange={(e) => {
            const f = e.currentTarget.files?.[0];
            if (f) void loadFile(f);
            e.currentTarget.value = "";
          }}
        />
        {/* ---- TAS controls ---- */}
        <span class="mx-1 h-5 w-px bg-black" />
        {session?.mode === "idle" ? (
          <>
            <button
              class="btn"
              disabled={!host?.nes}
              onClick={() => host?.startRecording()}
              title="Record a movie from power-on"
            >
              ● Rec
            </button>
            <button
              class="btn"
              disabled={!host?.nes}
              onClick={() => movieFileRef.current?.click()}
              title="Play an .fm2 movie"
            >
              ▶ Movie…
            </button>
          </>
        ) : (
          <>
            <span
              class={
                session?.mode === "recording" ? "text-accent" : "text-accent-2"
              }
            >
              {session?.mode === "recording" ? "● REC" : "▶ PLAY"} f
              {session?.frameIndex}
              {session?.mode === "recording" &&
                ` · rr ${session.movie.meta.rerecordCount}`}
            </span>
            <button class="btn" onClick={() => host?.stopMovie()}>
              Stop
            </button>
            <button class="btn" onClick={() => host?.exportMovie()}>
              Export .fm2
            </button>
          </>
        )}

        <input
          ref={movieFileRef}
          type="file"
          accept=".fm2"
          class="hidden"
          onChange={async (e) => {
            const f = e.currentTarget.files?.[0];
            if (f) hostRef.current?.importMovie(await f.text());
            e.currentTarget.value = "";
          }}
        />
        <input
          ref={stateFileRef}
          type="file"
          accept=".tsnes-state"
          class="hidden"
          onChange={async (e) => {
            const f = e.currentTarget.files?.[0];
            if (f) {
              try {
                hostRef.current?.importState(
                  new Uint8Array(await f.arrayBuffer()),
                );
                setError("");
              } catch (err) {
                setError(err instanceof Error ? err.message : String(err));
              }
            }
            e.currentTarget.value = "";
          }}
        />
      </div>

      <div class="relative flex flex-1 items-center justify-center p-4">
        <canvas ref={canvasRef} class="screen bg-black outline outline-black" />
        {!host?.nes && (
          <div class="text-ink-dim pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-3 text-center">
            <div class="text-ink text-xl">Drop a .nes ROM here</div>
            <div>
              arrows move · Z=B · X=A · Enter=Start · RShift=Select · Tab
              holds fast-forward · P pauses · \ steps a frame · F1-F4
              save · F5-F8 load
            </div>
          </div>
        )}
      </div>

      <div class="bg-panel text-ink-dim flex min-h-7 items-center gap-4 border-t border-black px-3 py-1 text-sm">
        {host?.nes ? (
          <>
            <span class="text-ink">{host.romName}</span>
            <span>mapper {host.nes.rom.mapperId}</span>
            {host.nes.rom.battery && <span title="battery save">🔋</span>}
            <span class={host.fps >= 59 ? "text-ok" : "text-warn"}>
              {host.fps} fps
            </span>
            <span>{host.state}</span>
            {host.speed !== 1 && <span class="text-accent-2">{host.speed}x</span>}
            {host.notice && <span class="text-ok">{host.notice}</span>}
          </>
        ) : (
          <span>no ROM loaded</span>
        )}
        {error && <span class="text-accent">{error}</span>}
      </div>
    </div>
  );
}
