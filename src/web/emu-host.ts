/**
 * The emulation host: owns the running console and the real-time loop.
 *
 * == Pacing ==
 *
 * The NES produces 60.0988 video frames/s and 1789773 audio cycles/s;
 * the display refreshes at 60/120/144 Hz and the audio device consumes
 * at exactly its own crystal's idea of 48 kHz. You can't be locked to
 * both. Audio wins: a skipped video frame is invisible, an audio
 * underrun is a crackle. So on every display tick (requestAnimationFrame)
 * the loop looks at how much audio is still waiting to be played, and runs
 * one frame, or two when the buffer is low, or none when it is full. The
 * buffer level IS the clock, so drift never accumulates. How full it is
 * kept depends on how long frames take here; see AUDIO_LOW.
 *
 * Before audio is unlocked (autoplay policy: it needs a user gesture)
 * — or during fast-forward, where we deliberately outrun the speaker —
 * a plain time accumulator paces us instead.
 *
 * == Two kinds of console ==
 *
 * The NES, SNES and Game Boy run right here, inside the display tick. The N64
 * runs in a worker (n64-server.ts says why and how), so for it the loop only
 * ORDERS frames, and they come back when they are done. The pacing is the same;
 * frames on order count as audio that is already there. Two may be on order
 * at a time, so that the worker can go straight on to the next one after a
 * slow frame. With plugins it is one: they expect the console to stand still
 * while they look at it, and their input to be in the very next frame.
 */

import { createMachine, gameName, parseHardware, romSystem } from "../cores/factory";
import type { Shades } from "../cores/gameboy/ppu/palette";
import { type HardwareChoice, type Machine, type MachineHandle, PLAYERS, PORTS } from "../cores/machine";
import {
  exportFm2,
  exportTsm,
  fm2Checksum,
  importFm2,
  importTsm,
  Movie,
  MovieCommand,
  MovieSession,
} from "../cores/shared/movie";
import { AudioPlayer } from "./audio";
import { describeSpeed, measureSpeed } from "./benchmark";
import { DEFAULT_BINDINGS, Input, restoreBindings, type AllBindings } from "./input";
import type { FrameReply } from "./n64-server";
import { InputOverrides, type PluginHostBridge } from "./plugins/api";
import { RemoteN64, WorkerFailure } from "./remote-n64";
import { Rumble } from "./rumble";
import { sha256Hex, Storage } from "./storage";
import { Video } from "./video";
import { type FilterId, isFilterFor, type Screen } from "./filters";

// Frame rate comes from the machine (Machine.nominalFps): 60.0988 for
// NES/SNES, 60 or in European games 50 for the N64, 59.7 for the Game Boy.

/**
 * Audio-buffer hysteresis band (seconds). The loop runs exactly ONE
 * emulated frame per display tick while the buffer sits inside the
 * band — the smoothest possible cadence — and only corrects (2 frames,
 * or 0) when drift pushes the buffer outside it. On a 60 Hz display
 * the NES's 60.0988 fps drains ~1.6 ms/s, so the double-frame
 * correction happens roughly every 15-20 s instead of oscillating.
 *
 * The bottom of the band is AUDIO_LOW plus the time the slowest recent
 * frame took to emulate, because nothing refills the buffer meanwhile.
 * N64 games often do all their work in every other frame, so a frame
 * can take 30 ms or more even when the average is well within budget.
 */
const AUDIO_LOW = 0.03;
const AUDIO_BAND = 0.06;
/** Longest frame to allow for: a bigger buffer means later sound. */
const MAX_FRAME_ALLOWANCE = 0.1;
/** How fast a slow frame is forgotten: halves in ~140 frames. */
const ALLOWANCE_DECAY = 0.995;
/** Most emulated frames per rAF tick (spiral-of-death guard). */
const MAX_FRAMES_PER_TICK = 5;

export type HostState = "empty" | "running" | "paused";

/** Where a game's save memory is stored. With a kind of memory that the
 *  player chose, somewhere else: its contents mean nothing to the usual kind,
 *  and must not replace them. */
function batteryKey(romHash: string, { save }: HardwareChoice): string {
  return save ? `${romHash}:${save}` : romHash;
}

