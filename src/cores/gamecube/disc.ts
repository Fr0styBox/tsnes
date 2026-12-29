/**
 * A GameCube disc: 1.4 GB, of which a game reads small parts at a time. So
 * this never loads an image; it asks for pieces of it.
 *
 * This is only about what is on the disc. The drive, and how long it takes to
 * read, is in hw/di.ts.
 *
 * == What's on a disc ==
 *
 *   0x000  header: game ID ("GALE01": Melee, USA, by Nintendo), a magic
 *          number, the name, and where to find the program and file table
 *   0x440  "BI2": debugging options, region
 *   0x2440 the apploader: a small program that loads the game (boot.ts)
 *   ...    the program itself (a DOL), the file table (FST), files
 *
 * == CISO ==
 *
 * Discs are padded with garbage to their full size. A .ciso leaves that out:
 * a header of 32 KB, "CISO", the block size, and one byte per block that
 * says if the file has it; then those blocks, one after the other.
 *
 * Numbers on the disc are big-endian, as the console's processor is. Those in
 * the header of a CISO are little-endian: it was made on a PC.
 *
 * ゲームキューブのディスク。1.4 GB あり、ゲームは一度に小さな部分だけを読む。
 * そのためここでも、イメージ全体を読み込むことはなく、必要な部分だけを求める。
 *
 * ここで扱うのは、ディスクに何が入っているかだけ。ドライブと、読み込みにかかる
 * 時間は hw/di.ts にある。
 *
 * == ディスクの中身 ==
 *
 *   0x000  ヘッダ: ゲーム ID（"GALE01" は任天堂のスマブラDX、米国版）、
 *          マジックナンバー、名前、プログラムとファイルテーブルの位置
 *   0x440  "BI2": デバッグ用の設定、リージョン
 *   0x2440 apploader: ゲームを読み込む小さなプログラム（boot.ts）
 *   ...    プログラム本体（DOL）、ファイルテーブル（FST）、ファイル
 *
 * == CISO ==
 *
 * ディスクは、余った部分を意味のないデータで埋めて、規定の大きさにして
 * ある。.ciso はその部分を省いた形式。32 KB のヘッダに、"CISO" の文字、ブロック
 * の大きさ、そのブロックがファイルにあるかどうかを示す 1 ブロックにつき 1
 * バイトの表が入っている。その後に、省かれなかったブロックが順に並ぶ。
 *
 * ディスク上の数値は、本体のプロセッサと同じくビッグエンディアン。CISO のヘッダ
 * の数値は、PC で作られたものなのでリトルエンディアン。
 */

/** Get `length` bytes at `offset` of a file. At once: the emulated machine
 *  has to do the same thing each time, however long the real disk takes.
 *  ファイルの `offset` から `length` バイトを返す。待たせずにすぐ返すこと。実際
 *  のディスクにどれだけ時間がかかっても、エミュレートした本体の動作は毎回同じ
 *  でなければならない。 */
export type ReadFile = (offset: number, length: number) => Uint8Array;

const CISO_HEADER = 0x8000;
/** At 0x1c on every GameCube disc. / ゲームキューブのどのディスクでも、0x1c にある値。 */
const MAGIC = 0xc2339f3d;

const text = (bytes: Uint8Array): string => String.fromCharCode(...bytes);

/** Is this the beginning of a disc image? 32 bytes are enough. (Of a CISO, it
 *  may still be one for another console: the header doesn't say.)
 *  ディスクイメージの先頭部分か。32 バイトあれば足りる。（CISO の場合は、別の
 *  ゲーム機のものかもしれない。ヘッダからは分からない。） */
export function looksLikeDisc(head: Uint8Array): boolean {
  if (head.length < 32) return false;
  return text(head.subarray(0, 4)) === "CISO" || new DataView(head.buffer, head.byteOffset).getUint32(0x1c) === MAGIC;
}

/** So much from the beginning of a file is enough to create a Disc and ask
 *  for its id, version and title.
 *  ファイルの先頭からこれだけあれば、Disc を作って、id、version、title を調べ
 *  られる。 */
export const HEAD_BYTES = CISO_HEADER + 0x440;

/** Where nothing is, there are only zeros. / 何もない場所を読むと、0 だけになる。 */
const EMPTY: ReadFile = (_, length) => new Uint8Array(length);

