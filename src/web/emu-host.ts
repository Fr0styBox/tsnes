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
 * The NES and SNES run right here, inside the display tick. The N64 runs in
 * a worker (n64-server.ts says why and how), so for it the loop only ORDERS
 * frames, and they come back when they are done. The pacing is the same;
 * frames on order count as audio that is already there. Two may be on order
 * at a time, so that the worker can go straight on to the next one after a
 * slow frame. With plugins it is one: they expect the console to stand still
 * while they look at it, and their input to be in the very next frame.
 *
 * The GameCube also runs in a worker, but draws in another one, straight to
 * the screen (gamecube/remote-gamecube.ts). So its frames have no reason to
 * wait for the display's tick. Each is ordered at the moment when the sound
 * needs it: see orderPunctually(). Less sound has to be waiting that way, so
 * one hears and sees earlier what one does.
 */

import { createMachine, romSystem } from "../cores/factory";
import { type Feature, type Machine, type MachineHandle, type Player, PLAYERS, PORTS } from "../cores/machine";
import { describeHardware, type HardwareChoice, parseHardware } from "../cores/n64/library";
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
import { download } from "./download";
import { DEFAULT_BINDINGS, Input, restoreBindings, type AllBindings } from "./input";
import type { FrameReply } from "./n64-server";
import type { DiscSource } from "./gamecube/disc-file";
import type { DiscInfo } from "./gamecube/discs";
import { RemoteGameCube } from "./gamecube/remote-gamecube";
import { InputOverrides, type PluginHostBridge } from "./plugins/api";
import { RemoteN64, WorkerFailure } from "./remote-n64";
import { Rumble } from "./rumble";
import { GAMECUBE_SETTINGS, sha256Hex, Storage } from "./storage";
import { Video } from "./video";
import { type FilterId, isFilterId } from "./filters";

// Frame rate comes from the machine (Machine.nominalFps): 60.0988 for
// NES/SNES, 60 or in European games 50 for the N64.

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
/** With punctual frames (GameCube), the least that is waiting. The audio
 *  thread doesn't start before it has 40 ms, so below that, it and the game
 *  would wait for each other forever. */
const PUNCTUAL_LOW = 0.05;
/** Longest frame to allow for: a bigger buffer means later sound. */
const MAX_FRAME_ALLOWANCE = 0.1;
/** How fast a slow frame is forgotten: halves in ~140 frames. */
const ALLOWANCE_DECAY = 0.995;
/** Most emulated frames per rAF tick (spiral-of-death guard). */
const MAX_FRAMES_PER_TICK = 5;

