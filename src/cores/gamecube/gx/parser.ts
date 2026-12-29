/**
 * Understanding graphics commands: the first part of the GameCube's graphics
 * chip, "GX".
 *
 * == The path of a triangle ==
 *
 * A game writes commands into a ring buffer in RAM, the FIFO, and the chip
 * reads them there on its own (hw/cp.ts). In the chip, they go through units
 * that work one after the other:
 *
 *   CP    reads the commands, and collects the parts of each vertex
 *   XF    moves vertices with matrices, and calculates light
 *   ...   finds the pixels inside a triangle, and reads textures
 *   TEV   mixes textures, light and constants to a colour, in up to 16 stages
 *   PE    compares depths, blends, and writes into the chip's own memory
 *
 * CP, XF and "BP" (all that comes after XF) have registers of their own, and
 * drawing means: set registers, send vertices, set some others, send more.
 * Here, the work is divided like this:
 *
 *   parser.ts     (here) takes the commands apart and keeps the registers
 *   vertices.ts   brings vertices into one format
 *   picture.ts    makes a list of draws out of it, for another thread
 *   records.ts    says what is where in that list
 *   depth.ts      answers when the processor asks how far away something is
 *   texture.ts    reads the texture formats
 *   shader.ts     turns the settings of XF and TEV into programs
 *   log.ts        records all of it, to compare with Dolphin
 *
 * and web/gamecube/renderer.ts draws. This file is the best to start with, and
 * then picture.ts.
 *
 * == Commands ==
 *
 * A byte that says what it is, and then:
 *
 *   00       nothing
 *   08       a register of CP: 1 byte number, 4 bytes value
 *   10       registers or memory of XF, many at once
 *   20..38   the same, but the values are in RAM, by index
 *   40       go through a list of commands in RAM ("display list")
 *   48       forget cached vertices
 *   61       a register of BP: number and value in 4 bytes
 *   80..bf   vertices: what kind of triangles, format 0 to 7, how many
 *
 * How long a vertex is isn't written anywhere: it follows from CP registers
 * that say for each part (position, normal, colours, texture coordinates) if
 * it's there or in RAM by index, and which kind of numbers it has. So even code
 * that doesn't draw anything has to follow all of them, only to find the next
 * command.
 *
 * Commands may arrive in any number of pieces. What isn't complete yet waits
 * until the rest is there.
 *
 * グラフィックスコマンドを解釈する。ゲームキューブのグラフィックスチップ「GX」
 * の最初の部分。
 *
 * == 三角形がたどる道 ==
 *
 * ゲームは RAM のリングバッファ（FIFO）にコマンドを書き込み、チップはそれを自分
 * で読み出す（hw/cp.ts）。チップの中では、順番に並んだユニットがコマンドを処理
 * していく。
 *
 *   CP   コマンドを読み、頂点ごとに必要な部分を集める
 *   XF   行列で頂点を動かし、光を計算する
 *   ...  三角形の内側にあるピクセルを求め、テクスチャを読む
 *   TEV  テクスチャ、光、定数を混ぜて色を作る。最大 16 ステージ
 *   PE   深度を比べ、ブレンドし、チップ内蔵のメモリに書き込む
 *
 * CP、XF、「BP」（XF より後のすべて）は、それぞれ自分のレジスタを持つ。描画は、
 * レジスタを設定し、頂点を送り、別のレジスタを設定し、また頂点を送る、という
 * 流れになる。ここでは、次のように分担している。
 *
 *   parser.ts    （このファイル）コマンドを分解し、レジスタの値を保持する
 *   vertices.ts  頂点を 1 つの形式にそろえる
 *   picture.ts   そこから、別のスレッドに渡す描画のリストを作る
 *   records.ts   そのリストのどこに何があるかを決める
 *   depth.ts     あるものがどれだけ遠いかを、プロセッサに尋ねられたら答える
 *   texture.ts   各テクスチャ形式を読む
 *   shader.ts    XF と TEV の設定をプログラムに変換する
 *   log.ts       Dolphin と比べるために、すべてを記録する
 *
 * 実際に描くのは web/gamecube/renderer.ts。読むなら、このファイルから始めて、
 * 次に picture.ts へ進むのがよい。
 *
 * == コマンド ==
 *
 * 最初の 1 バイトが種類を表し、その後に内容が続く。
 *
 *   00      何もしない
 *   08      CP のレジスタ。番号 1 バイト、値 4 バイト
 *   10      XF のレジスタまたはメモリ。まとめて書ける
 *   20..38  同じだが、値は RAM にあり、インデックスで指定する
 *   40      RAM にあるコマンドのリスト（ディスプレイリスト）を実行する
 *   48      キャッシュした頂点を捨てる
 *   61      BP のレジスタ。番号と値を合わせて 4 バイト
 *   80..bf  頂点。三角形の種類、フォーマット 0〜7、個数
 *
 * 頂点 1 つの長さは、どこにも書かれていない。CP のレジスタから計算する。この
 * レジスタは、頂点の各部分（位置、法線、色、テクスチャ座標）について、コマンド
 * の中に直接あるのか、RAM にあってインデックスで指すのか、そして数値の型は何か
 * を示す。そのため、何も描かない場合でも、次のコマンドの位置を知るためだけに、
 * これらのレジスタをすべて追う必要がある。
 *
 * コマンドは、いくつに分かれて届いてもよい。まだそろっていない分は、残りが届く
 * まで待つ。
 */

