/**
 * Puts a machine's framebuffer on a canvas.
 *
 * Cores write 32-bit ABGR pixels (RGBA bytes in little-endian order), the same
 * layout that ImageData has in memory. So presenting a frame takes one
 * typed-array copy and a putImageData, without any work per pixel. CSS does all
 * the scaling (image-rendering: pixelated keeps it crisp).
 *
 * With a picture filter on (filters.ts), the same pixels go to a WebGL canvas
 * instead. A canvas can never switch between 2D and WebGL, so that is a second
 * element, shown in the first one's place.
 *
 * The GameCube draws by itself, in a worker, and needs a new canvas each time
 * it's switched on: one that was handed to a worker can't be had back. So that
 * is a third kind, which takes the place of the other two.
 *
 * ゲーム機のフレームバッファを canvas に表示する。
 *
 * コアが書き込むのは 32 ビットの ABGR ピクセル（リトルエンディアンなので、
 * バイト順では RGBA）で、メモリ上の並びは ImageData と同じ。そのため、1
 * フレームの表示は型付き配列のコピー 1 回と putImageData だけで済み、ピクセル
 * ごとの処理は要らない。拡大縮小はすべて CSS に任せる（image-rendering:
 * pixelated を指定すると、輪郭がくっきりしたまま拡大される）。
 *
 * 映像フィルタ（filters.ts）がオンのときは、同じピクセルを WebGL の canvas に
 * 渡す。1 つの canvas で 2D と WebGL を切り替えることはできないので、2 つ目の
 * 要素を作り、1 つ目の代わりに表示する。
 *
 * ゲームキューブはワーカーの中で自分で描画し、電源を入れるたびに新しい canvas
 * を必要とする。一度ワーカーに渡した canvas は取り戻せないため。これが 3 つ目の
 * 種類で、ほかの 2 つの代わりに表示する。
 */

import { type FilterId, FilterRenderer } from "./filters";
import type { PictureArea } from "./plugins/overlay";

/** Tells how many pixels of the display a canvas covers, now and whenever the layout changes.
 *  With as many pixels of its own, nothing has to be enlarged.
 *  canvas がディスプレイの何ピクセルを占めているかを、最初と、レイアウトが変わるたびに
 *  知らせる。canvas 自身のピクセル数をこれに合わせれば、拡大の必要がなくなる。 */
function watchPixels(canvas: HTMLCanvasElement, changed: (width: number, height: number) => void): void {
  const observer = new ResizeObserver(([entry]) => {
    const exact = entry.devicePixelContentBoxSize?.[0];
    if (exact) changed(exact.inlineSize, exact.blockSize);
    else changed(...pixelsOf(canvas));
  });
  try {
    observer.observe(canvas, { box: "device-pixel-content-box" });
  } catch {
    observer.observe(canvas); // Safari
  }
}
function pixelsOf(canvas: HTMLCanvasElement): [number, number] {
  const box = canvas.getBoundingClientRect();
  return [Math.round(box.width * devicePixelRatio), Math.round(box.height * devicePixelRatio)];
}

/** Rows to leave out at the top, and again at the bottom.
 *  上端で省く行数。下端でも同じ数だけ省く。 */
export function cropRows(overscan: boolean, width: number, height: number): number {
  // Cropping imitates NTSC TVs, which didn't show all of the NES's 240 lines.
  // The other systems fit already: the SNES outputs 224, and the N64's
  // 320x240 games are composed for the full raster.
  // 切り取りは、NES の 240 行すべては映らなかった NTSC テレビの表示に合わせた
  // もの。ほかのゲーム機は最初から収まっている。SNES の出力は 224 行で、N64
  // の 320x240 のゲームは画面全体が見える前提で作られている。
  return overscan && width === 256 && height === 240 ? 8 : 0;
}

export class Video {
  private ctx: CanvasRenderingContext2D;
  private image: ImageData | null = null;
  private pixels: Uint32Array | null = null;
  private width = 256;
  private height = 240;
  /** Crop overscan rows (top/bottom 8px). Only for screens of the NES's size.
   *  オーバースキャンの行（上下 8 ピクセルずつ）を切り取る。NES と同じ大きさの
   *  画面だけが対象。 */
  overscan = true;

  /** For handhelds: the colour between the dots, see Machine.lcdGap.
   *  携帯機用。ドットの間の色。Machine.lcdGap を参照。 */
  lcdGap = 0;

  private aspect = 0;
  /** The active filter; "off" is the plain 2D path.
   *  使用中のフィルタ。"off"なら通常の 2D 描画。 */
  filter: FilterId = "off";
  private glCanvas: HTMLCanvasElement | null = null;
  private renderer: FilterRenderer | null = null;
  private contextLost = false;
  /** A canvas that a console draws on by itself. / ゲーム機が自分で描画する canvas。 */
  private foreign: HTMLCanvasElement | null = null;
  private foreignAspect = 0;
  /** So many pixels of the display it covers. Whoever draws on it may want to know.
   *  それがディスプレイ上で占めるピクセル数と、変わったときの通知先。描画する側が使う。 */
  foreignSize: [number, number] = [0, 0];
  onForeignSize: () => void = () => {};
  /** Another canvas is visible now, or it has another shape.
   *  表示する canvas が変わったか、その形が変わった。 */
  onLayout: () => void = () => {};

  constructor(private canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext("2d", { alpha: false })!;
    this.configure(256, 240);
  }