export class EmuHost {
  /** The console, if it runs on this thread... */
  private local: Machine | null = null;
  /** ...or if it doesn't. At most one of the two is there. */
  private remote: RemoteN64 | null = null;
  romName = "";
  romHash = "";
  state: HostState = "empty";
  /** Multiplier for fast-forward (1 = realtime). */
  speed = 1;
  /** Transient status line for the UI ("State 2 saved", ...). */
  notice = "";
  /**
   * Is the console's save memory the player's own, to be put in storage?
   * Not once it was switched on for a movie: that starts with empty save
   * memory, and storing it would erase the player's saves. It stays that way
   * after the movie, until the game is opened again.
   */
  savesKept = true;
  // Writes save RAM to storage every few seconds.
  private batteryTimer: ReturnType<typeof setInterval> | null = null;
  /** The save memory that was stored last. A worker sends a new copy when
   *  something was saved, so the same one again means: nothing new. */
  private stored: Uint8Array | null = null;
  /** What the player chose for this game (hardware.tsx). */
  hardware: HardwareChoice = {};
  /** The picture filter for each kind of screen. What makes a TV game look
   *  right is wrong for a handheld. */
  private readonly filters: Record<Screen, FilterId> = { tv: "off", lcd: "off" };
  private readonly rumble = new Rumble();

  /** TAS recording/playback state. */
  readonly movieSession = new MovieSession();

  /** Plugin integration: one-shot input overrides + frame/ROM hooks
   *  (set by the PluginManager; no-ops when absent). */
  readonly pluginOverrides = new InputOverrides();
  onPluginFrame: () => void = () => {};
  onPluginRomLoad: () => void = () => {};
  pluginsActive: () => boolean = () => false;

  /** Leave out pictures when the N64 can't keep up, or in fast-forward. Not
   *  exact, so it is off unless chosen, and never applies to movies. */
  fastMode = false;

  private romBytes: Uint8Array | null = null;
  private pendingMovieCmd = MovieCommand.None;
  /** Savestate bookmarks taken during a TAS session (in-memory: they
   *  carry a movie frame index and die with the session). */
  private tasSlots = new Map<number, { state: Uint8Array | Promise<Uint8Array>; frame: number }>();

  readonly audio = new AudioPlayer();
  readonly video: Video;
  private rafId = 0;
  // Without audio to pace us: milliseconds of emulation still owed.
  private timeDebt = 0;
  private lastTime = 0;
  /** When the display last ticked. */
  private lastTick = 0;
  private frameCounter = 0;
  private fpsWindowStart = 0;
  fps = 0;
  /** Average time spent emulating one frame, in ms. Full speed needs
   *  this comfortably under 16.6; if fps is low while this is too, the
   *  bottleneck is elsewhere. */
  frameMs = 0;
  private workMs = 0;
  /** Seconds the slowest recent frame took (see AUDIO_LOW). */
  private frameAllowance = 0;
  /** Frames that are due but not ordered from the worker yet. */
  private due = 0;
  /** Frames ordered since the last one whose picture will be shown. */
  private unshown = 0;
  /** Frames still on order when the game was paused: not to be heard. */
  private stragglers = 0;
  /** Times the sound broke off since the game was opened, and how many
   *  seconds of playing (at normal speed) that covers. */
  soundGaps = 0;
  soundSeconds = 0;
  private gapsSeen = 0;
  private gapsSeenAt = 0;
  /** Result of the last measureSpeed(), or its progress. */
  speedReport = "";
  /** The machine being measured. It waits meanwhile. */
  private measured: Machine | RemoteN64 | null = null;

  private drainBuf = new Float32Array(16384);

  /** UI change notification (Preact re-render hook). */
  onChange: () => void = () => {};

  constructor(
    canvas: HTMLCanvasElement,
    readonly input: Input,
  ) {
    this.video = new Video(canvas);
    this.loop = this.loop.bind(this);
    // Don't lose battery saves to a closed tab.
    document.addEventListener("visibilitychange", () => {
      // Nothing runs while the page is hidden, so that time doesn't count.
      this.countGaps(document.hidden);
      if (document.hidden) {
        void this.flushBattery();
        void this.snapshotSession();
      } else {
        this.audio.resume();
      }
    });
    void this.restoreSettings();
  }

  // ---- settings ------------------------------------------------------------