import type { Serializable, StateReader, StateWriter } from "../../shared/serialize";
import type { ShownPicture } from "../hw/vi";
import { type GameCubeMemory, RAM_MASK } from "../memory";
import { COMMANDS, COMMANDS_SIZE, LIST, makeCopier } from "./vertices";

/** What the rest of the console has to know: some BP registers cause
 *  interrupts, or show a picture (hw/cp.ts, PixelEngine).
 *  本体のほかの部分が知る必要のあること。BP レジスタの中には、割り込みを起こす
 *  ものや、画像を表示させるものがある（hw/cp.ts の PixelEngine）。 */
export interface Listener {
  /** A BP register was written: 24 bits.
   *  BP レジスタに書き込みがあった。値は 24 ビット。 */
  pixel(reg: number, value: number): void;
}

/** Implemented by the part that draws: it is told what changes, and what to
 *  draw. See picture.ts.
 *  描画する側が実装する。何が変わったか、何を描くかがここに通知される。
 *  picture.ts を参照。 */
export interface Drawing {
  /** Something in CP, XF or BP has a new value; `count` words of XF. For BP,
   *  also what it was before: many writes change nothing.
   *  CP、XF、BP のどれかの値が新しくなった。XF では `count` ワード分。BP では
   *  書き込み前の値も渡す。何も変えない書き込みが多いため。 */
  cp(reg: number): void;
  xf(from: number, count: number): void;
  bp(reg: number, before: number): void;
  /** Vertices: `count` of them, `size` bytes each, in memory from `at` on.
   *  `kind`: 0 quadrangles, 2 triangles, 3 a strip, 4 a fan, 5 lines, 6 a strip
   *  of lines, 7 points. `format`: which of the 8 vertex formats.
   *  頂点。1 つ `size` バイトの頂点が `count` 個、メモリの `at` から並んで
   *  いる。`kind`: 0 四角形、2 三角形、3 三角形のストリップ、4 ファン、5 線、6
   *  線のストリップ、7 点。`format`: 8 つある頂点フォーマットのどれか。 */
  primitive(kind: number, format: number, count: number, at: number, size: number): void;
  /** The processor reads the depth of a pixel, 24 bits, or its colour: alpha, red,
   *  green, blue.
   *  プロセッサが、あるピクセルの深度（24 ビット）または色を読む。色は順にアルファ、
   *  赤、緑、青。 */
  depthAt(x: number, y: number): number;
  colourAt(x: number, y: number): number;
  /** A field has ended. This is what the TV shows (hw/vi.ts).
   *  フィールドが終わった。テレビに映っているのはこの画像（hw/vi.ts）。 */
  field(shown: ShownPicture | null): void;
  /** Part of a save state (gamecube.ts): the unfinished picture, and all else that isn't
   *  in the registers.
   *  ステートセーブの一部（gamecube.ts）。作りかけの画像と、レジスタにはないほかのもの
   *  すべて。 */
  saveState(w: StateWriter): void;
  loadState(r: StateReader): void;
}