/** The part of a worker's answer that is used here. */
type FrameDone = Pick<FrameReply, "ms" | "sound"> & { busy: number };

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
  private remote: RemoteN64 | RemoteGameCube | null = null;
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
  /** N64: what the player chose for this game (hardware.tsx). */
  hardware: HardwareChoice = {};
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
  /** ... or its disc, to start it again. */
  private disc: { source: DiscSource; info: DiscInfo } | null = null;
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
  /** For the next frame that has to be punctual. */
  private alarm: ReturnType<typeof setTimeout> | undefined;
  /** GameCube: what it's doing before the game can start, and how to stop it. */
  starting = "";
  private stopStarting: (() => void) | null = null;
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
    if (isFilterId(s.filter)) this.applyFilter(s.filter);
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
      filter: this.video.filter,
      fastMode: this.fastMode,
    });
  }

  setFastMode(on: boolean): void {
    this.fastMode = on;
    this.persistSettings();
    this.onChange();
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

  get machine(): MachineHandle | null {
    return this.remote ?? this.local;
  }

  /** Is there a game, and can its console do this? */
  can(feature: Feature): boolean {
    return !!this.machine && !this.machine.lacks?.has(feature);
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
    return machine;
  }

  /** Make `machine` the one that is running. */
  private install(machine: Machine | RemoteN64 | RemoteGameCube): void {
    this.remote?.stop();
    this.remote = this.local = null;
    // A worker that was stopped while measuring never answers. The new
    // machine must not wait for that.
    this.measured = null;
    this.speedReport = "";
    if (machine instanceof RemoteN64 || machine instanceof RemoteGameCube) {
      this.remote = machine;
      machine.onFrame = (frame: FrameDone) => this.frameDone(frame);
      machine.onCrash = (message) => this.crashed(message);
      if (machine instanceof RemoteGameCube) machine.onSaved = () => void this.saved(machine);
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
    this.cancelStart();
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

    this.romBytes = bytes;
    this.disc = null;
    this.begin(machine, name, hash, hardware);
    if (this.rememberSession) void Storage.saveSetting("lastRom", { name, bytes });
  }

  /**
   * Start a GameCube game. Its disc is never loaded as a whole: `source` is
   * the file, or a copy that is kept in the browser (gamecube/discs.ts).
   * Returns false if cancelStart() was called before it was ready.
   */
  async loadDisc(source: DiscSource, info: DiscInfo): Promise<boolean> {
    void this.audio.init().then(() => this.connectAudio());
    this.cancelStart();
    let cancelled = false;
    this.stopStarting = () => (cancelled = true);
    await this.flushBattery();
    // Two machines at once would be too much for a phone, and the start takes
    // some seconds.
    if (this.state === "running") this.togglePause();
    // The new game draws on a canvas that stays hidden until it's ready. The
    // last game is still there meanwhile, in case the player cancels.
    const canvas = this.video.createForeign();
    let machine: RemoteGameCube;
    try {
      machine = await RemoteGameCube.start(
        source, canvas,
        (text) => {
          this.starting = text;
          this.onChange();
        },
        (stop) => {
          this.stopStarting = () => {
            cancelled = true;
            stop();
          };
          if (cancelled) stop(); // while the save was being written
        },
      );
    } catch (e) {
      canvas.remove();
      if (cancelled) return false;
      this.starting = "";
      throw e;
    }
    this.starting = "";
    this.stopStarting = null;
    this.romBytes = null;
    this.disc = { source, info };
    this.begin(machine, info.title, machine.hash, {}, canvas);
    if (this.rememberSession) {
      // A page can't open a picked file again by itself on the next visit. So
      // there is only something to continue if the disc is kept here.
      const kept = typeof source === "object" && "kept" in source;
      void Storage.saveSetting("lastRom", kept ? { name: info.title, disc: info } : null);
    }
    if (machine.warning) this.setNotice(machine.warning, 15_000);
    return true;
  }

  /** Stop getting a GameCube game ready. */
  cancelStart(): void {
    this.stopStarting?.();
    this.stopStarting = null;
    this.starting = "";
  }

  /** How the GameCube's pictures are doing. They don't pass through here. */
  get drawingReport(): string {
    return this.remote instanceof RemoteGameCube ? this.remote.drawingReport : "";
  }

  /** The machine is ready: put it in the place of the last one. */
  private begin(
    machine: Machine | RemoteN64 | RemoteGameCube, name: string, hash: string, hardware: HardwareChoice, canvas: HTMLCanvasElement | null = null,
  ): void {
    // Once more, for anything the last one saved while this one was being built.
    void this.flushBattery();
    this.install(machine);
    this.savesKept = true;
    this.input.setSystem(machine.system);
    this.video.showForeign(canvas, machine.displayAspect);
    if (!canvas) this.video.configure(machine.screenWidth, machine.screenHeight, machine.displayAspect);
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
    // (An N64 game may turn out to save to a Controller Pak at any time. The
    // GameCube says so when a game has saved, and needs no timer: see saved().)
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
    if (!battery || !this.romHash || !this.savesKept) return;
    if (this.remote && battery === this.stored) return;
    this.stored = battery;
    await Storage.saveBattery(batteryKey(this.romHash, this.hardware), battery);
  }

  /** A GameCube game has saved. That doesn't happen often, so it's stored at
   *  once. */
  private async saved({ settings }: RemoteGameCube): Promise<void> {
    this.onChange();
    if (settings) await Storage.saveSetting(GAMECUBE_SETTINGS, settings);
    await this.flushBattery();
  }

  /** The GameCube's memory card, and the game that's running. */
  get memoryCard(): { card: Uint8Array; gameId: string } | null {
    return this.remote instanceof RemoteGameCube ? this.remote : null;
  }

  /** Use another memory card for this game from now on, and start it anew:
   *  games don't expect that somebody writes to a card but themselves. */
  async replaceCard(card: Uint8Array): Promise<void> {
    const { disc } = this;
    if (!disc || !this.memoryCard) return;
    if (this.state === "running") this.togglePause();
    this.savesKept = false; // or what the game does now would overwrite it
    await Storage.saveBattery(batteryKey(this.romHash, this.hardware), card);
    await this.loadDisc(disc.source, disc.info);
  }

  /** Give this game other save hardware or paks from now on, and start it
   *  anew: games look only once, when they start, at what there is. */
  async setHardware(hardware: HardwareChoice): Promise<void> {
    if (!this.romBytes || this.movieSession.mode !== "idle") return;
    // Before the setting changes, for the old kind of save memory.
    await this.flushBattery();
    await Storage.saveSetting(`hardware:${this.romHash}`, hardware);
    await this.loadRom(this.romBytes, this.romName);
  }

  // ---- continue where you left off (phone UI) --------------------------------

  /** Phones discard background tabs at will. When set, keep the ROM and
   *  a running snapshot (state slot 0) so the session can be continued. */
  rememberSession = false;

  private async snapshotSession(): Promise<void> {
    if (!this.rememberSession || !this.machine || !this.can("states") || this.movieSession.mode !== "idle") return;
    if (!this.savesKept) return; // states contain save memory, too
    const { romHash } = this;
    await Storage.saveState(romHash, 0, await this.machine.saveState());
  }

  /** Name of the ROM that continueSession() would load. */
  async lastSession(): Promise<string | null> {
    return (await Storage.loadSetting<{ name: string } | null>("lastRom"))?.name ?? null;
  }

  async continueSession(): Promise<void> {
    const rom = await Storage.loadSetting<{ name: string; bytes: Uint8Array } | { name: string; disc: DiscInfo } | null>("lastRom");
    if (!rom) return;
    // (Without states, a GameCube game starts from the beginning.)
    if ("disc" in rom) {
      await this.loadDisc({ kept: rom.disc.key }, rom.disc);
      return;
    }
    const state = await Storage.loadState(await sha256Hex(rom.bytes), 0);
    await this.loadRom(rom.bytes, rom.name);
    if (!state) return;
    try {
      await this.machine!.loadState(state);
    } catch {
      // Saved by an older version of the emulator: start from power-on.
      await this.loadRom(rom.bytes, rom.name);
    }
  }

  // ---- savestates ------------------------------------------------------------

  async saveStateSlot(slot: number): Promise<void> {
    if (!this.machine || !this.can("states")) return;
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
    if (!this.machine || !this.can("states")) return;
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
    this.restartPacing();
    this.present();
  }

  /** Download the current state as a file (cross-browser archival). */
  async exportState(): Promise<void> {
    if (!this.machine) return;
    download(await this.machine.saveState(), `${this.romName.replace(/\.(nes|sfc|smc|z64|n64|v64)$/i, "")}.tsnes-state`);
  }

  async importState(bytes: Uint8Array): Promise<void> {
    if (!this.machine) return;
    await this.enterState(bytes);
    this.setNotice("state imported");
  }

  private setNotice(text: string, ms = 2500): void {
    this.notice = text;
    this.onChange();
    setTimeout(() => {
      if (this.notice === text) {
        this.notice = "";
        this.onChange();
      }
    }, ms);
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
    clearTimeout(this.alarm);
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
    const machine = this.remote instanceof RemoteGameCube ? null : (this.remote ?? this.local);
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

    pads.forEach((word, player) => machine.setButtons(player, word, this.input.pollMore(player as Player)));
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
    const remote = this.remote!;
    const sound = show && this.audio.running;
    if (remote instanceof RemoteGameCube) {
      // When this frame should start: when the sound that is waiting has gone
      // down to its target. That's about now, but pictures follow it exactly.
      const early = this.audioPaced ? this.audioLevel() - this.audioTarget : 0;
      const steady = this.state === "running" && this.speed === 1;
      this.prepareFrame();
      remote.order({ sound, began: steady ? performance.now() + 1000 * early : null });
      return;
    }
    this.prepareFrame();
    remote.order({ sound, picture: show, skip: this.picturesToSkip(), watched: this.pluginsActive() });
  }

  /**
   * For a console whose pictures don't come to the page: order a frame when
   * the sound that is waiting has gone down to its target, to the
   * millisecond, and set an alarm for the next one. If the last frame isn't
   * done by then, the worker gets one more, so that it can go straight on.
   */
  private orderPunctually(): void {
    clearTimeout(this.alarm);
    const most = this.pluginsActive() ? 1 : 2;
    while (this.remote!.inFlight < most) {
      const early = this.audioLevel() - this.audioTarget;
      if (early > 0) {
        this.alarm = setTimeout(() => this.keepGoing(), 1000 * early);
        return;
      }
      this.orderFrame(true);
    }
  }

  /** Order what is due now, without waiting for the next display tick. (Unless
   *  there are no ticks: the browser stops them while the page is hidden.) */
  private keepGoing(): void {
    if (this.state !== "running" || this.measuring || !this.remote) return;
    const ticking = performance.now() - this.lastTick < 100;
    if (this.punctual) {
      if (ticking) this.orderPunctually();
      return;
    }
    if (ticking && this.due === 0 && this.audioPaced && this.audioLevel() < this.audioTarget) this.due = 1;
    this.orderDueFrames();
  }

  /** Is orderPunctually() in charge? Without sound to go by, and in
   *  fast-forward, frames are ordered on the display's tick as for the N64. */
  private get punctual(): boolean {
    return this.remote instanceof RemoteGameCube && this.audioPaced;
  }

  /** The worker has finished a frame. Until something new is ordered, the
   *  console stands still. */
  private frameDone(frame: FrameDone): void {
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
    this.keepGoing();
  }

  private crashed(message: string): void {
    const text = `the ${this.remote instanceof RemoteGameCube ? "GameCube" : "N64"} stopped: ${message}`;
    console.error(text);
    if (this.state === "running") this.togglePause();
    this.setNotice(text, 15_000);
  }

  // ---- TAS ---------------------------------------------------------------------

  /** Begin recording from a clean power-on (the FM2 anchor convention:
   *  no battery restore — replays must not depend on prior saves). */
  startRecording(): void {
    if (!this.romBytes) return;
    this.powerCycle(this.hardware);
    this.tasSlots.clear();
    const { hardware } = this.machine!;
    this.movieSession.startRecording({
      romFilename: this.romName,
      romChecksumMd5: fm2Checksum(this.romBytes),
      hardware: hardware && describeHardware(hardware),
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
    if (this.remote instanceof RemoteN64) {
      void this.remote.powerOn(null, null, hardware).catch((e) => this.crashed(String(e)));
    } else {
      this.local = createMachine(this.romBytes!, this.romName, hardware);
      this.connectAudio();
    }
  }

  /**
   * Replay from power-on: a fresh console, given the same input frame by
   * frame, does the same thing again. On the N64 it needs the same save
   * memory and paks, too; the movie says which.
   */
  playMovie(movie: Movie): void {
    if (!this.romBytes) return;
    this.powerCycle(parseHardware(movie.meta.hardware ?? "") ?? this.hardware);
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
    a.download = `${this.romName.replace(/\.(nes|sfc|smc|z64|n64|v64)$/i, "")}.${nes ? "fm2" : "tsm"}`;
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
    if (this.remote instanceof RemoteN64) this.remote.latestPicture();
    this.show();
  }

  private show(): void {
    const { framebuffer } = this.machine ?? {};
    if (!this.machine || !framebuffer) return;
    // Some machines change output size at runtime (N64 VI mode switch);
    // configure() is a no-op when the dimensions already match.
    this.video.configure(this.machine.screenWidth, this.machine.screenHeight, this.machine.displayAspect);
    this.video.present(framebuffer);
  }

  /** Is sound setting the pace? */
  private get audioPaced(): boolean {
    return this.audio.running && this.speed === 1;
  }

  /** So much should be waiting when the next frame starts. */
  private get audioTarget(): number {
    const target = AUDIO_LOW + this.frameAllowance;
    return this.remote instanceof RemoteGameCube ? Math.max(target, PUNCTUAL_LOW) : target;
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
      const low = this.audioTarget;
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

    if (this.punctual) {
      // The alarm does the work. This is for the start, and after a delay.
      this.due = 0;
      this.orderPunctually();
      this.updateMeters(timeMs);
      return;
    }
    const frames = this.framesForTick(timeMs);
    if (this.remote) {
      if (this.remote instanceof RemoteN64 && this.remote.nextPicture()) this.show();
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

    this.updateMeters(timeMs);
  }

  /** Frames per second and so on, once a second. */
  private updateMeters(timeMs: number): void {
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
