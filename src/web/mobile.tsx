/**
 * The phone UI: game on the left, tracker (or any plugin) on the right,
 * everything else behind one menu button. Best with a phone clipped to a
 * Bluetooth controller; without one, on-screen controls (touch.tsx).
 *
 * Only the chrome differs from the desktop: EmuHost, input and plugins
 * are the same objects, handed over by App.
 */

import type { ComponentChildren, RefObject } from "preact";
import { useEffect, useState } from "preact/hooks";
import { KeptDiscs } from "./discs";
import { FILTERS } from "./filters";
import type { EmuHost } from "./emu-host";
import { HardwareControls } from "./hardware";
import type { PluginManager } from "./plugins/manager";
import { TouchControls } from "./touch";

/** Phones get this UI; tablets and desktops keep the full one. Decided
 *  once per load. `?ui=mobile` or `?ui=desktop` forces either. */
export function isPhone(): boolean {
  const forced = new URLSearchParams(location.search).get("ui");
  if (forced) return forced === "mobile";
  return (
    matchMedia("(pointer: coarse)").matches &&
    Math.min(screen.width, screen.height) < 600
  );
}

/** Controller presses don't count as activity, so without a wake lock
 *  the phone dims and locks mid-game. Browsers drop the lock whenever
 *  the page is hidden; hence re-requesting on return and on touch. */
function useWakeLock(active: boolean): void {
  useEffect(() => {
    if (!active || !("wakeLock" in navigator)) return;
    let lock: WakeLockSentinel | null = null;
    let pending = false, over = false;
    const acquire = async () => {
      if (pending || document.hidden || (lock && !lock.released)) return;
      pending = true;
      try {
        lock = await navigator.wakeLock.request("screen");
        if (over) void lock.release();
      } catch {
        // battery saver or no user gesture yet: the next touch retries
      }
      pending = false;
    };
    void acquire();
    document.addEventListener("visibilitychange", acquire);
    window.addEventListener("pointerdown", acquire);
    return () => {
      over = true;
      document.removeEventListener("visibilitychange", acquire);
      window.removeEventListener("pointerdown", acquire);
      void lock?.release();
    };
  }, [active]);
}

/** Name of the connected controller, or "". Browsers reveal a pad only
 *  after a button press on it. */
function useController(): string {
  const read = () =>
    [...(navigator.getGamepads?.() ?? [])].find((p) => p)?.id ?? "";
  const [id, setId] = useState(read);
  useEffect(() => {
    const update = () => setId(read());
    window.addEventListener("gamepadconnected", update);
    window.addEventListener("gamepaddisconnected", update);
    return () => {
      window.removeEventListener("gamepadconnected", update);
      window.removeEventListener("gamepaddisconnected", update);
    };
  }, []);
  return id;
}

/** Must be called from a tap. Does nothing where pages can't go full
 *  screen (iPhone: Add to Home Screen is the way there). */
async function goFullscreen(): Promise<void> {
  if (!document.fullscreenEnabled || document.fullscreenElement) return;
  try {
    await document.documentElement.requestFullscreen();
  } catch {
    return; // refused: carry on with the address bar
  }
  // Not in TypeScript's DOM lib; Android only.
  const o = screen.orientation as ScreenOrientation & {
    lock?: (o: string) => Promise<void>;
  };
  await o.lock?.("landscape").catch(() => {});
}

const PANEL_KEY = "tsnes-phone-panel";
const TOUCH_KEY = "tsnes-phone-touch";
/** When to show the on-screen controls. "auto": while no controller is
 *  connected. */
const TOUCH_MODES = ["auto", "on", "off"];
/** "off" once the player leaves full screen with the menu button; until
 *  then Continue and Resume enter it. */
const FULLSCREEN_KEY = "tsnes-phone-fullscreen";

function autoFullscreen(): void {
  if (localStorage.getItem(FULLSCREEN_KEY) !== "off") void goFullscreen();
}

function toggleFullscreen(): void {
  const leaving = !!document.fullscreenElement;
  localStorage.setItem(FULLSCREEN_KEY, leaving ? "off" : "on");
  if (leaving) void document.exitFullscreen();
  else void goFullscreen();
}

/**
 * The whole phone screen. App creates the long-lived objects and passes them
 * in; the state in here only concerns what is visible.
 */
