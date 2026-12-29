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
 */

import { createMachine } from "../cores/factory";
import type { Machine } from "../cores/machine";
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
import { DEFAULT_BINDINGS, Input, type AllBindings } from "./input";
import { InputOverrides, type PluginHostBridge } from "./plugins/api";
import { sha256Hex, Storage } from "./storage";
import { Video } from "./video";
import { type FilterId, isFilterId } from "./filters";

// Frame rate comes from the machine (Machine.nominalFps): 60.0988 for
// NES/SNES, 60 for N64 — only the time-paced fallback loop needs it.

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

export class EmuHost {
  machine: Machine | null = null;
  romName = "";
  romHash = "";
  state: HostState = "empty";
  /** Multiplier for fast-forward (1 = realtime). */
  speed = 1;
  /** Transient status line for the UI ("State 2 saved", ...). */
  notice = "";
  // Writes save RAM to storage every few seconds.
  private batteryTimer: ReturnType<typeof setInterval> | null = null;

  /** TAS recording/playback state. */
  readonly movieSession = new MovieSession();

  /** Plugin integration: one-shot input overrides + frame/ROM hooks
   *  (set by the PluginManager; no-ops when absent). */
  readonly pluginOverrides = new InputOverrides();
  onPluginFrame: () => void = () => {};
  onPluginRomLoad: () => void = () => {};

  private romBytes: Uint8Array | null = null;
  private pendingMovieCmd = MovieCommand.None;
  /** Savestate bookmarks taken during a TAS session (in-memory: they
   *  carry a movie frame index and die with the session). */
  private tasSlots = new Map<number, { state: Uint8Array; frame: number }>();

