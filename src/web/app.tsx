/**
 * The page around the emulator: toolbar, screen, status bar, ROM loading. The
 * emulator itself is in EmuHost.
 *
 * エミュレーターを囲むページ部分: ツールバー、画面、ステータスバー、ROM の
 * 読み込み。エミュレーター本体は EmuHost にある。
 */

import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { EmuHost } from "./emu-host";
import { ROM_FILES } from "../cores/factory";
import { type Player, PLAYERS, PORTS, type SystemId } from "../cores/machine";
import { CardSheet } from "./cards";
import { DiscSheet, KeptDiscs, type Picked } from "./discs";
import { ExportPanel } from "./export/export-view";
import { filtersFor } from "./filters";
import { openProgram, recognize } from "./gamecube/discs";
import { HardwareControls } from "./hardware";
import { BUTTON_ORDER, Input } from "./input";
import { InputViewer } from "./input-viewer";
import { isPhone, MobileUI } from "./mobile";
import { MonitorChoice, MonitorView } from "./monitor-view";
import { PluginManager } from "./plugins/manager";

/** What cheat codes look like on each console.
 *  ゲーム機ごとの、チートコードの書き方。 */
const CHEATS: Record<SystemId, { example: string; hint: string }> = {
  nes: {
    example: "GOSSIP or 04A7:09",
    hint: "Game Genie (6/8 letters) or hex addr:value / addr?compare:value",
  },
  snes: {
    example: "DD62-6D07 or 7E0DBE:09",
    hint: "Game Genie (4-4 digits), Pro Action Replay (8 digits) or hex addr:value / addr?compare:value",
  },
  n64: {
    example: "8011A5D9 00FF",
    hint: "GameShark: one code, or several that belong together, one after the other",
  },
  gamecube: {
    example: "0445BF28 000003E7\n(one line or more)",
    hint: "All lines of a Gecko code, or of an Action Replay code (XXXX-XXXX-XXXXX). If that is already decrypted, write AR in front of it.",
  },
  gameboy: {
    example: "010963DA or DA63:09",
    hint: "Game Genie (3-3-3 digits), GameShark (8 digits) or hex addr:value / addr?compare:value",
  },
  gba: {
    example: "82025BC4 FFFF",
    hint: "CodeBreaker, GameShark or Action Replay: one code, or several that belong together, one after the other. Or hex addr:value",
  },
};

const PHONE = isPhone();
/** No ROM is bigger. Discs are, but those are opened in another way.
 *  これより大きい ROM はない。ディスクはもっと大きいが、別の方法で開く。 */
const LARGEST_ROM = 0x1000_0000;

/** A long cheat in short: its first code, and how many lines there are.
 *  長いチートを短く表す。最初のコードと、行数。 */