  private async restoreSettings(): Promise<void> {
    const s = await Storage.loadSetting<{
      bindings?: AllBindings | AllBindings["nes"];
      volume?: number;
      muted?: boolean;
      overscan?: boolean;
      filter?: string;
      lcdFilter?: string;
      fastMode?: boolean;
    }>("prefs");
    if (!s) return;
    if (s.bindings) {
      if ("nes" in s.bindings && "snes" in s.bindings) {
        // Merge over defaults so systems added since the prefs were
        // saved (n64) keep their default maps.
        this.input.bindings = restoreBindings(s.bindings as Partial<AllBindings>);
      } else {
        // Pre-multisystem prefs stored a flat NES map — migrate it.
        this.input.bindings = {
          ...structuredClone(DEFAULT_BINDINGS),
          nes: s.bindings as AllBindings["nes"],
        };
      }
    }
    if (s.volume !== undefined) this.audio.setVolume(s.volume);
    if (s.muted !== undefined) this.audio.setMuted(s.muted);
    if (s.overscan !== undefined) this.video.setOverscan(s.overscan);
    if (isFilterFor("tv", s.filter)) this.filters.tv = s.filter;
    if (isFilterFor("lcd", s.lcdFilter)) this.filters.lcd = s.lcdFilter;
    this.applyFilter();
    this.fastMode = s.fastMode ?? false;
    this.onChange();
  }

  /** Remember the preferences for the next visit. */
  persistSettings(): void {
    void Storage.saveSetting("prefs", {
      bindings: this.input.bindings,
      volume: this.audio.volume,
      muted: this.audio.muted,
      overscan: this.video.overscan,
      filter: this.filters.tv,
      lcdFilter: this.filters.lcd,
      fastMode: this.fastMode,
    });
  }

  setFastMode(on: boolean): void {
    this.fastMode = on;
    this.persistSettings();
    this.onChange();
  }

  /** What the running game was made to be seen on. */
  get screen(): Screen {
    return this.machine?.lcdGap === undefined ? "tv" : "lcd";
  }

  setFilter(filter: FilterId): void {
    this.filters[this.screen] = filter;
    this.applyFilter();
    this.persistSettings();
    this.onChange();
  }

  private applyFilter(): void {
    const filter = this.filters[this.screen];
    if (this.video.filter === filter) return;
    try {
      this.video.setFilter(filter);
    } catch (e) {
      this.filters[this.screen] = "off";
      console.warn(e);
      this.setNotice("this browser can't show picture filters");
    }
  }

  get machine(): MachineHandle | null {
    return this.remote ?? this.local;
  }

  /** Build a console around a ROM, on another thread if it is an N64.
   *  Throws if the ROM is no good. */
  private async build(
    bytes: Uint8Array,
    name: string,
    battery: Uint8Array | null,
    hardware: HardwareChoice,
  ): Promise<Machine | RemoteN64> {
    // "?threads=off" is for comparing the two, and for finding bugs.
    const threads = new URLSearchParams(location.search).get("threads") !== "off";
    if (threads && romSystem(bytes, name) === "n64") {
      try {
        // Vite recognizes this exact form and bundles the worker's code.
        const worker = new Worker(new URL("./n64-worker.ts", import.meta.url), { type: "module" });
        return await RemoteN64.start(worker, bytes, battery, crossOriginIsolated, hardware);
      } catch (e) {
        if (!(e instanceof WorkerFailure)) throw e;
        console.warn("the N64 has to run on the page:", e.message);
      }
    }
    const machine = createMachine(bytes, name, hardware);
    // Battery-backed games expect their save RAM present from boot.
    if (battery) machine.loadBattery(battery);
    machine.setWallClock?.(Date.now() / 1000);
    return machine;
  }

  /** Make `machine` the one that is running. */
  private install(machine: Machine | RemoteN64): void {
    this.remote?.stop();
    this.remote = this.local = null;
    // A worker that was stopped while measuring never answers. The new
    // machine must not wait for that.
    this.measured = null;
    this.speedReport = "";
    if (machine instanceof RemoteN64) {
      this.remote = machine;
      machine.onFrame = (frame) => this.frameDone(frame);
      machine.onCrash = (message) => this.crashed(message);
    } else {
      this.local = machine;
    }
    this.connectAudio();
  }

  private connectAudio(): void {
    if (!this.audio.ready) return;
    this.remote?.setAudio(this.audio.ring, this.audio.sampleRate);
    this.local?.setSampleRate(this.audio.sampleRate);
  }

