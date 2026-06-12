/**
 * The emulation host: owns the Nes instance and the real-time loop.
 *
 * The NES outputs 60.0988 frames/second (NTSC), which is *not* the
 * display's refresh rate, so "one emulated frame per rAF" would slowly
 * drift. Until audio lands (M3, which makes the audio buffer the
 * metronome), we pace with a time accumulator: run however many whole
 * frames real time owes us, capped to avoid a spiral of death after a
 * background-tab stall.
 */

import { parseInes, type RomImage } from "../core/cart/ines";
import { Nes } from "../core/nes";
import { Input } from "./input";
import { Video } from "./video";

/** NTSC frame rate: master 21.477272 MHz / (341*262*4/12... the PPU grid)
 *  — canonically 60.0988 Hz. */
export const NTSC_FPS = 60.0988;

export type HostState = "empty" | "running" | "paused";

export class EmuHost {
  nes: Nes | null = null;
  romName = "";
  state: HostState = "empty";
  /** Multiplier for fast-forward (1 = realtime). */
  speed = 1;

  private video: Video;
  private rafId = 0;
  private timeDebt = 0;
  private lastTime = 0;
  private frameCounter = 0;
  private fpsWindowStart = 0;
  fps = 0;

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
    if (!this.rafId) this.rafId = requestAnimationFrame(this.loop);
    this.onChange();
  }

  togglePause(): void {
    if (!this.nes) return;
    this.state = this.state === "paused" ? "running" : "paused";
    this.timeDebt = 0;
    this.lastTime = 0;
    this.onChange();
  }

  reset(): void {
    this.nes?.reset();
  }

  /** Single-step one frame while paused (the TAS workhorse). */
  frameAdvance(): void {
    if (!this.nes) return;
    this.state = "paused";
    this.runOneFrame();
    this.present();
    this.onChange();
  }

  private runOneFrame(): void {
    const nes = this.nes!;
    nes.setButtons(0, this.input.poll(0));
    nes.setButtons(1, this.input.poll(1));
    nes.runFrame();
    this.frameCounter++;
  }

  private present(): void {
    if (this.nes) this.video.present(this.nes.framebuffer);
  }

  private loop(timeMs: number): void {
    this.rafId = requestAnimationFrame(this.loop);
    if (!this.nes || this.state !== "running") return;

    if (this.lastTime === 0) this.lastTime = timeMs;
    this.timeDebt += (timeMs - this.lastTime) * this.speed;
    this.lastTime = timeMs;

    const msPerFrame = 1000 / NTSC_FPS;
    // Cap the catch-up: past ~4 frames of debt (tab was hidden, GC
    // pause...) drop the lost time instead of fast-forwarding through it.
    if (this.timeDebt > msPerFrame * 4) this.timeDebt = msPerFrame * 4;

    let ran = false;
    while (this.timeDebt >= msPerFrame) {
      this.timeDebt -= msPerFrame;
      this.runOneFrame();
      ran = true;
    }
    if (ran) this.present();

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