/** Bytes of one coordinate: u8, s8, u16, s16, float. (The numbers 5 to 7 mean
 *  nothing; they are here so that every value of the 3 bits has an entry.)
 *  座標 1 つのバイト数: u8、s8、u16、s16、float。（番号 5〜7 に意味はない。3
 *  ビットのどの値にも項目があるように入れてある。） */
export const NUMBER = [1, 1, 2, 2, 4, 4, 4, 4];
/** Bytes of a colour: 565, 888, 888x, 4444, 6666, 8888, as bits for red, green,
 *  blue and alpha. x is a byte that nobody uses.
 *  色のバイト数。形式を赤、緑、青、アルファのビット数で書くと、順に 565、888、
 *  888x、4444、6666、8888。x は誰も使わないバイト。 */
export const COLOUR = [2, 3, 4, 2, 3, 4, 4, 4];

export class Parser implements Serializable {
  readonly cp = new Uint32Array(256);
  /** XF has memory for matrices and lights below 0x1000, in words, and its
   *  registers after that. Most of both are floats, kept here as their bits.
   *  picture.ts says what is where.
   *  XF には、0x1000 より下に行列と光源のメモリがワード単位であり、その後ろに
   *  レジスタがある。どちらもほとんどが float で、ここではビット列のまま持つ。
   *  何がどこにあるかは picture.ts に書いてある。 */
  readonly xf = new Uint32Array(0x1100);
  readonly bp = new Uint32Array(256);

  /** The commands, where `length` bytes from COMMANDS on are waiting.
   *  コマンド。COMMANDS から `length` バイトが処理を待っている。 */
  private readonly bytes: Uint8Array;
  private readonly view: DataView;
  private length = 0;
  private readonly copy: (from: number, to: number, bytes: number) => void;
  /** Sizes of vertices per format, or 0 if they have to be calculated.
   *  フォーマットごとの頂点のサイズ。0 なら計算し直す必要がある。 */
  private readonly sizes = new Uint16Array(8);

  /** Null: commands are only followed, not drawn.
   *  null: コマンドを追うだけで、描画しない。 */
  drawing: Drawing | null = null;
  /** Which bits the next write to BP changes: register fe, for that one write
   *  only. With it, games change one setting without knowing the others in a
   *  register.
   *  次の BP への書き込みで変わるビット。レジスタ fe で設定し、効くのは 1 回
   *  だけ。ゲームはこれを使い、同じレジスタにあるほかの設定を知らなくても、1 つ
   *  の設定だけを変えられる。 */
  private mask = 0xffffff;

  /** For statistics: commands that draw, their vertices, and display lists.
   *  統計用: 描画コマンドの数、その頂点の数、ディスプレイリストの数。 */
  draws = 0;
  vertices = 0;
  lists = 0;

  constructor(private readonly mem: GameCubeMemory, private readonly listener: Listener) {
    this.bytes = mem.u8;
    this.view = new DataView(mem.memory.buffer);
    this.copy = makeCopier(mem);
  }

  /**
   * More commands: `count` bytes from RAM, both multiples of 32.
   *
   * They are copied to a place of our own first, for two reasons. RAM is in
   * this computer's byte order (see memory.ts), and reading bytes that don't
   * begin at a multiple of 4 would be cumbersome there. And a command that began
   * in the last piece can be put in front of its rest, which in the ring buffer
   * may be somewhere else.
   *
   * コマンドの続きを渡す。RAM の `at` から `count` バイトで、どちらも 32 の
   * 倍数。
   *
   * まず専用の場所にコピーする。理由は 2 つある。1 つは、RAM がこのコンピュータ
   * のバイト順で保存されていること（memory.ts を参照）。4 の倍数以外から始まる
   * バイト列をそこから直接読むのは面倒になる。もう 1 つは、前回の途中で切れた
   * コマンドを、その続きの直前に置けること。リングバッファの中では、離れた場所
   * にあるかもしれない。
   */
  feed(at: number, count: number): void {
    if (this.length + count > COMMANDS_SIZE) throw new Error("gx: a command is too long");
    this.copy(at & RAM_MASK, COMMANDS + this.length, count);
    this.length += count;
    const used = this.parse(COMMANDS, COMMANDS + this.length) - COMMANDS;
    if (used && used < this.length) this.bytes.copyWithin(COMMANDS, COMMANDS + used, COMMANDS + this.length);
    this.length -= used;
  }