export function MobileUI(props: {
  canvasRef: RefObject<HTMLCanvasElement>;
  columnRef: RefObject<HTMLDivElement>;
  host: EmuHost | null;
  plugins: PluginManager | null;
  examples: string[];
  error: string;
  onError: (error: string) => void;
  /** What there is to say about a GameCube disc; covers everything else. */
  discSheet: ComponentChildren;
  /** Show the GameCube's memory card, in the same place. */
  onCard: () => void;
  /** Returns whether that went well. */
  onRom: (file: File) => Promise<boolean>;
  onPlugin: (name: string) => Promise<void>;
}) {
  const { host, plugins } = props;
  // Is the menu open, has Reset been tapped once, which save slot, is the
  // side panel on, and the last game played.
  const [menu, setMenu] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [slot, setSlot] = useState(1);
  const [panel, setPanel] = useState(localStorage.getItem(PANEL_KEY) !== "off");
  const [last, setLast] = useState<string | null>(null);
  const [fullscreen, setFullscreen] = useState(!!document.fullscreenElement);
  const controller = useController();
  const playing = !!host?.machine;
  const [touch, setTouch] = useState(localStorage.getItem(TOUCH_KEY) ?? "auto");
  const showTouch = touch === "on" || (touch === "auto" && !controller);
  useWakeLock(playing && host?.state === "running");

  useEffect(() => {
    const update = () => setFullscreen(!!document.fullscreenElement);
    document.addEventListener("fullscreenchange", update);
    return () => document.removeEventListener("fullscreenchange", update);
  }, []);

  useEffect(() => {
    if (!host) return;
    host.rememberSession = true;
    void host.lastSession().then(setLast);
    // iOS may leave audio suspended after an interruption until a touch.
    const wake = () => host.audio.resume();
    window.addEventListener("pointerdown", wake);
    return () => window.removeEventListener("pointerdown", wake);
  }, [host]);

  const active = plugins?.plugins.find((p) => p.enabled);
  const showPanel = playing && panel && !!active;

  // The panel opens under the finger that just tapped Continue. Ignore
  // touches for a moment, or a double tap marks an item in the tracker.
  const [panelReady, setPanelReady] = useState(false);
  useEffect(() => {
    setPanelReady(false);
    if (!showPanel) return;
    const timer = setTimeout(() => setPanelReady(true), 800);
    return () => clearTimeout(timer);
  }, [showPanel]);

  const setPanelOn = (on: boolean) => {
    localStorage.setItem(PANEL_KEY, on ? "on" : "off");
    setPanel(on);
  };
  // There is only room for one plugin at a time.
  const choosePlugin = async (name: string | null) => {
    if (!plugins) return;
    if (name) {
      for (const p of plugins.plugins) {
        if (p.bundled !== name) await plugins.setEnabled(p, false);
      }
      if (active?.bundled !== name) await props.onPlugin(name);
    }
    setPanelOn(name !== null);
  };

  // The menu pauses the game, and closing it resumes.
  const openMenu = () => {
    if (host?.state === "running") host.togglePause();
    setConfirmReset(false);
    setMenu(true);
  };
  const closeMenu = () => {
    if (host?.state === "paused") host.togglePause();
    setMenu(false);
  };

  // No `accept` here: iOS greys out extensions it doesn't know, which
  // includes every ROM type.
  const romInput = (
    <input
      type="file"
      class="hidden"
      onChange={async (e) => {
        const input = e.currentTarget;
        const f = input.files?.[0];
        if (!f) return;
        const good = await props.onRom(f);
        input.value = "";
        if (good) setMenu(false); // otherwise it says what is wrong
      }}
    />
  );

  return (
    <div class={`phone ${showPanel ? "phone-split" : ""}`}>
      <div class="phone-game">
        <canvas ref={props.canvasRef} />

        {playing && !menu && showTouch && (
          <TouchControls input={host.input} system={host.input.system} />
        )}

        {playing && !menu && (
          <button class="phone-menu-btn" aria-label="Menu" onClick={openMenu}>
            ☰
          </button>
        )}
        {playing && !menu && (host.measuring || host.notice || host.speed !== 1) && (
          <div class="phone-notice">
            {host.measuring ? "measuring speed, the game waits…" : host.notice || `${host.speed}x speed`}
          </div>
        )}

        {/* ---- start screen: continue, or open a game ---- */}
        {!playing && (
          <div class="phone-sheet phone-start">
            <div class="text-accent text-2xl font-bold">tsnes</div>
            <div class="flex flex-wrap justify-center gap-3">
              {last && (
                <button
                  class="phone-btn phone-primary"
                  onClick={() => {
                    host?.continueSession().catch((e) => props.onError(e instanceof Error ? e.message : String(e)));
                    autoFullscreen();
                  }}
                >
                  Continue {last.replace(/\.\w+$/, "")}
                </button>
              )}
              <label class={`phone-btn ${last ? "" : "phone-primary"}`}>
                Open ROM…{romInput}
              </label>
            </div>
            <div class={controller ? "text-ok" : "text-ink-dim"}>
              {controller
                ? "Controller connected"
                : "Play with the on-screen buttons, or pair a controller in the phone's Bluetooth settings and press any button on it"}
            </div>
            {host && <KeptDiscs host={host} onError={props.onError} />}
            {"standalone" in navigator && !navigator.standalone && (
              <div class="text-ink-dim">
                For full screen: Share → Add to Home Screen
              </div>
            )}
            {props.error && <div class="text-accent">{props.error}</div>}
          </div>
        )}

        {/* ---- the menu, one row per topic ---- */}
        {playing && menu && (
          <div class="phone-sheet">
            <div class="phone-row">
              <button
                class="phone-btn phone-primary"
                onClick={() => {
                  closeMenu();
                  autoFullscreen();
                }}
              >
                Resume
              </button>
              <button
                class={`phone-btn ${host.speed !== 1 ? "btn-active" : ""}`}
                onClick={() => host.setSpeed(host.speed === 1 ? 3 : 1)}
              >
                Fast 3x
              </button>
              {document.fullscreenEnabled && (
                <button
                  class={`phone-btn ${fullscreen ? "btn-active" : ""}`}
                  onClick={toggleFullscreen}
                >
                  Full screen
                </button>
              )}
            </div>

            {host.can("states") && <div class="phone-row">
              <button
                class="phone-btn"
                aria-label="Change save slot"
                onClick={() => setSlot((slot % 4) + 1)}
              >
                Slot {slot}
              </button>
              <button class="phone-btn" onClick={() => void host.saveStateSlot(slot)}>
                Save
              </button>
              <button
                class="phone-btn"
                onClick={() => void host.loadStateSlot(slot)}
              >
                Load
              </button>
              {host.notice && <span class="text-ok self-center">{host.notice}</span>}
            </div>}

            <div class="phone-row">
              <span class="phone-label">Side panel</span>
              <button
                class={`phone-btn ${showPanel ? "" : "btn-active"}`}
                onClick={() => void choosePlugin(null)}
              >
                Off
              </button>
              {props.examples.map((name) => (
                <button
                  class={`phone-btn ${showPanel && active?.bundled === name ? "btn-active" : ""}`}
                  onClick={() => void choosePlugin(name)}
                >
                  {name}
                </button>
              ))}
            </div>

            <div class="phone-row">
              <span class="phone-label">Touch buttons</span>
              {TOUCH_MODES.map((mode) => (
                <button
                  class={`phone-btn capitalize ${touch === mode ? "btn-active" : ""}`}
                  onClick={() => {
                    localStorage.setItem(TOUCH_KEY, mode);
                    setTouch(mode);
                  }}
                >
                  {mode}
                </button>
              ))}
            </div>

            {host.can("filters") && <div class="phone-row">
              <span class="phone-label">Filter</span>
              {FILTERS.map(({ id, label }) => (
                <button
                  class={`phone-btn ${host.video.filter === id ? "btn-active" : ""}`}
                  onClick={() => host.setFilter(id)}
                >
                  {label}
                </button>
              ))}
            </div>}

            {host.input.system === "n64" && (
              <div class="phone-row">
                <span class="phone-label">When too slow</span>
                <button
                  class={`phone-btn ${host.fastMode ? "" : "btn-active"}`}
                  onClick={() => host.setFastMode(false)}
                >
                  Draw everything
                </button>
                <button
                  class={`phone-btn ${host.fastMode ? "btn-active" : ""}`}
                  onClick={() => host.setFastMode(true)}
                >
                  Skip pictures
                </button>
              </div>
            )}

            <HardwareControls host={host} phone />

            <div class="phone-row">
              <label class="flex items-center gap-2">
                <span class="phone-label">Volume</span>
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
            </div>

            <div class="phone-row">
              <label class="phone-btn">Open another ROM…{romInput}</label>
              {host.memoryCard && (
                <button
                  class="phone-btn"
                  onClick={() => {
                    closeMenu();
                    props.onCard();
                  }}
                >
                  Memory card
                </button>
              )}
              <button
                class="phone-btn"
                onClick={() => {
                  if (!confirmReset) return setConfirmReset(true);
                  host.reset();
                  closeMenu();
                }}
              >
                {confirmReset ? "Really reset?" : "Reset"}
              </button>
              <span class="text-ink-dim self-center">
                {controller ? "Controller connected" : "No controller"} · {host.fps} fps
                · {host.frameMs.toFixed(1)} ms/frame · {host.soundGaps} sound gaps
                in {Math.round(host.soundSeconds)} s
              </span>
            </div>
            <div class="phone-row">
              {host.can("measuring") && <button class="phone-btn" onClick={() => void host.measureSpeed()}>
                Measure speed
              </button>}
              <span class="text-ink-dim min-w-0 flex-1 self-center">{host.speedReport || host.drawingReport}</span>
            </div>
            {props.error && <div class="text-accent">{props.error}</div>}
          </div>
        )}
        {props.discSheet}
      </div>

      {/* Always mounted: PluginManager owns the DOM inside. */}
      <div
        class="phone-panel"
        style={{ pointerEvents: panelReady ? "auto" : "none" }}
        ref={props.columnRef}
      />
    </div>
  );
}
