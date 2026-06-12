/**
 * Canvas presenter: blits the core's 256x240 ABGR framebuffer.
 *
 * The PPU writes 32-bit ABGR pixels (little-endian RGBA bytes), which is
 * exactly ImageData's memory layout — so presenting a frame is a single
 * typed-array copy + putImageData, no per-pixel work. CSS handles all
 * scaling (image-rendering: pixelated keeps it crisp).
 */

import { SCREEN_H, SCREEN_W } from "../core/ppu/ppu";

export class Video {
  private ctx: CanvasRenderingContext2D;
  private image: ImageData;
  private pixels: Uint32Array;
  /** Crop the overscan rows (top/bottom 8px) that CRTs never showed. */
  overscan = true;

  constructor(private canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext("2d", { alpha: false })!;
    this.image = new ImageData(SCREEN_W, SCREEN_H);
    this.pixels = new Uint32Array(this.image.data.buffer);
    this.applySize();
  }

  private applySize(): void {
    this.canvas.width = SCREEN_W;
    this.canvas.height = this.overscan ? SCREEN_H - 16 : SCREEN_H;
  }

  setOverscan(on: boolean): void {
    this.overscan = on;
    this.applySize();
  }

  present(framebuffer: Uint32Array): void {
    this.pixels.set(framebuffer);
    this.ctx.putImageData(this.image, 0, this.overscan ? -8 : 0);
  }
}