  /** Commands that don't come from the game but from us (pokes.ts). They use the place
   *  for display lists, as none is running now.
   *  ゲームではなく、このエミュレーター自身が作ったコマンド（pokes.ts）。ディスプレイ
   *  リストは実行中でないので、そのための場所を使う。 */
  run(commands: Uint8Array): void {
    const { mask } = this;
    this.mask = 0xffffff;
    this.bytes.set(commands, LIST);
    this.parse(LIST, LIST + commands.length);
    this.mask = mask;
  }

  /** Execute what is complete between two places in memory. Returns where the
   *  rest begins. `left` is how many bytes there are, and each command first asks
   *  if that is enough for all of it.
   *  メモリの 2 つの位置の間にあるコマンドのうち、そろっているものを実行する。
   *  残りが始まる位置を返す。`left` は残りのバイト数で、どのコマンドも、自分の
   *  全体がその中に収まっているかを最初に確かめる。 */
  private parse(from: number, end: number): number {
    const { bytes: b, view } = this;
    let at = from;
    while (at < end) {
      const op = b[at];
      const left = end - at;
      if (op === 0 || op === 0x48) { // our vertices aren't cached
                                     // このエミュレーターは頂点をキャッシュしない
        at++;
      } else if (op === 0x08) {
        if (left < 6) break;
        this.setCp(b[at + 1], view.getUint32(at + 2));
        at += 6;
      } else if (op === 0x10) { // 16 bits how many, minus 1; 16 bits where to; the values
                                // 個数 - 1 が 16 ビット、書き込み先が 16 ビット、その後に値
        if (left < 5) break;
        const count = view.getUint16(at + 1) + 1;
        if (left < 5 + 4 * count) break;
        const to = view.getUint16(at + 3);
        for (let i = 0; i < count; i++) if (to + i < this.xf.length) this.xf[to + i] = view.getUint32(at + 5 + 4 * i);
        this.drawing?.xf(to, count);
        at += 5 + 4 * count;
      } else if (op >= 0x20 && op < 0x40 && (op & 7) === 0) {
        if (left < 5) break;
        this.indexed((op >> 3) & 3, view.getUint32(at + 1));
        at += 5;
      } else if (op === 0x40) { // address and size / アドレスとサイズ
        if (left < 9) break;
        this.list(view.getUint32(at + 1), view.getUint32(at + 5));
        at += 9;
      } else if (op === 0x61) { // 8 bits which register, 24 bits its value
                                // レジスタ番号が 8 ビット、値が 24 ビット
        if (left < 5) break;
        const v = view.getUint32(at + 1);
        const reg = v >>> 24;
        const before = this.bp[reg];
        this.bp[reg] = (before & ~this.mask) | (v & this.mask);
        this.mask = reg === 0xfe ? v & 0xffffff : 0xffffff;
        this.listener.pixel(reg, this.bp[reg]);
        this.drawing?.bp(reg, before);
        at += 5;
      } else if (op >= 0x80 && op < 0xc0) { // 10kkkfff: kind, format; 16 bits how many
                                            // 10kkkfff: 種類とフォーマット。個数は 16 ビット
        if (left < 3) break;
        const count = view.getUint16(at + 1);
        const size = count * this.vertexSize(op & 7);
        if (left < 3 + size) break;
        this.draws++;
        this.vertices += count;
        if (this.drawing && count) this.drawing.primitive((op >> 3) & 7, op & 7, count, at + 3, size / count);
        at += 3 + size;
      } else throw new Error(`gx: unknown command ${op.toString(16)}`);
    }
    return at;
  }