  /**
   * Start a game: build a console around the ROM, restore its battery save,
   * and connect picture, sound and input to it.
   */
  async loadRom(bytes: Uint8Array, name: string): Promise<void> {
    // ROM loading is always a user gesture → safe moment to unlock audio.
    // First of all, because browsers soon forget that there was a gesture.
    void this.audio.init().then(() => this.connectAudio());
    // What the game now running saved in the last few seconds isn't stored
    // yet. Wait for it: this may be the same game again, about to look for it.
    await this.flushBattery();
    // Saves are keyed by content hash, so renamed files keep their data.
    const hash = await sha256Hex(bytes);
    const hardware = (await Storage.loadSetting<HardwareChoice>(`hardware:${hash}`)) ?? {};
    const battery = (await Storage.loadBattery(batteryKey(hash, hardware))) ?? null;
    const machine = await this.build(bytes, name, battery, hardware);

    // Once more, for anything it saved while the new one was being built.
    void this.flushBattery();
    this.install(machine);
    this.savesKept = true;
    this.input.setSystem(machine.system);
    this.video.configure(machine.screenWidth, machine.screenHeight, machine.displayAspect);
    this.applyFilter();
    this.romBytes = bytes;
    this.romName = name;
    this.romHash = hash;
    this.hardware = hardware;
    this.stored = null;
    this.state = "running";
    this.restartPacing();
    this.frameAllowance = 0;
    this.countGaps(false);
    this.soundGaps = this.soundSeconds = 0;
    this.notice = "";
    this.movieSession.stop();
    this.tasSlots.clear();

    // Flush battery RAM on a timer + when the tab goes to background.
    if (this.batteryTimer) clearInterval(this.batteryTimer);
    // (An N64 game may turn out to save to a Controller Pak at any time.)
    this.batteryTimer = machine.batteryRam() || machine.system === "n64"
      ? setInterval(() => {
          void this.flushBattery();
          // Keep the two in step, or continuing could bring back an old
          // state and overwrite a newer in-game save with it. (N64
          // states are too big to write every few seconds.)
          if (machine.system !== "n64") void this.snapshotSession();
        }, 5000)
      : null;

    if (!this.rafId) this.rafId = requestAnimationFrame(this.loop);
    if (this.rememberSession) void Storage.saveSetting("lastRom", { name, bytes });
    this.onPluginRomLoad();
    this.onChange();
  }

  /** The capability bundle handed to plugins (see plugins/api.ts). */
  pluginBridge(): PluginHostBridge {
    return {
      getMachine: () => this.machine,
      romName: () => this.romName,
      romHash: () => this.romHash,
      isPaused: () => this.state === "paused",
      pause: () => {
        if (this.state === "running") this.togglePause();
      },
      resume: () => {
        if (this.state === "paused") this.togglePause();
      },
      frameAdvance: () => this.frameAdvance(),
      setSpeed: (s) => this.setSpeed(s),
      reset: () => this.reset(),
      movieSession: () => this.movieSession,
      tasRecord: () => this.startRecording(),
      tasStop: () => this.stopMovie(),
      tasPlayFm2: (text) => this.importMovie(text),
      tasExportFm2: () => exportFm2(this.movieSession.movie),
      overrides: this.pluginOverrides,
    };
  }

  /** Some Game Boy cartridges have a clock, which stands still while the game
   *  is paused or the page is hidden, and is wrong after loading an old
   *  savestate. This sets it right. Not during and after movies: those begin
   *  with a clock at zero, as with everything else in the cartridge. */
  private tellTime(): void {
    if (this.savesKept) this.local?.setWallClock?.(Date.now() / 1000);
  }

  async flushBattery(): Promise<void> {
    this.tellTime();
    const battery = this.machine?.batteryRam();
    if (!battery || !this.romHash || !this.savesKept) return;
    if (this.remote && battery === this.stored) return;
    this.stored = battery;
    await Storage.saveBattery(batteryKey(this.romHash, this.hardware), battery);
  }

  /** Give this game other save hardware or paks from now on, or another Game
   *  Boy, and start it anew: games look only once, when they start, at what
   *  there is. */
  async setHardware(hardware: HardwareChoice): Promise<void> {
    if (!this.romBytes || this.movieSession.mode !== "idle") return;
    // Before the setting changes, for the old kind of save memory.
    await this.flushBattery();
    await Storage.saveSetting(`hardware:${this.romHash}`, hardware);
    await this.loadRom(this.romBytes, this.romName);
  }

  /** How the first Game Boy's screen looks, for this game. The game doesn't
   *  notice, so it just goes on. */
  setShades(shades: Shades): void {
    this.hardware = { ...this.hardware, shades };
    void Storage.saveSetting(`hardware:${this.romHash}`, this.hardware);
    this.local?.setShades?.(shades);
    this.present();
    this.onChange();
  }

  // ---- continue where you left off (phone UI) --------------------------------

  /** Phones discard background tabs at will. When set, keep the ROM and
   *  a running snapshot (state slot 0) so the session can be continued. */
  rememberSession = false;

