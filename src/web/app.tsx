/**
 * Application shell: toolbar, screen, status bar, ROM loading.
 * The emulator itself lives in EmuHost; this component is just chrome.
 */

import { useEffect, useRef, useState } from "preact/hooks";
import { EmuHost } from "./emu-host";
import { type Player, PLAYERS, PORTS } from "../cores/machine";
import { CardSheet } from "./cards";
import { DiscSheet, KeptDiscs, type Picked } from "./discs";
import { FILTERS } from "./filters";
import { recognize } from "./gamecube/discs";
import { HardwareControls } from "./hardware";
import { BUTTON_ORDER, Input } from "./input";
import { isPhone, MobileUI } from "./mobile";
import { PluginManager } from "./plugins/manager";

/** Example plugins served from public/plugins/ — one-click loadable. */
const EXAMPLE_PLUGINS = ["memory-watch", "smb-tracker", "alttp-tracker", "input-bot"];

const PHONE = isPhone();
/** No ROM is bigger. Discs are, but those are opened in another way. */
const LARGEST_ROM = 0x1000_0000;

/**
 * The page. It renders again whenever something visible changed, but the
 * emulator doesn't depend on that: EmuHost has its own loop and draws
 * straight to the canvas.
 */
export function App() {
  // Refs keep things that must survive re-rendering without causing one: DOM
  // elements, the emulator, the plugin manager.
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const hostRef = useRef<EmuHost | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const stateFileRef = useRef<HTMLInputElement>(null);
  const movieFileRef = useRef<HTMLInputElement>(null);
  // Bumped by EmuHost whenever display state changes.
  const [, setTick] = useState(0);
  // State, on the other hand, is what the page shows: changing it renders.
  const [error, setError] = useState("");
  const [slot, setSlot] = useState(1);
  const [showCheats, setShowCheats] = useState(false);
  const [cheatInput, setCheatInput] = useState("");
  const [cheatLabel, setCheatLabel] = useState("");
  const [showSettings, setShowSettings] = useState(false);
  const [capturing, setCapturing] = useState<string | null>(null);
  /** Whose keys the settings show. */
  const [keysOf, setKeysOf] = useState<Player>(0);
  const [showPlugins, setShowPlugins] = useState(false);
  const [picked, setPicked] = useState<Picked | null>(null);
  const [showCard, setShowCard] = useState(false);
  const pluginsRef = useRef<PluginManager | null>(null);
  const pluginColRef = useRef<HTMLDivElement>(null);
  const pluginFileRef = useRef<HTMLInputElement>(null);
  const slotRef = useRef(1);
  slotRef.current = slot;

  // Runs once, after the first render, when the canvas exists: create the
  // input handler, the emulator and the plugins and connect them.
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

    // Plugins: the manager owns its column's DOM; the host just calls
    // its hooks.
    const plugins = new PluginManager(host.pluginBridge(), PHONE);
    plugins.onChange = () => setTick((t) => t + 1);
    host.onPluginFrame = () => plugins.dispatchFrame();
    host.onPluginRomLoad = () => plugins.dispatchRomLoad();
    host.pluginsActive = () => plugins.anyActive;
    pluginsRef.current = plugins;
    void plugins.restore().then(() => {
      if (plugins.plugins.length > 0) setShowPlugins(true);
    });
  }, []);

  // Hand the (Preact-rendered) column container to the manager once.
  useEffect(() => {
    if ((PHONE || showPlugins) && pluginColRef.current) {
      pluginsRef.current?.attachColumn(pluginColRef.current);
    }
  }, [showPlugins]);

  // Loading can fail (a broken plugin, an unsupported ROM). The three
  // functions below show the reason in the status bar.
  const loadPluginSource = async (source: string, name: string) => {
    try {
      await pluginsRef.current!.loadFromSource(source, name);
      setError("");
    } catch (e) {
      setError(`plugin: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const loadExample = async (name: string) => {
    try {
      await pluginsRef.current!.loadBundled(name);
      setError("");
    } catch (e) {
      setError(`plugin: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  /** Returns whether that went well. */
  const loadFile = async (file: File): Promise<boolean> => {
    try {
      const disc = await recognize(file);
      if (disc) {
        setPicked({ file, info: disc }); // the rest is up to DiscSheet
        setError("");
        return true;
      }
      if (file.size > LARGEST_ROM) throw new Error("this is no ROM, and no GameCube disc");
      const bytes = new Uint8Array(await file.arrayBuffer());
      await hostRef.current!.loadRom(bytes, file.name);
      setError("");
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return false;
    }
  };

  // Null during the very first render, hence all the `host?.` below.
  const host = hostRef.current;
  const session = host?.movieSession;
  const sheetDone = (problem = ""): void => {
    setPicked(null);
    setShowCard(false);
    setError(problem);
    // The game waits meanwhile. If no other was started, it goes on.
    if (host?.state === "paused") host.togglePause();
  };
  const openCard = (): void => {
    if (host?.state === "running") host.togglePause();
    setShowCard(true);
  };
  const discSheet = host && (
    <>
      <DiscSheet host={host} picked={picked} onDone={sheetDone} />
      {showCard && <CardSheet host={host} onDone={sheetDone} />}
    </>
  );

  // Same emulator, different surroundings.
  if (PHONE) {
    return (
      <MobileUI
        canvasRef={canvasRef}
        columnRef={pluginColRef}
        host={host}
        plugins={pluginsRef.current}
        examples={EXAMPLE_PLUGINS}
        error={error}
        onError={setError}
        discSheet={discSheet}
        onCard={openCard}
        onRom={loadFile}
        onPlugin={loadExample}
      />
    );
  }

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
      {/* ---- toolbar: ROM, run control, save slots, panels, movies ---- */}
      <div class="bg-panel flex flex-wrap items-center gap-2 border-b border-black px-3 py-2">
        <span class="text-accent font-bold select-none">tsnes</span>
        <button class="btn" onClick={() => fileRef.current?.click()}>
          Open ROM…
        </button>
        <button
          class="btn"
          disabled={!host?.machine}
          onClick={() => host?.togglePause()}
        >
          {host?.state === "paused" ? "Resume (P)" : "Pause (P)"}
        </button>
        <button
          class="btn"
          disabled={!host?.machine}
          onClick={() => host?.frameAdvance()}
          title="Frame advance (\\)"
        >
          Step
        </button>
        <button class="btn" disabled={!host?.machine} onClick={() => host?.reset()}>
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
          disabled={!host?.can("states")}
          onClick={() => void host?.saveStateSlot(slotRef.current)}
        >
          Save
        </button>
        <button
          class="btn"
          disabled={!host?.can("states")}
          onClick={() => void host?.loadStateSlot(slotRef.current)}
        >
          Load
        </button>
        <button
          class="btn"
          disabled={!host?.can("states")}
          onClick={() => void host?.exportState()}
          title="Download the current state as a file"
        >
          Export
        </button>
        <button
          class="btn"
          disabled={!host?.can("states")}
          onClick={() => stateFileRef.current?.click()}
        >
          Import
        </button>

        {host?.memoryCard && (
          <button class="btn" onClick={openCard}>
            Memory card
          </button>
        )}

        <input
          ref={fileRef}
          type="file"
          accept=".nes,.sfc,.smc,.z64,.n64,.v64,.iso,.gcm,.ciso"
          class="hidden"
          onChange={(e) => {
            const f = e.currentTarget.files?.[0];
            if (f) void loadFile(f);
            e.currentTarget.value = "";
          }}
        />
        <button
          class={`btn ${showCheats ? "btn-active" : ""}`}
          disabled={!host?.can("cheats")}
          onClick={() => setShowCheats((s) => !s)}
        >
          Cheats
        </button>
        <button
          class={`btn ${showSettings ? "btn-active" : ""}`}
          onClick={() => setShowSettings((s) => !s)}
        >
          Settings
        </button>
        <button
          class={`btn ${showPlugins ? "btn-active" : ""}`}
          onClick={() => setShowPlugins((s) => !s)}
        >
          Plugins
          {pluginsRef.current && pluginsRef.current.activeCount > 0
            ? ` (${pluginsRef.current.activeCount})`
            : ""}
        </button>

        {/* ---- TAS controls ---- */}
        <span class="mx-1 h-5 w-px bg-black" />
        {session?.mode === "idle" ? (
          <>
            <button
              class="btn"
              disabled={!host?.can("movies")}
              onClick={() => host?.startRecording()}
              title="Record a movie from power-on"
            >
              ● Rec
            </button>
            <button
              class="btn"
              disabled={!host?.can("movies")}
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
              Export movie
            </button>
          </>
        )}

        {/* Hidden file pickers: browsers only open one from a real
            <input>, so the buttons above click these. */}
        <input
          ref={movieFileRef}
          type="file"
          accept=".fm2,.tsm"
          class="hidden"
          onChange={async (e) => {
            const f = e.currentTarget.files?.[0];
            // Reset before any await (currentTarget is null afterwards), so
            // picking the same file again still counts as a change.
            e.currentTarget.value = "";
            if (f) hostRef.current?.importMovie(await f.text());
          }}
        />
        <input
          ref={stateFileRef}
          type="file"
          accept=".tsnes-state"
          class="hidden"
          onChange={async (e) => {
            const f = e.currentTarget.files?.[0];
            e.currentTarget.value = "";
            if (f) {
              try {
                await hostRef.current?.importState(
                  new Uint8Array(await f.arrayBuffer()),
                );
                setError("");
              } catch (err) {
                setError(err instanceof Error ? err.message : String(err));
              }
            }
          }}
        />
      </div>

      {/* ---- settings: sound, picture, keys, speed test ---- */}
      {showSettings && host && (
        <div class="bg-panel-2 flex flex-col gap-3 border-b border-black px-3 py-2">
          <div class="flex flex-wrap items-center gap-4">
            <label class="flex items-center gap-2">
              <span class="text-ink-dim">volume</span>
              <input
                type="range"
                min="0"
                max="1"
                step="0.05"
                value={host.audio.volume}
                onInput={(e) => {
                  host.audio.setVolume(Number(e.currentTarget.value));
                  host.persistSettings();
                }}
              />
            </label>
            <label class="flex items-center gap-2">
              <input
                type="checkbox"
                checked={host.audio.muted}
                onChange={(e) => {
                  host.audio.setMuted(e.currentTarget.checked);
                  host.persistSettings();
                }}
              />
              <span class="text-ink-dim">mute</span>
            </label>
            <label class="flex items-center gap-2">
              <input
                type="checkbox"
                checked={host.video.overscan}
                onChange={(e) => {
                  host.video.setOverscan(e.currentTarget.checked);
                  host.persistSettings();
                }}
              />
              <span class="text-ink-dim">crop overscan</span>
            </label>
            <div class="flex flex-wrap items-center gap-2">
              <span class="text-ink-dim">filter</span>
              {FILTERS.map(({ id, label, hint }) => (
                <button
                  class={`btn text-sm ${host.video.filter === id ? "btn-active" : ""}`}
                  title={hint}
                  disabled={!!host.machine && !host.can("filters")}
                  onClick={() => host.setFilter(id)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <span class="text-ink-dim">keys ({host.input.system}) for</span>
            <select
              class="btn text-sm"
              value={keysOf}
              onChange={(e) => {
                setKeysOf(Number(e.currentTarget.value) as Player);
                setCapturing(null);
                host.input.captureNext = null;
              }}
            >
              {PLAYERS.slice(0, PORTS[host.input.system]).map((p) => (
                <option value={p}>player {p + 1}</option>
              ))}
            </select>
            {/* Click a button, then press the key it should have. */}
            {BUTTON_ORDER[host.input.system].map(({ name, button }) => {
              const id = `${keysOf}:${button}`;
              return (
                <button
                  class={`btn text-sm ${capturing === id ? "btn-active" : ""}`}
                  onClick={() => {
                    setCapturing(id);
                    host.input.captureNext = (code) => {
                      host.input.rebind(keysOf, button, code);
                      host.persistSettings();
                      setCapturing(null);
                    };
                  }}
                >
                  {name}:{" "}
                  {capturing === id ? "press a key…" : host.input.keyFor(keysOf, button)}
                </button>
              );
            })}
            <span class="text-ink-dim text-sm">
              · gamepads: standard layout, auto-detected, the first one is player 1
            </span>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            {host.input.system === "n64" && (
              <label
                class="flex items-center gap-2"
                title="When the N64 can't keep up, and in fast-forward, leave out pictures. Movies are always exact."
              >
                <input
                  type="checkbox"
                  checked={host.fastMode}
                  onChange={(e) => host.setFastMode(e.currentTarget.checked)}
                />
                fast mode
              </label>
            )}
            <button
              class="btn text-sm"
              disabled={!host.can("measuring")}
              title="Time the next 300 frames of this game, from this point on"
              onClick={() => void host.measureSpeed()}
            >
              Measure speed
            </button>
            <span class="text-ink-dim text-sm">{host.speedReport || host.drawingReport}</span>
          </div>
          <HardwareControls host={host} phone={false} />
        </div>
      )}

      {/* ---- cheats: add a code, switch codes on and off ---- */}
      {showCheats && host?.machine && host.can("cheats") && (
        <div class="bg-panel-2 flex flex-col gap-2 border-b border-black px-3 py-2">
          <div class="flex flex-wrap items-center gap-2">
            <input
              class="btn w-44"
              placeholder={host.machine.system === "n64" ? "8011A5D9 00FF" : "GOSSIP or 04A7:09"}
              value={cheatInput}
              onInput={(e) => setCheatInput(e.currentTarget.value)}
            />
            <input
              class="btn w-44"
              placeholder="label (optional)"
              value={cheatLabel}
              onInput={(e) => setCheatLabel(e.currentTarget.value)}
            />
            <button
              class="btn"
              onClick={() => {
                try {
                  host.machine!.cheats.add(
                    host.machine!.parseCheatInput(cheatInput, cheatLabel),
                  );
                  setCheatInput("");
                  setCheatLabel("");
                  setError("");
                  setTick((t) => t + 1);
                } catch (e) {
                  setError(e instanceof Error ? e.message : String(e));
                }
              }}
            >
              Add
            </button>
            <span class="text-ink-dim text-sm">
              {host.machine.system === "n64"
                ? "GameShark: one code, or several that belong together, one after the other"
                : "Game Genie (6/8 letters) or hex addr:value / addr?compare:value"}
            </span>
          </div>
          {host.machine.cheats.cheats.map((c, i) => (
            <label class="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={c.enabled}
                onChange={(e) => {
                  host.machine!.cheats.toggle(i, e.currentTarget.checked);
                  setTick((t) => t + 1);
                }}
              />
              <span class="text-ink">{c.label}</span>
              <span class="text-ink-dim">
                {host.machine!.system === "n64" ? (
                  c.source // says more than one address and value could
                ) : (
                  <>
                    ${c.address.toString(16).toUpperCase().padStart(4, "0")} ←{" "}
                    {c.value.toString(16).toUpperCase().padStart(2, "0")}
                    {c.compare !== null &&
                      ` (if ${c.compare.toString(16).toUpperCase().padStart(2, "0")})`}
                    {c.isRamFreeze && " · RAM freeze"}
                  </>
                )}
              </span>
              <button
                class="btn px-1.5 py-0"
                onClick={() => {
                  host.machine!.cheats.remove(i);
                  setTick((t) => t + 1);
                }}
              >
                ✕
              </button>
            </label>
          ))}
        </div>
      )}

      {/* ---- the screen, with the plugin column beside it ---- */}
      <div class="flex min-h-0 flex-1">
        <div class="relative flex flex-1 items-center justify-center p-4">
          <canvas
            ref={canvasRef}
            class="screen bg-black outline outline-black"
          />
          {!host?.machine && (
            <div class="text-ink-dim pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-3 text-center">
              <div class="text-ink text-xl">Drop a .nes / .sfc / .z64 ROM or a GameCube disc (.iso / .ciso) here</div>
              <div>
                arrows move · Z=B · X=A · Enter=Start · RShift=Select · Tab
                holds fast-forward · P pauses · \ steps a frame · F1-F4
                save · F5-F8 load · on the N64: arrows are the stick,
                LShift walks, C=Z, IJKL = C buttons · on the GameCube the
                same, with C=X, S=Y, D=Z, Q and W = L and R
              </div>
              {host && !host.starting && <KeptDiscs host={host} onError={setError} />}
            </div>
          )}
          {discSheet}
        </div>

        {/* Plugins column — lives beside the screen; card DOM is owned
            by the PluginManager, not Preact. */}
        {showPlugins && (
          // Absolute inside a sized box: tall panels scroll instead of
          // stretching the page and pushing the game off-screen.
          <div class="relative w-96 shrink-0 border-l border-black">
            <div class="bg-bg absolute inset-0 flex flex-col overflow-y-auto">
              <div class="bg-panel flex flex-wrap items-center gap-2 border-b border-black px-2 py-2">
                <button class="btn" onClick={() => pluginFileRef.current?.click()}>
                  Load .js…
                </button>
                <span class="text-ink-dim text-sm">examples:</span>
                {EXAMPLE_PLUGINS.map((name) => (
                  <button class="btn text-sm" onClick={() => void loadExample(name)}>
                    {name}
                  </button>
                ))}
              </div>
              <div ref={pluginColRef} class="shrink-0 grow" />
              <div class="text-ink-dim border-t border-black px-2 py-1 text-xs">
                Plugins run with full page access — load only code you trust.
                API docs: docs/PLUGINS.md
              </div>
            </div>
          </div>
        )}
      </div>

      <input
        ref={pluginFileRef}
        type="file"
        accept=".js,.mjs"
        class="hidden"
        onChange={async (e) => {
          const f = e.currentTarget.files?.[0];
          e.currentTarget.value = "";
          if (f) await loadPluginSource(await f.text(), f.name.replace(/\.m?js$/i, ""));
        }}
      />

      {/* ---- status bar: game, speed, notices, errors ---- */}
      <div class="bg-panel text-ink-dim flex min-h-7 items-center gap-4 border-t border-black px-3 py-1 text-sm">
        {host?.machine ? (
          <>
            <span class="text-ink">{host.romName}</span>
            <span>{host.machine.statusText()}</span>
            {host.savesKept && host.machine.batteryRam() && <span title="battery save">🔋</span>}
            <span class={host.fps >= host.machine.nominalFps() - 1.5 ? "text-ok" : "text-warn"}>
              {host.fps} fps
            </span>
            <span>{host.measuring ? "measuring" : host.state}</span>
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