  /** A display list: commands that a game has prepared, often long before, such
   *  as the triangles of a model. It has a place of its own in our memory, since
   *  the commands after this one are still waiting at COMMANDS. A list never calls
   *  another one, so one place is enough.
   *  ディスプレイリスト: ゲームが前もって用意しておいたコマンド列。モデルの
   *  三角形などで、ずっと前に作られていることも多い。このコマンドより後のものが
   *  まだ COMMANDS で待っているので、メモリに専用の場所を取ってある。リストから
   *  別のリストが呼ばれることはないので、場所は 1 つで足りる。 */
  private list(at: number, size: number): void {
    this.lists++;
    if (size > COMMANDS_SIZE) throw new Error("gx: a display list is too long");
    if (!size) return;
    this.copy(at & RAM_MASK, LIST, size);
    this.parse(LIST, LIST + size);
  }

  private setCp(reg: number, v: number): void {
    this.cp[reg] = v;
    if (reg >= 0x50 && reg < 0xa0) this.sizes.fill(0); // what vertices consist of / 頂点の構成
    this.drawing?.cp(reg);
  }

  /** Load matrices or lights from an array in RAM. `which` has its own array:
   *  position matrices, normal matrices, texture matrices, lights. In `v`: 16 bits
   *  which entry of the array, 4 how many words minus 1, 12 where in XF. A model's
   *  display list can't contain its matrices, as they change with every picture;
   *  but it can say which ones it needs, like this.
   *  行列や光源を、RAM の配列から読み込む。`which` ごとに別の配列がある: 位置の
   *  行列、法線の行列、テクスチャの行列、光源。`v` の内訳は、配列の何番目かが
   *  16 ビット、ワード数 - 1 が 4 ビット、XF のどこに入れるかが 12 ビット。行列
   *  は画像ごとに変わるので、モデルのディスプレイリストには入れられない。しかし
   *  この方法なら、どの行列が必要かをリストの中で指定できる。 */
  private indexed(which: number, v: number): void {
    // Registers a0 to ab say where vertex data is, ac to af where these are;
    // b0 to bf, how far apart the entries.
    // レジスタ a0〜ab は頂点データの場所、ac〜af はここで使う配列の場所を示す。
    // b0〜bf は、要素と要素の間隔。
    const from = this.cp[0xac + which] + (v >>> 16) * (this.cp[0xbc + which] & 0xff);
    const count = ((v >>> 12) & 15) + 1;
    const to = v & 0xfff;
    for (let i = 0; i < count; i++) if (to + i < this.xf.length) this.xf[to + i] = this.mem.readPhysical(from + 4 * i);
    this.drawing?.xf(to, count);
  }