export class Disc {
  /** For a drive with no disc in it. / ディスクの入っていないドライブに使う。 */
  static none(): Disc {
    return new Disc(EMPTY);
  }
  get present(): boolean {
    return this.file !== EMPTY;
  }

  /** Of a CISO, in bytes. 0: it's a plain image.
   *  CISO のブロックの大きさ（バイト）。0 なら、普通のイメージ。 */
  private readonly blockSize: number = 0;
  /** For each block, which one of the file it is; -1 if it's left out.
   *  各ブロックが、ファイルの中の何番目のブロックか。省かれていれば -1。 */
  private readonly blocks: Int32Array = new Int32Array(0);

  /** `ahead`: these bytes will be needed soon. Whoever reads a slow file can
   *  begin to fetch them.
   *  `ahead`: この範囲がもうすぐ必要になる、という知らせ。遅いファイルを読む側
   *  は、先に読み込みを始められる。 */
  constructor(private readonly file: ReadFile, private readonly ahead: (offset: number, length: number) => void = () => {}) {
    if (file === EMPTY) return;
    const head = file(0, CISO_HEADER);
    if (text(head.subarray(0, 4)) === "CISO") {
      this.blockSize = new DataView(head.buffer, head.byteOffset).getUint32(4, true);
      this.blocks = new Int32Array(CISO_HEADER - 8);
      let n = 0;
      for (let i = 0; i < this.blocks.length; i++) this.blocks[i] = head[8 + i] ? n++ : -1;
    }
    const magic = this.read(0x1c, 4);
    if (new DataView(magic.buffer, magic.byteOffset).getUint32(0) !== MAGIC) throw new Error("not a GameCube disc");
  }

  /** "GALE01": the game, who made it, and where it's sold.
   *  "GALE01" など。ゲーム、発売元、販売地域を表す。 */
  get id(): string {
    return text(this.read(0, 6));
  }
  /** Which edition: 0 for the first. A new one has fixes, so its program is
   *  different, and what's known about addresses in one isn't true for the
   *  other.
   *  どの版か。最初の版は 0。新しい版は修正が入っていてプログラムが違うので、
   *  ある版のアドレスについて分かっていることは、別の版には当てはまらない。 */
  get version(): number {
    return this.read(7, 1)[0];
  }
  /** Of games with two discs, which one this is: 0 or 1.
   *  2 枚組のゲームで、どちらのディスクか。0 か 1。 */
  get number(): number {
    return this.read(6, 1)[0];
  }
  /** Its name in plain letters. It ends with a 0, like all texts in C.
   *  普通の文字で書かれた名前。C 言語の文字列と同じく、0 で終わる。 */
  get title(): string {
    return text(this.read(0x20, 0x60)).replace(/\0.*$/s, "").trim();
  }

  /** What is on the disc from `offset` on. Zeros where a CISO left it out.
   *  ディスクの `offset` から先の内容。CISO で省かれた部分は 0 になる。 */
  read(offset: number, length: number): Uint8Array {
    if (!this.blockSize) return this.file(offset, length);
    const out = new Uint8Array(length);
    this.pieces(offset, length, (at, n, done) => {
      if (at >= 0) out.set(this.file(at, n), done);
    });
    return out;
  }

  /** read() will be called with the same numbers later: tell whoever reads
   *  the file.
   *  後で同じ引数で read() を呼ぶことを、ファイルを読む側に知らせる。 */
  prepare(offset: number, length: number): void {
    this.pieces(offset, length, (at, n) => {
      if (at >= 0) this.ahead(at, n);
    });
  }

  /** Where a part of the disc is in the file, piece by piece: -1 if it's left
   *  out. `done`: bytes before this piece.
   *  ディスクのある範囲がファイルのどこにあるかを、断片ごとに知らせる。省かれ
   *  ていれば -1。`done`: この断片より前のバイト数。 */
  private pieces(offset: number, length: number, each: (at: number, n: number, done: number) => void): void {
    if (!this.blockSize) {
      each(offset, length, 0);
      return;
    }
    for (let done = 0; done < length;) {
      const block = Math.floor((offset + done) / this.blockSize);
      const inside = (offset + done) % this.blockSize;
      const n = Math.min(length - done, this.blockSize - inside);
      const at = this.blocks[block] ?? -1;
      each(at < 0 ? -1 : CISO_HEADER + at * this.blockSize + inside, n, done);
      done += n;
    }
  }
}