  private async snapshotSession(): Promise<void> {
    if (!this.rememberSession || !this.machine || this.movieSession.mode !== "idle") return;
    if (!this.savesKept) return; // states contain save memory, too
    const { romHash } = this;
    await Storage.saveState(romHash, 0, await this.machine.saveState());
  }

  /** Name of the ROM that continueSession() would load. */
  async lastSession(): Promise<string | null> {
    return (await Storage.loadSetting<{ name: string }>("lastRom"))?.name ?? null;
  }

  async continueSession(): Promise<void> {
    const rom = await Storage.loadSetting<{ name: string; bytes: Uint8Array }>("lastRom");
    if (!rom) return;
    const state = await Storage.loadState(await sha256Hex(rom.bytes), 0);
    await this.loadRom(rom.bytes, rom.name);
    if (!state) return;
    try {
      await this.machine!.loadState(state);
      this.tellTime();
    } catch {
      // Saved by an older version of the emulator: start from power-on.
      await this.loadRom(rom.bytes, rom.name);
    }
  }

  // ---- savestates ------------------------------------------------------------

  async saveStateSlot(slot: number): Promise<void> {
    if (!this.machine) return;
    if (this.movieSession.mode !== "idle") {
      // TAS bookmarks live in memory and remember their movie frame.
      this.tasSlots.set(slot, {
        state: this.machine.saveState(),
        frame: this.movieSession.frameIndex,
      });
      this.setNotice(`bookmark ${slot} @ frame ${this.movieSession.frameIndex}`);
      return;
    }
    const { romHash } = this;
    await Storage.saveState(romHash, slot, await this.machine.saveState());
    this.setNotice(`state ${slot} saved`);
  }

  async loadStateSlot(slot: number): Promise<void> {
    if (!this.machine) return;
    if (this.movieSession.mode !== "idle") {
      const entry = this.tasSlots.get(slot);
      if (!entry) {
        this.setNotice(`bookmark ${slot} is empty`);
        return;
      }
      // Anything ordered from now on comes after the load, so the movie can
      // go back right away.
      const loaded = this.machine.loadState(entry.state);
      // Recording: this truncates the future = a re-record.
      this.movieSession.rewindTo(entry.frame);
      this.restartPacing();
      await loaded;
      this.present();
      this.setNotice(
        this.movieSession.mode === "recording"
          ? `re-record from frame ${entry.frame} (#${this.movieSession.movie.meta.rerecordCount})`
          : `seeked to frame ${entry.frame}`,
      );
      return;
    }
    const data = await Storage.loadState(this.romHash, slot);
    if (!data) {
      this.setNotice(`state ${slot} is empty`);
      return;
    }
    await this.enterState(data);
    this.setNotice(`state ${slot} loaded`);
  }

  private async enterState(data: Uint8Array): Promise<void> {
    await this.machine!.loadState(data);
    this.tellTime();
    this.restartPacing();
    this.present();
  }

