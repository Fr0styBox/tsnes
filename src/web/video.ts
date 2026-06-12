/**
 * Canvas presenter: blits a machine's ABGR framebuffer.
 *
 * Cores write 32-bit ABGR pixels (little-endian RGBA bytes), which is
 * exactly ImageData's memory layout — presenting a frame is a single
 * typed-array copy + putImageData, no per-pixel work. CSS handles all
 * scaling (image-rendering: pixelated keeps it crisp).
 */

export class Video {
  private ctx: CanvasRenderingContext2D;
  private image: ImageData | null = null;
  private pixels: Uint32Array | null = null;
  private width = 256;
  private height = 240;
  /** Crop overscan rows (top/bottom 8px) — NES-shaped screens only. */
  overscan = true;

  constructor(private canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext("2d", { alpha: false })!;
    this.configure(256, 240);
  }

  /** Called when a machine (re)loads — sizes the canvas to its output. */
  configure(width: number, height: number): void {
    this.width = width;
    this.height = height;
    this.image = new ImageData(width, height);
    this.pixels = new Uint32Array(this.image.data.buffer);
    this.applySize();
  }

  private cropRows(): number {
    // Overscan crop is an NTSC-CRT affordance for the NES's 240 lines;
    // other systems (SNES outputs 224) already fit.
    return this.overscan && this.height === 240 ? 8 : 0;
  }

  private applySize(): void {
    this.canvas.width = this.width;
    this.canvas.height = this.height - 2 * this.cropRows();
    this.canvas.style.aspectRatio = `${this.canvas.width} / ${this.canvas.height}`;
  }

  setOverscan(on: boolean): void {
    this.overscan = on;
    this.applySize();
  }

  present(framebuffer: Uint32Array): void {
    if (!this.image || !this.pixels) return;
    this.pixels.set(framebuffer);
    this.ctx.putImageData(this.image, 0, -this.cropRows());
  }
}
