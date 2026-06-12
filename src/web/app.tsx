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
  // Bumped by EmuHost whenever display state changes.
  const [, setTick] = useState(0);
  const [error, setError] = useState("");

  useEffect(() => {
    const input = new Input();
    input.attach(window);
    const host = new EmuHost(canvasRef.current!, input);
    host.onChange = () => setTick((t) => t + 1);
    input.onHotkey = (code, down) => {
      if (!down) return false;
      switch (code) {
        case "KeyP":
          host.togglePause();
          return true;
        case "Backslash":
          host.frameAdvance();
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
      hostRef.current!.loadRom(bytes, file.name);
      setError("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const host = hostRef.current;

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
      </div>

      <div class="relative flex flex-1 items-center justify-center p-4">
        <canvas ref={canvasRef} class="screen bg-black outline outline-black" />
        {!host?.nes && (
          <div class="text-ink-dim pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-3 text-center">
            <div class="text-ink text-xl">Drop a .nes ROM here</div>
            <div>or use Open ROM… — arrows move, Z=B, X=A, Enter=Start</div>
          </div>
        )}
      </div>

      <div class="bg-panel text-ink-dim flex min-h-7 items-center gap-4 border-t border-black px-3 py-1 text-sm">
        {host?.nes ? (
          <>
            <span class="text-ink">{host.romName}</span>
            <span>mapper {host.nes.rom.mapperId}</span>
            <span class={host.fps >= 59 ? "ok" : "warn"}>{host.fps} fps</span>
            <span>{host.state}</span>
          </>
        ) : (
          <span>no ROM loaded</span>
        )}
        {error && <span class="text-accent">{error}</span>}
      </div>
    </div>
  );
}