  /** Download the current state as a file (cross-browser archival). */
  async exportState(): Promise<void> {
    if (!this.machine) return;
    const blob = new Blob([(await this.machine.saveState()) as BlobPart], {
      type: "application/octet-stream",
    });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${gameName(this.romName)}.tsnes-state`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  async importState(bytes: Uint8Array): Promise<void> {
    if (!this.machine) return;
    await this.enterState(bytes);
    this.setNotice("state imported");
  }

  private setNotice(text: string): void {
    this.notice = text;
    this.onChange();
    setTimeout(() => {
      if (this.notice === text) {
        this.notice = "";
        this.onChange();
      }
    }, 2500);
  }

  togglePause(): void {
    if (!this.machine) return;
    this.countGaps();
    this.state = this.state === "paused" ? "running" : "paused";
    this.restartPacing();
    this.onChange();
  }

  setSpeed(s: number): void {
    this.countGaps();
    this.speed = s;
    this.restartPacing();
    this.onChange();
  }

  /** Bring soundGaps up to date. Call it before anything that changes
   *  whether gaps count; `count` false leaves out the time since then. */
  private countGaps(count = true): void {
    const { gaps } = this.audio;
    const now = performance.now();
    if (count && this.state === "running" && !this.measuring && this.audioPaced) {
      this.soundGaps += gaps - this.gapsSeen;
      this.soundSeconds += (now - this.gapsSeenAt) / 1000;
    }
    this.gapsSeen = gaps;
    this.gapsSeenAt = now;
  }

  /** The game stops, starts or jumps: forget what was due and what was
   *  going to be heard. */
  private restartPacing(): void {
    this.timeDebt = 0;
    this.lastTime = 0;
    this.due = 0;
    this.unshown = 0;
    this.stragglers = this.state === "paused" || this.measuring ? (this.remote?.inFlight ?? 0) : 0;
    this.audio.flush();
  }

  reset(): void {
    if (!this.machine) return;
    if (this.movieSession.mode === "recording") {
      // The press belongs to the movie: replay must reset here too.
      this.pendingMovieCmd |= MovieCommand.SoftReset;
    }
    this.machine.reset();
  }

  /** Is a measurement running? The game then waits, even if it isn't paused:
   *  the two would slow each other down, which spoils the figures, and the
   *  sound would only stutter. */
  get measuring(): boolean {
    return this.measured !== null;
  }

  /** Time the game from this point on, on a copy of the machine; the
   *  real one waits and then continues as if nothing happened. */
  async measureSpeed(): Promise<void> {
    const machine = this.remote ?? this.local;
    if (!machine || !this.romBytes || this.measuring) return;
    this.countGaps();
    this.measured = machine;
    this.restartPacing();
    this.speedReport = "measuring…";
    this.onChange();
    let result: string;
    try {
      // Fast mode only leaves out pictures when it has to. To show what that
      // is worth, measure as if it had to all the time.
      const skip = this.fastMode ? 1 : 0;
      if (machine instanceof RemoteN64) {
        result = await machine.measureSpeed(skip);
      } else {
        const copy = createMachine(this.romBytes, this.romName, machine.hardware);
        copy.loadState(machine.saveState());
        if (this.audio.ready) copy.setSampleRate(this.audio.sampleRate);
        copy.skipPictures?.(skip);
        // The pauses let the page react to the player.
        const report = await measureSpeed(copy, 300, () => new Promise((done) => setTimeout(done)));
        result = describeSpeed(report, copy.nominalFps());
      }
      if (skip && machine.system === "n64") result += " · fast mode, every other picture left out";
    } catch (e) {
      result = `could not measure: ${e instanceof Error ? e.message : String(e)}`;
    }
    if (this.measured !== machine) return; // another game was opened meanwhile
    this.speedReport = result;
    this.countGaps();
    this.measured = null;
    this.restartPacing();
    this.onChange();
  }

  /** Single-step one frame while paused (the TAS workhorse). */
  frameAdvance(): void {
    if (!this.machine || this.measuring) return;
    this.countGaps();
    this.state = "paused";
    this.due = 0;
    if (this.remote) {
      this.orderFrame(true); // frameDone() shows it
    } else {
      this.runOneFrame(true);
      this.present();
    }
    this.onChange();
  }

  /**
   * Everything that decides what the next frame will do: collect the input,
   * record or replay it, press the buttons. Runs exactly once per frame and
   * just before it, so a movie replays exactly.
   */
  private prepareFrame(): void {
    const machine = this.machine!;
    // Plugin overrides land BEFORE recording: a bot's inputs are real
    // movie inputs (and during playback the movie still wins below).
    let pads = PLAYERS.slice(0, PORTS[machine.system]).map((player) =>
      this.pluginOverrides.consume(player, this.input.poll(player)),
    );

    const session = this.movieSession;
    if (session.mode === "recording") {
      session.record(pads, this.pendingMovieCmd);
      this.pendingMovieCmd = MovieCommand.None;
    } else if (session.mode === "playing") {
      const rec = session.play();
      if (rec) {
        pads = rec.pads.slice(0, pads.length);
        if (rec.cmd & MovieCommand.SoftReset) machine.reset();
      } else {
        // Movie over: the player seizes the controls seamlessly.
        session.stop();
        this.noticeMovieEnd("movie finished");
      }
    }

    pads.forEach((word, player) => machine.setButtons(player, word));
  }

  /**
   * One emulated frame on this thread: input, run the console, pass its sound
   * on, let plugins look.
   */
  private runOneFrame(pushAudio: boolean): void {
    const machine = this.local!;
    const start = performance.now();
    this.prepareFrame();
    machine.skipPictures?.(this.picturesToSkip());
    machine.runFrame();
    this.frameCounter++;
    const n = machine.drainSamples(this.drainBuf);
    if (pushAudio && this.audio.running) this.audio.push(this.drainBuf, n, machine.stereo === true);
    this.shake(machine);
    this.onPluginFrame();
    this.allowFor(performance.now() - start);
  }

  private shake(machine: MachineHandle): void {
    if (machine.rumble !== undefined) this.rumble.update(machine.rumble, this.input.gamepads, performance.now());
  }

  /** Keep enough audio waiting to survive another frame as slow as this. */
  private allowFor(ms: number): void {
    this.frameAllowance = Math.min(
      Math.max(ms / 1000, this.frameAllowance * ALLOWANCE_DECAY),
      MAX_FRAME_ALLOWANCE,
    );
  }

  /** How many pictures in a row the N64 may leave out right now. */
  private picturesToSkip(): number {
    if (!this.fastMode || this.movieSession.mode !== "idle") return 0;
    // At 3x, two of three pictures would never be seen anyway.
    if (this.speed > 1) return Math.ceil(this.speed) - 1;
    const behind = this.audio.running ? this.audio.bufferedSeconds() < AUDIO_LOW : this.due > 1;
    return behind ? 2 : 0;
  }

  // ---- a console in a worker -------------------------------------------------------

  /** Order frames that are due, as many as the worker may have at a time. */
  private orderDueFrames(): void {
    const limit = this.pluginsActive() ? 1 : 1 + Math.ceil(this.speed);
    while (this.due > 0 && this.remote!.inFlight < limit) {
      this.due--;
      // In fast-forward, look at and listen to one frame in so many.
      const show = ++this.unshown >= this.speed;
      if (show) this.unshown = 0;
      this.orderFrame(show);
    }
  }

  private orderFrame(show: boolean): void {
    this.prepareFrame();
    this.remote!.order({
      sound: show && this.audio.running,
      picture: show,
      skip: this.picturesToSkip(),
      watched: this.pluginsActive(),
    });
  }

  /** The worker has finished a frame. Until something new is ordered, the
   *  console stands still. */
  private frameDone(frame: FrameReply & { busy: number }): void {
    this.frameCounter++;
    this.workMs += frame.ms;
    this.allowFor(frame.busy);
    if (frame.sound) this.audio.push(frame.sound, frame.sound.length, true);
    this.shake(this.remote!);
    if (this.stragglers > 0) {
      this.stragglers--;
      this.audio.flush();
    }
    this.onPluginFrame();
    // (A frame ordered during a measurement would come after it, seconds late.)
    if (this.state !== "running" || this.measuring) {
      this.present();
      return;
    }
    // Don't wait for the next display tick if the sound can't. (Unless there
    // are no ticks: the browser stops them while the page is hidden.)
    const ticking = performance.now() - this.lastTick < 100;
    if (ticking && this.due === 0 && this.audioPaced && this.audioLevel() < AUDIO_LOW + this.frameAllowance) this.due = 1;
    this.orderDueFrames();
  }

  private crashed(message: string): void {
    console.error("the N64 stopped:", message);
    if (this.state === "running") this.togglePause();
    this.setNotice(`the N64 stopped: ${message}`);
  }

  // ---- TAS ---------------------------------------------------------------------

  /** Begin recording from a clean power-on (the FM2 anchor convention:
   *  no battery restore — replays must not depend on prior saves). */
  startRecording(): void {
    if (!this.romBytes) return;
    this.powerCycle(this.hardware);
    this.tasSlots.clear();
    this.movieSession.startRecording({
      romFilename: this.romName,
      romChecksumMd5: fm2Checksum(this.romBytes),
      hardware: this.machine!.hardwareText,
    });
    this.state = "running";
    this.setNotice("recording from power-on");
  }

  /** A fresh console with the same game, and empty save memory. */
  private powerCycle(hardware: HardwareChoice): void {
    // The last few seconds may not be stored yet. (Reads the save memory
    // right away; only the writing takes a while.)
    void this.flushBattery();
    this.savesKept = false;
    this.restartPacing();
    if (this.remote) {
      void this.remote.powerOn(null, null, hardware).catch((e) => this.crashed(String(e)));
    } else {
      this.local = createMachine(this.romBytes!, this.romName, hardware);
      this.connectAudio();
    }
  }

  /**
   * Replay from power-on: a fresh console, given the same input frame by
   * frame, does the same thing again. It has to be the same console: on the
   * N64 with the same save memory and paks, and with Game Boy games the right
   * one of the two. The movie says which.
   */
  playMovie(movie: Movie): void {
    if (!this.romBytes) return;
    this.powerCycle({ ...this.hardware, ...parseHardware(movie.meta.hardware ?? "") });
    this.tasSlots.clear();
    this.movieSession.startPlayback(movie);
    this.state = "running";
    this.setNotice(`playing movie (${movie.length} frames)`);
  }

  stopMovie(): void {
    this.movieSession.stop();
    this.noticeMovieEnd("movie session stopped");
  }

  /** The player can carry on from here, but should know about savesKept. */
  private noticeMovieEnd(text: string): void {
    const saves = !this.savesKept && this.machine?.batteryRam() ? " · reopen the game to save in it" : "";
    this.setNotice(text + saves);
  }

  exportMovie(): void {
    // NES exports FM2 for FCEUX interop; everything else (and anyone
    // preferring a self-describing format) gets native .tsm.
    const nes = this.machine?.system === "nes";
    const text = nes
      ? exportFm2(this.movieSession.movie)
      : exportTsm(this.movieSession.movie, this.machine?.system ?? "nes");
    const blob = new Blob([text], { type: "text/plain" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${gameName(this.romName)}.${nes ? "fm2" : "tsm"}`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  /** Our own format announces itself; everything else is tried as FM2. */
  importMovie(text: string): void {
    if (text.startsWith("tsm ")) this.playMovie(importTsm(text).movie);
    else this.playMovie(importFm2(text));
  }

  /** Show the newest picture there is, now. */
  private present(): void {
    this.remote?.latestPicture();
    this.show();
  }

  private show(): void {
    if (!this.machine) return;
    // Some machines change output size at runtime (N64 VI mode switch);
    // configure() is a no-op when the dimensions already match.
    this.video.configure(this.machine.screenWidth, this.machine.screenHeight, this.machine.displayAspect);
    this.video.lcdGap = this.machine.lcdGap ?? 0;
    this.video.present(this.machine.framebuffer);
  }

  /** Is sound setting the pace? */
  private get audioPaced(): boolean {
    return this.audio.running && this.speed === 1;
  }

  /** Seconds of sound that are waiting or on their way. */
  private audioLevel(): number {
    const coming = this.remote ? this.remote.inFlight + this.due : 0;
    return this.audio.bufferedSeconds() + coming / this.machine!.nominalFps();
  }

  /** How many frames to emulate in this display tick. */
  private framesForTick(timeMs: number): number {
    if (this.audioPaced) {
      // Audio-paced with hysteresis: 1 frame per tick inside the band,
      // 2 when the buffer runs low (incl. initial fill), 0 when over-
      // full (e.g. a 120 Hz display ticking twice per NES frame).
      const level = this.audioLevel();
      const low = AUDIO_LOW + this.frameAllowance;
      return level < low ? 2 : level > low + AUDIO_BAND ? 0 : 1;
    }
    // Time-paced fallback (no audio yet, or fast-forward).
    if (this.lastTime === 0) this.lastTime = timeMs;
    this.timeDebt += (timeMs - this.lastTime) * this.speed;
    this.lastTime = timeMs;
    const msPerFrame = 1000 / this.machine!.nominalFps();
    this.timeDebt = Math.min(this.timeDebt, msPerFrame * MAX_FRAMES_PER_TICK * this.speed);
    const frames = Math.floor(this.timeDebt / msPerFrame);
    this.timeDebt -= frames * msPerFrame;
    return frames;
  }

  /**
   * Called by the browser before each screen refresh. Decides how many frames
   * to emulate, runs or orders them, and shows the last one there is.
   */
  private loop(timeMs: number): void {
    this.rafId = requestAnimationFrame(this.loop);
    this.lastTick = performance.now();
    // Gamepads are polled, not evented — refresh once per display tick.
    this.input.pollGamepads();
    if (!this.machine || this.state !== "running" || this.measuring) {
      // Paused time must not dilute the next reading.
      this.fpsWindowStart = timeMs;
      this.frameCounter = 0;
      this.workMs = 0;
      return;
    }

    const frames = this.framesForTick(timeMs);
    if (this.remote) {
      if (this.remote.nextPicture()) this.show();
      this.due = Math.min(this.due + frames, MAX_FRAMES_PER_TICK * Math.ceil(this.speed));
      this.orderDueFrames();
    } else if (frames > 0) {
      for (let i = 1; i <= frames; i++) {
        // In fast-forward only the final frame's audio gets pushed —
        // pitch stays right, the surplus is simply skipped.
        this.runOneFrame(this.speed === 1 || i === frames);
      }
      this.workMs += performance.now() - this.lastTick;
      this.show();
    }

    // FPS meter (emulated frames per wall second).
    if (timeMs - this.fpsWindowStart >= 1000) {
      this.fps = Math.round(
        (this.frameCounter * 1000) / (timeMs - this.fpsWindowStart),
      );
      this.frameMs = this.frameCounter ? this.workMs / this.frameCounter : 0;
      this.frameCounter = 0;
      this.workMs = 0;
      this.fpsWindowStart = timeMs;
      this.countGaps();
      this.onChange();
    }
  }
}