  /**
   * Bytes per vertex.
   *
   * Registers 0x50 and 0x60, the "vertex descriptor" (VCD), say which parts a
   * vertex has, in this order:
   *
   *   50   bit 0        number of its matrix for the position, one byte
   *        bits 1-8     the same for each of the 8 texture coordinates
   *        bits 9-10    position           bits 11-12   normal
   *        bits 13-14   first colour       bits 15-16   second colour
   *   60   bits 0-15    8 texture coordinates
   *
   * Where there are two bits: 0 it isn't there, 1 it is, 2 an index of 8 bits,
   * 3 one of 16. The index is an entry of an array in RAM (vertices.ts).
   *
   * How the numbers are written is in the "vertex attribute table" (VAT). It has
   * eight formats, and each command that draws picks one. Format n is in the
   * registers 70 + n, 80 + n and 90 + n:
   *
   *   70   bit 0        position: 2 or 3 numbers
   *        bits 1-3     their type (NUMBER)
   *        bits 4-8     how many bits are behind the point
   *        bit 9        normal alone, or with two tangents
   *        bits 10-12   type
   *        bits 14-16   type of the first colour (COLOUR)
   *        bits 18-20   and of the second
   *        bit 31       normal and tangents have an index each
   *   then for each texture coordinate 9 bits, from bit 21 of 70 on: one or two
   *   numbers (1 bit), type (3), bits behind the point (5). The first one ends
   *   at bit 29, the next four are in 80 and the rest in 90. The fifth begins in
   *   80 and has its last part in 90.
   *
   * 頂点 1 つのバイト数。
   *
   * レジスタ 0x50 と 0x60 は「頂点ディスクリプタ」（vertex descriptor、VCD）と
   * 呼ばれ、頂点がどの部分を持つかを示す。並び順は次のとおり。
   *
   *   50  ビット 0      位置に使う行列の番号、1 バイト
   *       ビット 1-8    8 つのテクスチャ座標それぞれについて同じもの
   *       ビット 9-10   位置
   *       ビット 11-12  法線
   *       ビット 13-14  1 つ目の色
   *       ビット 15-16  2 つ目の色
   *   60  ビット 0-15   8 つのテクスチャ座標
   *
   * 2 ビットの項目の意味: 0 は「ない」、1 は「直接ある」、2 は 8 ビットの
   * インデックス、3 は 16 ビットのインデックス。インデックスは、RAM にある配列
   * の何番目かを表す（vertices.ts）。
   *
   * 数値の書き方は「頂点属性テーブル」（vertex attribute table、VAT）にある。
   * フォーマットは 8 つあり、描画コマンドごとに 1 つを選ぶ。フォーマット n は
   * レジスタ 70 + n、80 + n、90 + n に入っている。
   *
   *   70  ビット 0      位置: 数値が 2 個か 3 個か
   *       ビット 1-3    その型（NUMBER）
   *       ビット 4-8    小数部のビット数
   *       ビット 9      法線だけか、2 つの接線も付くか
   *       ビット 10-12  その型
   *       ビット 14-16  1 つ目の色の型（COLOUR）
   *       ビット 18-20  2 つ目の色の型
   *       ビット 31     法線と接線がそれぞれ別のインデックスを持つ
   *
   * その後、テクスチャ座標ごとに 9 ビットが、70 のビット 21 から続く。数値が 1
   * 個か 2 個か（1 ビット）、型（3）、小数部のビット数（5）。1 つ目はビット 29
   * で終わり、続く 4 つは 80 に、残りは 90 にある。5 つ目は 80 で始まり、最後の
   * 部分は 90 に入る。
   */
  vertexSize(format: number): number {
    if (this.sizes[format]) return this.sizes[format];
    const [parts, textures] = [this.cp[0x50], this.cp[0x60]];
    const [a, b, c] = [this.cp[0x70 + format], this.cp[0x80 + format], this.cp[0x90 + format]];
    let n = 0;
    for (let i = 0; i < 9; i++) n += (parts >> i) & 1; // which matrices to use: a byte each
                                                       // 使う行列の番号。それぞれ 1 バイト
    // `kind` is one of the two bits' values, `direct` the size if it's here.
    // `kind` は 2 ビットの項目の値、`direct` は直接ある場合のサイズ。
    const add = (kind: number, direct: number, indices = 1): void => {
      n += kind === 0 ? 0 : kind === 1 ? direct : (kind - 1) * indices;
    };
    add((parts >> 9) & 3, (a & 1 ? 3 : 2) * NUMBER[(a >> 1) & 7]); // position / 位置
    const three = (a >> 9) & 1; // normal alone, or with two tangents / 法線だけか、2 つの接線も付くか
    add((parts >> 11) & 3, (three ? 9 : 3) * NUMBER[(a >> 10) & 7], three && a >>> 31 ? 3 : 1);
    add((parts >> 13) & 3, COLOUR[(a >> 14) & 7]);
    add((parts >> 15) & 3, COLOUR[(a >> 18) & 7]);
    // Per texture: one or two coordinates, and the kind of number.
    // テクスチャごとに、座標が 1 個か 2 個か、数値の型は何か。
    const formats = [a >> 21, b, b >> 9, b >> 18, b >> 27, c >> 5, c >> 14, c >> 23];
    formats.forEach((f, i) => add((textures >> (2 * i)) & 3, (f & 1 ? 2 : 1) * NUMBER[(f >> 1) & 7]));
    return (this.sizes[format] = n);
  }

  saveState(w: StateWriter): void {
    for (const registers of [this.cp, this.xf, this.bp]) w.array(registers);
    w.u32(this.mask);
    w.u32(this.length);
    w.bytes(this.bytes.subarray(COMMANDS, COMMANDS + this.length));
  }
  loadState(r: StateReader): void {
    for (const registers of [this.cp, this.xf, this.bp]) r.array(registers);
    this.mask = r.u32();
    this.length = r.u32();
    r.bytes(this.bytes.subarray(COMMANDS, COMMANDS + this.length));
    this.sizes.fill(0);
  }
}