function firstLine(source: string): string {
  const lines = source.split("\n").filter((line) => line.trim() && !/^\s*[$*#]/.test(line)); // no names, no notes
                                                                                           // 名前と説明の行を除く
  return lines.length > 1 ? `${lines[0]} ... (${lines.length} lines)` : (lines[0] ?? "");
}

/**
 * The page. It renders again whenever something visible changed, but the
 * emulator doesn't depend on that: EmuHost has its own loop and draws
 * straight to the canvas.
 *
 * ページ全体。表示内容が変わるたびに再描画されるが、エミュレーターはそれに依存
 * しない。EmuHost が独自のループを持ち、canvas に直接描画する。
 */
export function App() {
  // Refs keep things that must survive re-rendering without causing one: DOM
  // elements, the emulator, the plugin manager.
  // ref には、再描画をまたいで残り、しかも変わっても再描画を起こさないものを
  // 入れる。DOM 要素、エミュレーター、プラグインマネージャーなど。
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const hostRef = useRef<EmuHost | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const stateFileRef = useRef<HTMLInputElement>(null);
  const movieFileRef = useRef<HTMLInputElement>(null);
  // Bumped by EmuHost whenever display state changes.
  // 表示に関わる状態が変わるたびに、EmuHost がこの値を増やす。
  const [, setTick] = useState(0);
  // State, on the other hand, is what the page shows: changing it renders.
  // 一方、state はページに表示される内容で、変えると再描画される。
  const [error, setError] = useState("");
  const [slot, setSlot] = useState(1);
  const [showCheats, setShowCheats] = useState(false);
  const [cheatInput, setCheatInput] = useState("");
  const [cheatLabel, setCheatLabel] = useState("");
  const [showSettings, setShowSettings] = useState(false);
  const [capturing, setCapturing] = useState<string | null>(null);
  /** Whose keys the settings show. / 設定画面にどのプレイヤーのキーを表示するか。 */
  const [keysOf, setKeysOf] = useState<Player>(0);
  const [showPlugins, setShowPlugins] = useState(false);
  const [showExport, setShowExport] = useState(false);
  const [picked, setPicked] = useState<Picked | null>(null);
  const [showCard, setShowCard] = useState(false);
  const pluginsRef = useRef<PluginManager | null>(null);
  const viewerRef = useRef<InputViewer | null>(null);
  const pluginColRef = useRef<HTMLDivElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const pluginFileRef = useRef<HTMLInputElement>(null);
  const slotRef = useRef(1);
  slotRef.current = slot;

  // Runs once, after the first render, when the canvas exists: create the
  // input handler, the emulator and the plugins and connect them.
  // 最初の描画が終わり、canvas ができた後に 1 回だけ実行される。入力処理、
  // エミュレーター、プラグインを作って互いにつなぐ。
  useEffect(() => {
    const input = new Input();
    input.attach(window);
    const host = new EmuHost(canvasRef.current!, input);
    host.onChange = () => setTick((t) => t + 1);
    input.onHotkey = (code, down) => {
      // Hold Tab to fast-forward.
      // Tab を押している間は早送り。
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
        // F1〜F4 でスロット 1〜4 に保存、F5〜F8 でスロット 1〜4 から読み込む。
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

    // Plugins: the manager owns the DOM of its column, and the host only calls
    // its hooks.
    // プラグイン: 専用の列の DOM はマネージャーが管理する。ホストはフックを呼ぶ
    // だけ。
    const plugins = new PluginManager(host.pluginBridge(), PHONE);
    plugins.onChange = () => setTick((t) => t + 1);
    host.onPluginFrame = () => plugins.dispatchFrame();
    host.onPluginRomLoad = () => plugins.dispatchRomLoad();
    host.onPluginStateLoad = () => plugins.dispatchStateLoad();
    const viewer = new InputViewer(overlayRef.current!, () => host.shownInputs);
    viewerRef.current = viewer;
    host.onPluginDraw = () => {
      plugins.dispatchDraw();
      viewer.draw();
    };
    host.pluginsActive = () => plugins.anyActive;
    plugins.attachOverlay(overlayRef.current!);
    pluginsRef.current = plugins;
    void plugins.restore().then(() => {
      if (plugins.plugins.length > 0) setShowPlugins(true);
    });
  }, []);

  // The page renders when the viewer is switched on or off, and when something
  // beside the picture may have moved it.
  // ページが再描画されるのは、ビューアーのオンとオフを切り替えたときや、横にあるもの
  // のせいで画像が動いたかもしれないとき。
  useLayoutEffect(() => viewerRef.current?.draw());

  // Hand the column's element to the manager whenever Preact has made a new
  // one.
  // 列の入れ物になる要素を Preact が新しく作るたびに、マネージャーに渡す。
  useEffect(() => {
    if ((PHONE || showPlugins) && pluginColRef.current) {
      pluginsRef.current?.attachColumn(pluginColRef.current);
    }
  }, [showPlugins]);

  // Loading can fail (a broken plugin, an unsupported ROM). The three
  // functions below show the reason in the status bar.
  // 読み込みは失敗することがある（壊れたプラグイン、対応していない ROM など）。
  // 以下の 3 つの関数は、その理由をステータスバーに表示する。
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

  /** Returns whether that went well. / うまくいったかどうかを返す。 */
  const loadFile = async (file: File): Promise<boolean> => {
    try {
      const program = await openProgram(file);
      if (program) {
        setError("");
        await hostRef.current!.loadDisc(program.source, program.info);
        return true;
      }
      const disc = await recognize(file);
      if (disc) {
        setPicked({ file, info: disc }); // the rest is up to DiscSheet / 続きは DiscSheet が受け持つ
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
  // 最初の描画のときだけ null になる。以下で `host?.` と書いているのは
  // そのため。
  const host = hostRef.current;
  const session = host?.movieSession;
  /** How far the video is that is being made. / 作っている動画の進み具合。 */
  const exporting = host?.exporter.progress ?? null;
  /** Plugins that load with one click. / クリック 1 回で読み込めるプラグイン。 */
  const examples = pluginsRef.current?.bundled.names ?? [];
  const sheetDone = (problem = ""): void => {
    setPicked(null);
    setShowCard(false);
    setError(problem);
    // The game waits meanwhile. If no other was started, it goes on.
    // その間、ゲームは一時停止している。別のゲームが始まっていなければ再開
    // する。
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
  // エミュレーターは同じで、周りの画面だけが違う。
  if (PHONE) {
    return (
      <MobileUI
        canvasRef={canvasRef}
        overlayRef={overlayRef}
        columnRef={pluginColRef}
        host={host}
        plugins={pluginsRef.current}
        examples={examples}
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
      {/* ---- toolbar: ROM, run control, save slots, panels, movies ----
          ツールバー: ROM、実行の制御、セーブスロット、パネル、ムービー */}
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
          accept={ROM_FILES}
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

        {/* ---- TAS controls ---- / TAS の操作 */}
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
              title="Play an .fm2 or .tsm movie"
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
        <button
          class={`btn ${host?.inputsShown ? "btn-active" : ""}`}
          onClick={() => host?.showInputs(!host.inputsShown)}
          title="Show the controllers over the game, with the buttons that are pressed"
        >
          Inputs
        </button>
        <button
          class={`btn ${showExport ? "btn-active" : ""}`}
          disabled={!showExport && !host?.canExportVideo && exporting === null}
          onClick={() => setShowExport((s) => !s)}
          title="Make a video file from the movie that was recorded or played last"
        >
          Video…{exporting === null ? "" : ` ${Math.floor(100 * exporting)}%`}
        </button>

        {/* Hidden file pickers: browsers only open one from a real
            <input>, so the buttons above click these.
            非表示のファイル選択欄。ブラウザは本物の<input>からしかファイル選択
            画面を開かないので、上のボタンがこれらをクリックする。 */}
        <input
          ref={movieFileRef}
          type="file"
          accept=".fm2,.tsm"
          class="hidden"
          onChange={async (e) => {
            const f = e.currentTarget.files?.[0];
            // Reset before any await (currentTarget is null afterwards), so
            // picking the same file again still counts as a change.
            // await より前にリセットする（await の後では currentTarget が null
            // になる）。こうしておくと、同じファイルをもう一度選んだときも変更
            // として扱われる。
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

      {/* ---- settings: sound, picture, keys, speed test ---- / 設定: 音、映像、キー、速度測定 */}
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
              {filtersFor(host.screen).map(({ id, label, hint }) => (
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
            {host.input.system === "gamecube" && (
              <>
                <label class="flex items-center gap-2" title="Smoother edges. More work for the graphics chip.">
                  <input type="checkbox" checked={host.antialias} onChange={(e) => host.setLook({ antialias: e.currentTarget.checked })} />
                  <span class="text-ink-dim">anti-aliasing</span>
                </label>
                <label
                  class="flex items-center gap-2"
                  title="Mix each row with its neighbours, as the console did against flickering on old TVs. The picture is softer."
                >
                  <input type="checkbox" checked={host.flickerFilter} onChange={(e) => host.setLook({ flickerFilter: e.currentTarget.checked })} />
                  <span class="text-ink-dim">flicker filter</span>
                </label>
              </>
            )}
            <div class="flex flex-wrap items-center gap-2" title="Frames per second, time per frame and more, over the game">
              <span class="text-ink-dim">performance monitor</span>
              <MonitorChoice host={host} button="btn text-sm" />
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
            {/* Click a button, then press the key it should have.
                ボタンをクリックしてから、割り当てたいキーを押す。 */}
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

      {/* ---- cheats: add a code, switch codes on and off ----
          チート: コードの追加と、オン・オフの切り替え */}
      {showCheats && host?.machine && host.can("cheats") && (
        <div class="bg-panel-2 flex flex-col gap-2 border-b border-black px-3 py-2">
          <div class="flex flex-wrap items-center gap-2">
            {host.machine.system === "gamecube" ? (
              // These have up to hundreds of lines.
              // ゲームキューブのコードは、何百行にもなることがある。
              <textarea
                class="btn w-60 cursor-text"
                rows={4}
                spellcheck={false}
                placeholder={CHEATS.gamecube.example}
                value={cheatInput}
                onInput={(e) => setCheatInput(e.currentTarget.value)}
              />
            ) : (
              <input
                class="btn w-44"
                placeholder={CHEATS[host.machine.system].example}
                value={cheatInput}
                onInput={(e) => setCheatInput(e.currentTarget.value)}
              />
            )}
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
            <span class="text-ink-dim max-w-md text-sm">{CHEATS[host.machine.system].hint}</span>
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
                {host.machine!.system === "gamecube" ? (
                  firstLine(c.source)
                ) : host.machine!.system === "n64" || host.machine!.system === "gba" ? (
                  c.source // says more than one address and value could
                           // アドレスと値を 1 組示すより、元のコードのほうが情報が多い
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

      {/* ---- make a video from a movie ---- / ムービーから動画を作る */}
      {showExport && host && (
        <div class="bg-panel-2 flex flex-wrap items-center gap-3 border-b border-black px-3 py-2">
          <ExportPanel host={host} />
        </div>
      )}

      {/* ---- the screen, with the plugin column beside it ---- / 画面と、その横のプラグインの列 */}
      <div class="flex min-h-0 flex-1">
        <div class="relative flex flex-1 items-center justify-center p-4">
          <canvas
            ref={canvasRef}
            class="screen bg-black outline outline-black"
          />
          <div ref={overlayRef} class="plugin-overlay" />
          {host && <MonitorView host={host} />}
          {!host?.machine && (
            <div class="text-ink-dim pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-3 text-center">
              <div class="text-ink text-xl">
                Drop a .nes / .sfc / .z64 / .gb / .gba ROM, or a GameCube disc (.iso / .ciso) or program (.dol) here
              </div>
              <div>
                arrows move · Z=B · X=A · Enter=Start · RShift=Select · Tab
                holds fast-forward · P pauses · \ steps a frame · F1-F4
                save · F5-F8 load · Q and W are L and R · on the N64: arrows are the stick,
                LShift walks, C=Z, IJKL = C buttons · on the GameCube the
                same, with C=X, S=Y, D=Z
              </div>
              {host && !host.starting && <KeptDiscs host={host} onError={setError} />}
            </div>
          )}
          {discSheet}
        </div>

        {/* The plugin column, beside the screen. The DOM of the cards belongs
            to the PluginManager, not to Preact.
            プラグインの列。画面の横に置く。カードの DOM を管理するのは Preact
            ではなく PluginManager。 */}
        {showPlugins && (
          // Absolute inside a sized box: tall panels scroll instead of
          // stretching the page and pushing the game off-screen.
          // 大きさの決まった枠の中に絶対配置する。縦に長いパネルはスクロール
          // するだけで、ページが伸びてゲーム画面が外へ押し出されることはない。
          <div class="relative w-96 shrink-0 border-l border-black">
            <div class="bg-bg absolute inset-0 flex flex-col overflow-y-auto">
              <div class="bg-panel flex flex-wrap items-center gap-2 border-b border-black px-2 py-2">
                <button class="btn" onClick={() => pluginFileRef.current?.click()}>
                  Load .js…
                </button>
                <span class="text-ink-dim text-sm">examples:</span>
                {examples.map((name) => (
                  <button class="btn text-sm" onClick={() => void loadExample(name)}>
                    {name}
                  </button>
                ))}
              </div>
              <div ref={pluginColRef} class="shrink-0 grow" />
              <div class="text-ink-dim border-t border-black px-2 py-1 text-xs">
                Plugins run with full page access, so load only code you trust.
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

      {/* ---- status bar: game, speed, notices, errors ----
          ステータスバー: ゲーム名、速度、お知らせ、エラー */}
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