  /** Sizes the canvas to a machine's output. Called on ROM load and before
   *  every present, because machines like the N64 change VI modes at runtime.
   *  If nothing changed, it returns at once. `aspect` is the shape to show it
   *  in, if not that of its pixel grid.
   *  canvas の大きさをゲーム機の出力に合わせる。ROM の読み込み時と、毎回の表示
   *  の前に呼ばれる。N64 のように、動作中に VI モードを変えるゲーム機がある
   *  ため。何も変わっていなければすぐに戻る。`aspect` は表示するときの縦横比。
   *  ピクセル数の比と違う場合に指定する。 */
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
    return cropRows(this.overscan, this.width, this.height);
  }

  private applySize(): void {
    this.canvas.width = this.width;
    this.canvas.height = this.height - 2 * this.cropRows();
    const ratio = this.aspect ? `${this.aspect}` : `${this.canvas.width} / ${this.canvas.height}`;
    this.canvas.style.aspectRatio = ratio;
    if (this.glCanvas) this.glCanvas.style.aspectRatio = ratio;
    this.onLayout();
  }

  /**
   * Where on the page the picture is. It doesn't always fill its canvas: there
   * may be bars at two sides, from the page's layout on phones (object-fit:
   * contain), or from a filter, which adds its own.
   *
   * 画像がページのどこにあるか。canvas いっぱいに広がっているとは限らない。
   * スマートフォンのレイアウト（object-fit: contain）や、自分で余白を付ける
   * フィルタによって、両側に帯ができることがある。
   */
  pictureBox(): Omit<PictureArea, "columns" | "rows"> {
    const filtered = !this.foreign && this.filtering;
    const shown = this.foreign ?? (filtered ? this.glCanvas! : this.canvas);
    const box = shown.getBoundingClientRect();
    let { width, height } = box;
    if (filtered || getComputedStyle(shown).objectFit === "contain") {
      const ratio = this.foreign ? this.foreignAspect : this.canvas.width / this.canvas.height;
      width = Math.min(box.width, box.height * ratio);
      height = width / ratio;
    }
    return {
      left: box.left + (box.width - width) / 2,
      top: box.top + (box.height - height) / 2,
      width,
      height,
      crop: this.foreign ? 0 : this.cropRows(),
    };
  }

  setOverscan(on: boolean): void {
    this.overscan = on;
    this.applySize();
    this.draw(); // resizing a canvas clears it / canvas は大きさを変えると内容が消える
  }

  /** Switches filter and redraws the current frame, so it works while
   *  paused. Throws, leaving filters off, if the GPU can't do it.
   *  フィルタを切り替え、今のフレームを描き直す。そのため一時停止中でも使える。
   *  GPU が対応していなければ、フィルタをオフにして例外を投げる。 */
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
   *  so nobody has to copy the picture.
   *  自分で描画するゲーム機のための canvas。showForeign()を呼ぶまでは見えない。
   *  ゲーム機が描いたものは、この要素がある場所にそのまま表示されるので、画像を
   *  コピーする必要がない。 */
  createForeign(): HTMLCanvasElement {
    const canvas = document.createElement("canvas");
    canvas.className = `${this.canvas.className} smooth`;
    canvas.style.display = "none";
    this.canvas.before(canvas);
    watchPixels(canvas, (width, height) => {
      if (this.foreign !== canvas || !width || !height) return;
      this.foreignSize = [width, height];
      this.onForeignSize();
    });
    return canvas;
  }

  /** Show such a canvas instead of our own; null: ours again. The one before
   *  is thrown away.
   *  通常の canvas の代わりに、上で作った canvas を表示する。null なら通常の
   *  ものに戻す。それまで表示していた canvas は捨てる。 */
  showForeign(canvas: HTMLCanvasElement | null, aspect = 0): void {
    if (this.foreign !== canvas) this.foreign?.remove();
    this.foreign = canvas;
    this.foreignAspect = aspect;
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
    // クラスを同じにして、ページのレイアウトの規則がどちらの canvas にも効く
    // ようにする。
    gl.className = this.canvas.className;
    gl.style.aspectRatio = this.canvas.style.aspectRatio;
    gl.style.display = "none";
    // Before, not after: the menus that follow must stay on top.
    // 後ではなく前に入れる。この後に続くメニューが、手前に表示されなければなら
    // ないため。
    this.canvas.before(gl);

    // Phones may take the GPU away from background tabs. Show the plain
    // picture until it comes back (preventDefault asks for it back).
    // スマートフォンでは、背後のタブから GPU が取り上げられることがある。戻って
    // くるまでは通常の画像を表示する（preventDefault を呼ぶと、返してほしいと
    // 伝えたことになる）。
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
    // レイアウトがどうなっても、canvas の 1 ピクセルがディスプレイの 1 ピクセル
    // に対応するようにする。
    watchPixels(gl, (width, height) => this.resizeGl(width, height));
  }

  private resizeGl(width: number, height: number): void {
    const gl = this.glCanvas!;
    // Hidden canvases measure 0.
    // 非表示の canvas は大きさが 0 になる。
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
      if (visible) this.resizeGl(...pixelsOf(this.glCanvas));
    }
    this.draw();
    this.onLayout();
  }

  present(framebuffer: Uint32Array): void {
    if (!this.pixels) return;
    this.pixels.set(framebuffer);
    this.draw();
  }

  /** Shows the frame held in `image`. / `image` に入っているフレームを表示する。 */
  private draw(): void {
    if (!this.image) return;
    const crop = this.cropRows();
    if (this.filter !== "off" && this.filtering) {
      const rows = this.height - 2 * crop;
      this.renderer!.draw(this.filter, this.image.data, this.width, crop, rows, this.lcdGap);
    } else {
      this.ctx.putImageData(this.image, 0, -crop);
    }
  }
}
