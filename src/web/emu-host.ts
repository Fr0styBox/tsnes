/**
 * The emulation host: owns the Nes instance and the real-time loop.
 *
 * == Pacing ==
 *
 * The NES produces 60.0988 video frames/s and 1789773 audio cycles/s;
 * the display refreshes at 60/120/144 Hz and the audio device consumes
 * at exactly its own crystal's idea of 48 kHz. You can't be locked to
 * both. Audio wins: a skipped video frame is invisible, an audio
 * underrun is a crackle. So the loop runs emulated frames until the
 * audio buffer holds a target lead (~60 ms), every rAF tick. The buffer
 * level IS the clock — drift simply never accumulates ("dynamic rate
 * control" by construction).
 *
 * Before audio is unlocked (autoplay policy: it needs a user gesture)
 * — or during fast-forward, where we deliberately outrun the speaker —
 * a plain time accumulator paces us instead.
 */

import { parseInes, type RomImage } from "../core/cart/ines";
import { Nes } from "../core/nes";
import { AudioPlayer } from "./audio";
import { Input } from "./input";
import { Video } from "./video";

/** NTSC frame rate (the PPU grid: 341x262 dots at 21.477272/4 MHz). */
export const NTSC_FPS = 60.0988;

/** Audio lead the loop tries to hold, in seconds. */
const AUDIO_TARGET = 0.06;
/** Most emulated frames per rAF tick (spiral-of-death guard). */
const MAX_FRAMES_PER_TICK = 5;

export type HostState = "empty" | "running" | "paused";

export class EmuHost {
  nes: Nes | null = null;
  romName = "";
  state: HostState = "empty";
  /** Multiplier for fast-forward (1 = realtime). */
  speed = 1;

  readonly audio = new AudioPlayer();
  private video: Video;
  private rafId = 0;
  private timeDebt = 0;
  private lastTime = 0;
  private frameCounter = 0;
  private fpsWindowStart = 0;
  fps = 0;

  private drainBuf = new Float32Array(16384);

  /** UI change notification (Preact re-render hook). */
  onChange: () => void = () => {};

  constructor(
    canvas: HTMLCanvasElement,
    readonly input: Input,
  ) {
    this.video = new Video(canvas);
    this.loop = this.loop.bind(this);
  }

  loadRom(bytes: Uint8Array, name: string): void {
    const rom: RomImage = parseInes(bytes);
    this.nes = new Nes(rom);
    this.romName = name;
    this.state = "running";
    this.timeDebt = 0;
    this.lastTime = 0;
    // ROM loading is always a user gesture → safe moment to unlock audio.
    void this.audio.init().then(() => {
      this.nes?.apu.setSampleRate(this.audio.sampleRate);
    });
    if (this.audio.ready) this.nes.apu.setSampleRate(this.audio.sampleRate);
    if (!this.rafId) this.rafId = requestAnimationFrame(this.loop);
    this.onChange();
  }

  togglePause(): void {
    if (!this.nes) return;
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
    this.nes?.reset();
  }

  /** Single-step one frame while paused (the TAS workhorse). */
  frameAdvance(): void {
    if (!this.nes) return;
    this.state = "paused";
    this.runOneFrame(true);
    this.present();
    this.onChange();
  }

  private runOneFrame(pushAudio: boolean): void {
    const nes = this.nes!;
    nes.setButtons(0, this.input.poll(0));
    nes.setButtons(1, this.input.poll(1));
    nes.runFrame();
    this.frameCounter++;
    const n = nes.apu.drainSamples(this.drainBuf);
    if (pushAudio && this.audio.ready) this.audio.push(this.drainBuf, n);
  }

  private present(): void {
    if (this.nes) this.video.present(this.nes.framebuffer);
  }

  private loop(timeMs: number): void {
    this.rafId = requestAnimationFrame(this.loop);
    if (!this.nes || this.state !== "running") return;

    let ran = 0;
    if (this.audio.ready && this.speed === 1) {
      // Audio-paced: top the buffer up to the target lead.
      while (
        this.audio.bufferedSeconds() < AUDIO_TARGET &&
        ran < MAX_FRAMES_PER_TICK
      ) {
        this.runOneFrame(true);
        ran++;
      }
    } else {
      // Time-paced fallback (no audio yet, or fast-forward).
      if (this.lastTime === 0) this.lastTime = timeMs;
      this.timeDebt += (timeMs - this.lastTime) * this.speed;
      this.lastTime = timeMs;
      const msPerFrame = 1000 / NTSC_FPS;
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
    if (ran > 0) this.present();

    // FPS meter (emulated frames per wall second).
    if (timeMs - this.fpsWindowStart >= 1000) {
      this.fps = Math.round(
        (this.frameCounter * 1000) / (timeMs - this.fpsWindowStart),
      );
      this.frameCounter = 0;
      this.fpsWindowStart = timeMs;
      this.onChange();
    }
  }
}