  readonly audio = new AudioPlayer();
  readonly video: Video;
  private rafId = 0;
  // Without audio to pace us: milliseconds of emulation still owed.
  private timeDebt = 0;
  private lastTime = 0;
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
  /** Result of the last measureSpeed(), or its progress. */
  speedReport = "";
  private measuring = false;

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
      bindings?: AllBindings | Record<string, { player: 0 | 1; button: number }>;
      volume?: number;
      muted?: boolean;
      overscan?: boolean;
      filter?: string;
    }>("prefs");
    if (!s) return;
    if (s.bindings) {
      if ("nes" in s.bindings && "snes" in s.bindings) {
        // Merge over defaults so systems added since the prefs were
        // saved (n64) keep their default maps.
        this.input.bindings = {
          ...structuredClone(DEFAULT_BINDINGS),
          ...(s.bindings as Partial<AllBindings>),
        };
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
    if (isFilterId(s.filter)) this.applyFilter(s.filter);
    this.onChange();
  }

  /** Remember the preferences for the next visit. */
  persistSettings(): void {
    void Storage.saveSetting("prefs", {
      bindings: this.input.bindings,
      volume: this.audio.volume,
      muted: this.audio.muted,
      overscan: this.video.overscan,
      filter: this.video.filter,
    });
  }

  setFilter(filter: FilterId): void {
    this.applyFilter(filter);
    this.persistSettings();
    this.onChange();
  }

  private applyFilter(filter: FilterId): void {
    try {
      this.video.setFilter(filter);
    } catch (e) {
      console.warn(e);
      this.setNotice("this browser can't show picture filters");
    }
  }

  /**
   * Start a game: build a console around the ROM, restore its battery save,
   * and connect picture, sound and input to it.
   */
  async loadRom(bytes: Uint8Array, name: string): Promise<void> {
    const machine = createMachine(bytes, name);
    // Saves are keyed by content hash, so renamed files keep their data.
    const hash = await sha256Hex(bytes);

    const battery = machine.batteryRam();
    if (battery) {
      // Battery-backed games expect their save RAM present from boot.
      const saved = await Storage.loadBattery(hash);
      if (saved && saved.length === battery.length) battery.set(saved);
    }

    this.machine = machine;
    this.input.setSystem(machine.system);
    this.video.configure(machine.screenWidth, machine.screenHeight, machine.displayAspect);
    this.romBytes = bytes;
    this.romName = name;
    this.romHash = hash;
    this.state = "running";
    this.timeDebt = 0;
    this.lastTime = 0;
    this.frameAllowance = 0;
    this.notice = "";
    this.movieSession.stop();
    this.tasSlots.clear();

    // Flush battery RAM on a timer + when the tab goes to background.
    if (this.batteryTimer) clearInterval(this.batteryTimer);
    this.batteryTimer = battery
      ? setInterval(() => {
          void this.flushBattery();
          // Keep the two in step, or continuing could bring back an old
          // state and overwrite a newer in-game save with it. (N64
          // states are too big to write every few seconds.)
          if (machine.system !== "n64") void this.snapshotSession();
        }, 5000)
      : null;

    // ROM loading is always a user gesture → safe moment to unlock audio.
    void this.audio.init().then(() => {
      this.machine?.setSampleRate(this.audio.sampleRate);
    });
    if (this.audio.ready) machine.setSampleRate(this.audio.sampleRate);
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

  async flushBattery(): Promise<void> {
    const battery = this.machine?.batteryRam();
    if (battery && this.romHash) {
      await Storage.saveBattery(this.romHash, battery);
    }
  }

  // ---- continue where you left off (phone UI) --------------------------------

  /** Phones discard background tabs at will. When set, keep the ROM and
   *  a running snapshot (state slot 0) so the session can be continued. */
  rememberSession = false;

  private async snapshotSession(): Promise<void> {
    if (!this.rememberSession || !this.machine || this.movieSession.mode !== "idle") return;
    await Storage.saveState(this.romHash, 0, this.machine.saveState());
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
      this.machine!.loadState(state);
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
    await Storage.saveState(this.romHash, slot, this.machine.saveState());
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
      this.machine.loadState(entry.state);
      // Recording: this truncates the future = a re-record.
      this.movieSession.rewindTo(entry.frame);
      this.audio.flush();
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
    this.machine.loadState(data);
    this.audio.flush();
    this.present();
    this.setNotice(`state ${slot} loaded`);
  }

  /** Download the current state as a file (cross-browser archival). */
  exportState(): void {
    if (!this.machine) return;
    const blob = new Blob([this.machine.saveState() as BlobPart], {
      type: "application/octet-stream",
    });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${this.romName.replace(/\.(nes|sfc|smc|z64|n64|v64)$/i, "")}.tsnes-state`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  importState(bytes: Uint8Array): void {
    if (!this.machine) return;
    this.machine.loadState(bytes);
    this.audio.flush();
    this.present();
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
    this.state = this.state === "paused" ? "running" : "paused";
    this.timeDebt = 0;
    this.lastTime = 0;
    this.audio.flush();
    this.onChange();
  }

  setSpeed(s: number): void {
    this.speed = s;
    this.audio.flush();
    this.onChange();
  }

  reset(): void {
    if (!this.machine) return;
    if (this.movieSession.mode === "recording") {
      // The press belongs to the movie: replay must reset here too.
      this.pendingMovieCmd |= MovieCommand.SoftReset;
    }
    this.machine.reset();
  }

  /** Time the game from this point on, on a copy of the machine; the
   *  real one waits and then continues as if nothing happened. */
  async measureSpeed(): Promise<void> {
    if (!this.machine || !this.romBytes || this.measuring) return;
    this.measuring = true;
    const wasRunning = this.state === "running";
    if (wasRunning) this.togglePause();
    this.speedReport = "measuring…";
    this.onChange();
    try {
      const copy = createMachine(this.romBytes, this.romName);
      copy.loadState(this.machine.saveState());
      if (this.audio.ready) copy.setSampleRate(this.audio.sampleRate);
      const report = await measureSpeed(copy, 300, () => new Promise((done) => setTimeout(done)));
      this.speedReport = describeSpeed(report, copy.nominalFps());
    } catch (e) {
      this.speedReport = `could not measure: ${e instanceof Error ? e.message : String(e)}`;
    }
    this.measuring = false;
    if (wasRunning && this.state === "paused") this.togglePause();
    this.onChange();
  }

  /** Single-step one frame while paused (the TAS workhorse). */
  frameAdvance(): void {
    if (!this.machine) return;
    this.state = "paused";
    this.runOneFrame(true);
    this.present();
    this.onChange();
  }

  /**
   * One emulated frame: collect the input, record or replay it, run the
   * console, pass its sound on, let plugins look. Everything that affects the
   * game happens in this fixed order, so a movie replays exactly.
   */
  private runOneFrame(pushAudio: boolean): void {
    const machine = this.machine!;
    const start = performance.now();
    // Plugin overrides land BEFORE recording: a bot's inputs are real
    // movie inputs (and during playback the movie still wins below).
    let p1 = this.pluginOverrides.consume(0, this.input.poll(0));
    let p2 = this.pluginOverrides.consume(1, this.input.poll(1));

    const session = this.movieSession;
    if (session.mode === "recording") {
      session.record(p1, p2, this.pendingMovieCmd);
      this.pendingMovieCmd = MovieCommand.None;
    } else if (session.mode === "playing") {
      const rec = session.play();
      if (rec) {
        p1 = rec.p1;
        p2 = rec.p2;
        if (rec.cmd & MovieCommand.SoftReset) machine.reset();
      } else {
        // Movie over: the player seizes the controls seamlessly.
        session.stop();
        this.setNotice("movie finished");
      }
    }

    machine.setButtons(0, p1);
    machine.setButtons(1, p2);
    machine.runFrame();
    this.frameCounter++;
    const n = machine.drainSamples(this.drainBuf);
    if (pushAudio && this.audio.running) this.audio.push(this.drainBuf, n);
    this.onPluginFrame();
    this.frameAllowance = Math.min(
      Math.max((performance.now() - start) / 1000, this.frameAllowance * ALLOWANCE_DECAY),
      MAX_FRAME_ALLOWANCE,
    );
  }

  // ---- TAS ---------------------------------------------------------------------

  /** Begin recording from a clean power-on (the FM2 anchor convention:
   *  no battery restore — replays must not depend on prior saves). */
  startRecording(): void {
    if (!this.romBytes) return;
    this.machine = createMachine(this.romBytes, this.romName);
    if (this.audio.ready) this.machine.setSampleRate(this.audio.sampleRate);
    this.tasSlots.clear();
    this.movieSession.startRecording({
      romFilename: this.romName,
      romChecksumMd5: fm2Checksum(this.romBytes),
    });
    this.state = "running";
    this.setNotice("recording from power-on");
  }

  /**
   * Replay from power-on: a fresh console, given the same input frame by
   * frame, does the same thing again.
   */
  playMovie(movie: Movie): void {
    if (!this.romBytes) return;
    this.machine = createMachine(this.romBytes, this.romName);
    if (this.audio.ready) this.machine.setSampleRate(this.audio.sampleRate);
    this.tasSlots.clear();
    this.movieSession.startPlayback(movie);
    this.state = "running";
    this.setNotice(`playing movie (${movie.length} frames)`);
  }

  stopMovie(): void {
    this.movieSession.stop();
    this.setNotice("movie session stopped");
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
    a.download = `${this.romName.replace(/\.(nes|sfc|smc|z64|n64|v64)$/i, "")}.${nes ? "fm2" : "tsm"}`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  /** Our own format announces itself; everything else is tried as FM2. */
  importMovie(text: string): void {
    if (text.startsWith("tsm ")) this.playMovie(importTsm(text).movie);
    else this.playMovie(importFm2(text));
  }

  /** Show the finished picture. */
  private present(): void {
    if (!this.machine) return;
    // Some machines change output size at runtime (N64 VI mode switch);
    // configure() is a no-op when the dimensions already match.
    this.video.configure(this.machine.screenWidth, this.machine.screenHeight, this.machine.displayAspect);
    this.video.present(this.machine.framebuffer);
  }

  /**
   * Called by the browser before each screen refresh. Decides how many frames
   * to emulate, runs them, and shows the last one.
   */
  private loop(timeMs: number): void {
    this.rafId = requestAnimationFrame(this.loop);
    // Gamepads are polled, not evented — refresh once per display tick.
    this.input.pollGamepads();
    if (!this.machine || this.state !== "running") {
      // Paused time must not dilute the next reading.
      this.fpsWindowStart = timeMs;
      this.frameCounter = 0;
      this.workMs = 0;
      return;
    }

    const workStart = performance.now();
    let ran = 0;
    if (this.audio.running && this.speed === 1) {
      // Audio-paced with hysteresis: 1 frame per tick inside the band,
      // 2 when the buffer runs low (incl. initial fill), 0 when over-
      // full (e.g. a 120 Hz display ticking twice per NES frame).
      const buffered = this.audio.bufferedSeconds();
      const low = AUDIO_LOW + this.frameAllowance;
      const frames = buffered < low ? 2 : buffered > low + AUDIO_BAND ? 0 : 1;
      for (let i = 0; i < frames; i++) {
        this.runOneFrame(true);
        ran++;
      }
    } else {
      // Time-paced fallback (no audio yet, or fast-forward).
      if (this.lastTime === 0) this.lastTime = timeMs;
      this.timeDebt += (timeMs - this.lastTime) * this.speed;
      this.lastTime = timeMs;
      const msPerFrame = 1000 / this.machine.nominalFps();
      const cap = msPerFrame * MAX_FRAMES_PER_TICK * this.speed;
      if (this.timeDebt > cap) this.timeDebt = cap;
      while (this.timeDebt >= msPerFrame) {
        this.timeDebt -= msPerFrame;
        // In fast-forward only the final frame's audio gets pushed —
        // pitch stays right, the surplus is simply skipped.
        this.runOneFrame(this.timeDebt < msPerFrame);
        ran++;
      }
    }
    this.workMs += performance.now() - workStart;
    if (ran > 0) this.present();

    // FPS meter (emulated frames per wall second).
    if (timeMs - this.fpsWindowStart >= 1000) {
      this.fps = Math.round(
        (this.frameCounter * 1000) / (timeMs - this.fpsWindowStart),
      );
      this.frameMs = this.frameCounter ? this.workMs / this.frameCounter : 0;
      this.frameCounter = 0;
      this.workMs = 0;
      this.fpsWindowStart = timeMs;
      this.onChange();
    }
  }
}
