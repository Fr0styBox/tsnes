/**
 * What plugins draw over the game (`onDraw` in plugins/tsnes.ts).
 *
 * Every plugin that draws gets a transparent canvas of its own, so that they
 * can't erase each other's work. These lie exactly over the picture, whichever
 * canvas shows that: see video.ts. They have as many pixels as the display has
 * there, but a transform makes the game's pixels the unit to draw with. So a box
 * around a sprite uses the game's own numbers, and text is still sharp.
 *
 * プラグインがゲームの上に描くもの（plugins/tsnes.ts の `onDraw`）。
 *
 * 描画するプラグインには、それぞれ専用の透明な canvas を用意する。こうすれば、
 * 互いの絵を消してしまうことがない。canvas はゲームの画像にぴったり重ねる。画像
 * を表示している canvas がどれかは、場合によって違う（video.ts を参照）。
 * ピクセル数はディスプレイに合わせるが、座標変換によって、描くときの単位はゲーム
 * の 1 ピクセルになる。そのため、スプライトを囲む枠はゲームの持つ数値のままで描
 * け、文字もくっきり見える。
 */

/** Where the game's picture is on the page. / ゲームの画像がページのどこにあるか。 */
export interface PictureArea {
  /** In CSS pixels, from the top left corner of the window.
   *  ウィンドウの左上からの位置と大きさ。CSS ピクセル単位。 */
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  /** The size of the whole picture, in the game's pixels.
   *  画像全体の大きさ。ゲームのピクセル単位。 */
  readonly columns: number;
  readonly rows: number;
  /** How many of the rows are cut off, at the top and again at the bottom.
   *  上下それぞれで切り取られている行数。 */
  readonly crop: number;
}

export class Layer {
  private readonly canvas = document.createElement("canvas");
  private readonly g = this.canvas.getContext("2d")!;

  /** `container` lies over the game and what surrounds it.
   *  `container` は、ゲームの画像とその周囲の上に重なっている要素。 */
  constructor(private readonly container: HTMLElement) {
    container.append(this.canvas);
  }

  /** Move it to where the picture is now, and empty it.
   *  画像が今ある位置に合わせ、中身を空にする。 */
  begin({ left, top, width, height, columns, rows, crop }: PictureArea): CanvasRenderingContext2D {
    const { canvas, g } = this;
    const from = this.container.getBoundingClientRect();
    canvas.style.left = `${left - from.left}px`;
    canvas.style.top = `${top - from.top}px`;
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    // Setting the size also erases a canvas, and resets its colors, transform
    // and so on, even if the size stays the same.
    // canvas は、大きさを設定すると中身が消え、色や座標変換なども初期状態に戻
    // る。同じ大きさを設定した場合も同じ。
    canvas.width = Math.round(width * devicePixelRatio);
    canvas.height = Math.round(height * devicePixelRatio);
    const down = canvas.height / (rows - 2 * crop);
    g.setTransform(canvas.width / columns, 0, 0, down, 0, -crop * down);
    return g;
  }

  remove(): void {
    this.canvas.remove();
  }
}
