/**
 * Canvas presenter: blits a machine's ABGR framebuffer.
 *
 * Cores write 32-bit ABGR pixels (little-endian RGBA bytes), which is
 * exactly ImageData's memory layout — presenting a frame is a single
 * typed-array copy + putImageData, no per-pixel work. CSS handles all
 * scaling (image-rendering: pixelated keeps it crisp).
 *
 * With a picture filter on (filters.ts), the same pixels go to a WebGL
 * canvas instead. A canvas can never switch between 2D and WebGL, so
 * that is a second element, shown in the first one's place.
 *
 * The GameCube draws by itself, in a worker, and needs a new canvas each time
 * it's switched on: one that was handed to a worker can't be had back. So
 * that is a third kind, which takes the place of the other two.
 */

import { type FilterId, FilterRenderer } from "./filters";

export class Video {
  private ctx: CanvasRenderingContext2D;
  private image: ImageData | null = null;
  private pixels: Uint32Array | null = null;
  private width = 256;
  private height = 240;
  /** Crop overscan rows (top/bottom 8px) — NES-shaped screens only. */
  overscan = true;

  private aspect = 0;
  /** The active filter; "off" is the plain 2D path. */
  filter: FilterId = "off";
  private glCanvas: HTMLCanvasElement | null = null;
  private renderer: FilterRenderer | null = null;
  private contextLost = false;
  /** A canvas that a console draws on by itself. */
  private foreign: HTMLCanvasElement | null = null;

  constructor(private canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext("2d", { alpha: false })!;
    this.configure(256, 240);
  }

  /** Sizes the canvas to a machine's output. Called on ROM load and
   *  before every present (machines like the N64 change VI modes at
   *  runtime) — hence the cheap same-size early-out. `aspect` is the
   *  shape to show it in, if not that of its pixel grid. */
  configure(width: number, height: number, aspect = 0): void {
    if (width === this.width && height === this.height && aspect === this.aspect && this.image) return;
    this.width = width;
    this.height = height;
    this.aspect = aspect;
    this.image = new ImageData(width, height);
    this.pixels = new Uint32Array(this.image.data.buffer);
    this.applySize();
  }

  private cropRows(): number {
    // Overscan crop is an NTSC-CRT affordance for the NES's 240 lines;
    // other systems already fit (SNES outputs 224, and the N64's
    // 320x240 games composed for the full raster).
    return this.overscan && this.width === 256 && this.height === 240 ? 8 : 0;
  }

  private applySize(): void {
    this.canvas.width = this.width;
    this.canvas.height = this.height - 2 * this.cropRows();
    const ratio = this.aspect ? `${this.aspect}` : `${this.canvas.width} / ${this.canvas.height}`;
    this.canvas.style.aspectRatio = ratio;
    if (this.glCanvas) this.glCanvas.style.aspectRatio = ratio;
  }

  setOverscan(on: boolean): void {
    this.overscan = on;
    this.applySize();
    this.draw(); // resizing a canvas clears it
  }

  /** Switches filter and redraws the current frame, so it works while
   *  paused. Throws, leaving filters off, if the GPU can't do it. */
  setFilter(filter: FilterId): void {
    this.filter = "off";
    try {
      if (filter !== "off") {
        this.createRenderer();
        if (!this.contextLost) this.renderer!.prepare(filter);
        this.filter = filter;
      }
    } finally {
      this.showActiveCanvas();
    }
  }

  /** A canvas for a console that draws by itself. It isn't visible before
   *  showForeign(). What the console draws appears wherever this element is,
   *  so nobody has to copy the picture. */
  createForeign(): HTMLCanvasElement {
    const canvas = document.createElement("canvas");
    canvas.className = `${this.canvas.className} smooth`;
    canvas.style.display = "none";
    this.canvas.before(canvas);
    return canvas;
  }

  /** Show such a canvas instead of our own; null: ours again. The one before
   *  is thrown away. */
  showForeign(canvas: HTMLCanvasElement | null, aspect = 0): void {
    if (this.foreign !== canvas) this.foreign?.remove();
    this.foreign = canvas;
    if (canvas) {
      canvas.style.aspectRatio = `${aspect}`;
      canvas.style.display = "";
    }
    this.showActiveCanvas();
  }

  private createRenderer(): void {
    if (this.renderer) return;
    const gl = document.createElement("canvas");
    this.renderer = FilterRenderer.create(gl);
    if (!this.renderer) throw new Error("filters need WebGL2, which this browser has off");
    this.glCanvas = gl;
    // Same classes, so the page's layout rules apply to either canvas.
    gl.className = this.canvas.className;
    gl.style.aspectRatio = this.canvas.style.aspectRatio;
    gl.style.display = "none";
    // Before, not after: the menus that follow must stay on top.
    this.canvas.before(gl);

    // Phones may take the GPU away from background tabs. Show the plain
    // picture until it comes back (preventDefault asks for it back).
    gl.addEventListener("webglcontextlost", (e) => {
      e.preventDefault();
      this.contextLost = true;
      this.showActiveCanvas();
    });
    gl.addEventListener("webglcontextrestored", () => {
      this.contextLost = false;
      this.renderer!.init();
      this.showActiveCanvas();
    });

    // One canvas pixel per display pixel, whatever the layout does.
    const observer = new ResizeObserver(([entry]) => {
      const exact = entry.devicePixelContentBoxSize?.[0];
      if (exact) this.resizeGl(exact.inlineSize, exact.blockSize);
      else this.measureGl();
    });
    try {
      observer.observe(gl, { box: "device-pixel-content-box" });
    } catch {
      observer.observe(gl); // Safari
    }
  }

  private measureGl(): void {
    const box = this.glCanvas!.getBoundingClientRect();
    this.resizeGl(
      Math.round(box.width * devicePixelRatio),
      Math.round(box.height * devicePixelRatio),
    );
  }

  private resizeGl(width: number, height: number): void {
    const gl = this.glCanvas!;
    // Hidden canvases measure 0.
    if (!width || !height || (gl.width === width && gl.height === height)) return;
    gl.width = width;
    gl.height = height;
    this.draw();
  }

  private get filtering(): boolean {
    return this.filter !== "off" && !this.contextLost;
  }

  private showActiveCanvas(): void {
    this.canvas.style.display = this.filtering || this.foreign ? "none" : "";
    if (this.glCanvas) {
      const visible = this.filtering && !this.foreign;
      this.glCanvas.style.display = visible ? "" : "none";
      if (visible) this.measureGl();
    }
    this.draw();
  }

  present(framebuffer: Uint32Array): void {
    if (!this.pixels) return;
    this.pixels.set(framebuffer);
    this.draw();
  }

  /** Shows the frame held in `image`. */
  private draw(): void {
    if (!this.image) return;
    const crop = this.cropRows();
    if (this.filter !== "off" && this.filtering) {
      const rows = this.height - 2 * crop;
      this.renderer!.draw(this.filter, this.image.data, this.width, crop, rows);
    } else {
      this.ctx.putImageData(this.image, 0, -crop);
    }
  }
}
