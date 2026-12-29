/**
 * Recordings of what a game sends to the graphics chip, for drawing the same
 * pictures again: here, or in Dolphin, which can play such files (".dff",
 * "FIFO logs"). It's how we find out if our pictures are right. Two emulators
 * never show the same moment of a game, but they can draw the same commands.
 * scripts/compare-gx.ts does that.
 *
 * == What a file has ==
 *
 * All numbers are little-endian, unlike the console's own.
 *
 *   header        128 bytes: where everything else is, and how much. file()
 *                 has the details
 *   frames        64 bytes each: where its commands and memory updates are
 *   registers     of BP, CP and XF, as they were before the first command
 *   texture memory, 1 MB. We leave it empty: see below
 *   per frame     its commands; 24 bytes for each memory update; their bytes
 *
 * Commands alone are not enough: vertices, display lists and textures are in
 * RAM. So the file begins with all of RAM. From then on, whenever new
 * commands arrive, what the processor has changed since is added as "memory
 * updates", with the place in the commands where it belongs. Only the lines of
 * 32 bytes that did change, not what is around them: that may be a texture
 * that the graphics chip copied from its screen. We don't write those to RAM,
 * so our RAM has something old there, which would replace it in Dolphin.
 *
 * == What is missing ==
 *
 * What the chip itself made earlier and still uses: copies of its screen in
 * textures, and palettes in its texture memory. Most games make both anew for
 * each picture. So it's best to record three pictures, and look at a later one.
 *
 * LogWriter makes a recording, and playLog() plays one. That is tested, too:
 * the pictures have to be the same both times (tests/gamecube-gx.spec.ts).
 *
 * ゲームがグラフィックスチップへ送る内容の記録。同じ画像をもう一度描くために
 * 使う。描くのはこのエミュレーターでも、Dolphin でもよい。Dolphin はこの形式の
 * ファイル（".dff"、「FIFO ログ」）を再生できる。このエミュレーターの描く画像が
 * 正しいかどうかは、これで調べる。2 つのエミュレーターにゲームのまったく同じ
 * 瞬間を表示させることはできないが、同じコマンドを描かせることはできる。その
 * 比較をするのが scripts/compare-gx.ts。
 *
 * == ファイルの中身 ==
 *
 * 数値はすべてリトルエンディアンで、ゲームキューブ本体とは逆になる。
 *
 *   ヘッダ            128 バイト。ほかのものがどこに、どれだけあるか。詳しくは
 *                     file() を参照
 *   フレーム          1 つ 64 バイト。コマンドとメモリ更新がどこにあるか
 *   レジスタ          BP、CP、XF のレジスタの、最初のコマンドより前の値
 *   テクスチャメモリ  1 MB。ここでは空のままにする（理由は後述）
 *   フレームごとに    コマンド、メモリ更新 1 つにつき 24 バイトの情報、その中身
 *
 * コマンドだけでは足りない。頂点、ディスプレイリスト、テクスチャは RAM にある
 * からだ。そこで、ファイルの最初に RAM 全体を入れる。その後は、新しいコマンドが
 * 届くたびに、前回から後にプロセッサが書き換えた部分を「メモリ更新」として追加
 * し、コマンド列のどの位置に入るかも記録する。追加するのは実際に変わった 32
 * バイトのラインだけで、その周りは含めない。周りには、グラフィックスチップが
 * 自分の画面からコピーしたテクスチャがあるかもしれない。このエミュレーターは
 * そのコピーを RAM に書き込まないので、RAM のその場所には古い内容が残っている。
 * その分も記録すると、Dolphin の側で正しいテクスチャを上書きしてしまう。
 *
 * == 記録されないもの ==
 *
 * チップ自身が以前に作り、まだ使っているものは入らない。画面をコピーした
 * テクスチャと、テクスチャメモリにあるパレットがそれに当たる。ほとんどのゲーム
 * は、どちらも画像ごとに作り直す。そのため、画像を 3 枚記録して、後の方の 1 枚
 * を見るのがよい。
 *
 * LogWriter が記録し、playLog()が再生する。これもテストの対象で、記録したときと
 * 再生したときの画像は同じでなければならない（tests/gamecube-gx.spec.ts）。
 */

import { type GameCubeMemory, RAM, RAM_MASK, RAM_SIZE } from "../memory";
import { FARTHEST } from "./peek";
import type { Drawing, Parser } from "./parser";

const MAGIC = 0x0d01f1f0; // how to recognize such a file / この形式のファイルを見分けるための値
const VERSION = 5;
/** Sizes of the header and of the entries for a frame and a memory update.
 *  ヘッダと、フレームおよびメモリ更新の項目 1 つ分のサイズ。 */
const HEADER = 128;
const FRAME = 64;
const UPDATE = 24;
/** Memory is compared in big pieces first, then in small ones.
 *  メモリは、まず大きな単位で比べ、次に小さな単位で比べる。 */
const PAGE = 4096;
const LINE = 32;
/** XF has 4096 words of memory, and then these, from 0x1000 on.
 *  XF には 4096 ワードのメモリがあり、0x1000 からはこの数のレジスタが続く。 */
const XF_REGISTERS = 88;
const TEXTURE_MEMORY = 0x100000;
/** Kind of update: a texture. Dolphin only tells them apart for its display.
 *  更新の種類: テクスチャ。Dolphin がこの種類を区別するのは表示のためだけ。 */
const TEXTURE = 1;

/** Registers of BP that make something happen, or only count for the next
 *  write. Loading them as part of the state would be wrong. "Finished" (45) and
 *  tokens (47, 48), copies of the screen (52), loading textures and palettes (63,
 *  65), forgetting cached textures (66), and the mask (fe).
 *  書き込むと何かが起きる BP レジスタと、次の書き込みにだけ効く BP レジスタ。
 *  状態の一部として読み込ませてはいけない。「描画完了」（45）、トークン（47、
 *  48）、画面のコピー（52）、テクスチャとパレットの読み込み（63、65）、
 *  キャッシュしたテクスチャの破棄（66）、マスク（fe）。 */
const ACTIONS = new Set([0x45, 0x47, 0x48, 0x52, 0x63, 0x65, 0x66, 0xfe]);

/** RAM has changed: what is there, from which command on (`position`, in bytes
 *  from the frame's first command).
 *  RAM が変わったという記録。そこに何があるか、どのコマンドから後のことか
 *  （`position`。フレームの最初のコマンドから数えたバイト数）。 */
interface Update {
  position: number;
  address: number;
  bytes: Uint8Array;
}
interface Frame {
  commands: Uint8Array[];
  updates: Update[];
}

/** Records from the next picture on. It puts itself between those who send
 *  commands and the parser.
 *  次の画像から記録を始める。コマンドを送る側とパーサーの間に入り込む。 */
export class LogWriter {
  private readonly frames: Frame[] = [];
  private frame: Frame = { commands: [], updates: [] };
  private position = 0;
  /** Null until a picture is complete, which is where we can begin.
   *  画像が 1 枚終わるまでは null。記録はそこからしか始められない。 */
  private state: { bp: Uint32Array; cp: Uint32Array; xf: Uint32Array } | null = null;
  /** RAM as it was when we last looked. / 前回調べたときの RAM の内容。 */
  private readonly seen = new Uint8Array(RAM_SIZE);
  private readonly seenWords = new Uint32Array(this.seen.buffer);
  private first = true;
  private shown = false;
  /** Registers e0 to e7 have two values each: see picture.ts. The last of
   *  both kinds. The file only has room for one.
   *  レジスタ e0〜e7 は、それぞれ 2 つの値を持つ（picture.ts を参照）。ここには
   *  両方の種類の最後の値を残す。ファイルには片方の分の場所しかない。 */
  private readonly constants = new Uint32Array(16);
  /** The parser's own feed(), which take() replaces, and its run(), for pixels that the
   *  processor writes (pokes.ts). In the file, they are commands like all others.
   *  パーサー本来の feed()と run()。feed()は take()に差し替える。run()は、プロセッサが
   *  書き込むピクセル用（pokes.ts）。ファイルの中では、ほかのコマンドと区別しない。 */
  private readonly feed: Parser["feed"];
  private readonly run: Parser["run"];
  private readonly drawing: Drawing | null;
  /** The last line of commands. / 直前に届いたコマンドの 1 ライン。 */
  private last: Uint8Array = new Uint8Array(32);

  /** `pictures`: how many. Attach it some pictures before `begin`.
   *  `pictures`: 記録する枚数。`begin` を true にするより画像数枚分は前に
   *  取り付けておくこと。 */
  constructor(private readonly mem: GameCubeMemory, private readonly parser: Parser, public pictures: number) {
    this.feed = parser.feed.bind(parser);
    this.run = parser.run.bind(parser);
    // We hear of registers: 52 with bit 14 is the end of a picture, and bit 23 of
    // a constant is its kind. Whoever draws hears of everything, as before.
    // レジスタへの書き込みを知らせてもらう。52 への書き込みでビット 14 が 1 なら
    // 画像の終わり、定数のビット 23 はその種類を表す。描画する側には、これまで
    // どおりすべてを知らせる。
    const drawing = (this.drawing = parser.drawing);
    const watch: Drawing = {
      cp: (reg) => drawing?.cp(reg),
      xf: (from, count) => drawing?.xf(from, count),
      primitive: (kind, format, count, at, size) => drawing?.primitive(kind, format, count, at, size),
      depthAt: (x, y) => drawing?.depthAt(x, y) ?? FARTHEST,
      colourAt: (x, y) => drawing?.colourAt(x, y) ?? 0,
      field: (shown) => drawing?.field(shown),
      saveState: (w) => drawing?.saveState(w),
      loadState: (r) => drawing?.loadState(r),
      bp: (reg, before) => {
        drawing?.bp(reg, before);
        const v = parser.bp[reg];
        if (reg === 0x52 && v & 0x4000) this.shown = true;
        else if (reg >= 0xe0 && reg < 0xe8) this.constants[(reg - 0xe0) * 2 + (v >>> 23)] = v;
      },
    };
    parser.drawing = watch;
    parser.feed = (at, count) => this.take(at, count);
    parser.run = (commands) => {
      this.run(commands);
      if (this.state && !this.done) this.add(commands.slice());
    };
  }

  /** Set this to start with the next picture.
   *  true にすると、次の画像から記録を始める。 */
  begin = false;
  get done(): boolean {
    return this.frames.length === this.pictures;
  }
  /** Give the parser back as it was. / パーサーを元に戻す。 */
  stop(): void {
    this.parser.feed = this.feed;
    this.parser.run = this.run;
    this.parser.drawing = this.drawing;
  }

  /** Commands arrive. They are passed on in lines of 32 bytes, so as to see
   *  after which one a picture is complete.
   *  コマンドが届いた。どのラインの後で画像が完成したかがわかるように、32
   *  バイトのラインごとに渡す。 */
  private take(at: number, count: number): void {
    if (this.done) return this.feed(at, count);
    if (this.state) this.addChanges();
    for (let i = 0; i < count; i += 32) {
      const line = this.mem.load(at + i, 32);
      this.feed(at + i, 32);
      if (this.state) this.add(line);
      if (this.shown) this.finish(line);
      this.shown = false;
      this.last = line;
    }
  }
  private add(line: Uint8Array): void {
    this.frame.commands.push(line);
    this.position += line.length;
  }

  /** The picture ends somewhere in this line. What comes after that belongs
   *  to the next. In each, the other's part is replaced by 0, which is the
   *  command that does nothing.
   *  画像はこのラインのどこかで終わる。それより後は次の画像の分になる。どちらの
   *  側でも、相手の分は 0 で埋める。0 は何もしないコマンド。 */
  private finish(line: Uint8Array): void {
    if (!this.state && !this.begin) return;
    // The command for the end is 61 52 and three more bytes, the middle one with
    // bit 14 of the value. It may begin in the line before. Look for it from the
    // back; its last byte is at end - 1.
    // 終わりを表すコマンドは、61 52 とそれに続く 3 バイト。その真ん中のバイト
    // に、値のビット 14 がある。1 つ前のラインから始まっていることもある。後ろ
    // から探す。最後のバイトは end - 1 にある。
    const both = new Uint8Array(64);
    both.set(this.last);
    both.set(line, 32);
    let end = 64;
    while (end > 32 && !(both[end - 5] === 0x61 && both[end - 4] === 0x52 && both[end - 2] & 0x40)) end--;
    end -= 32;
    if (end <= 0) throw new Error("log: the end of the picture isn't where it should be");
    if (this.state) {
      const { commands } = this.frame;
      commands[commands.length - 1] = line.slice().fill(0, end);
      this.frames.push(this.frame);
    } else {
      const { bp, cp, xf } = this.parser;
      this.state = { bp: bp.slice(), cp: cp.slice(), xf: xf.slice() };
    }
    this.frame = { commands: [], updates: [] };
    this.position = 0;
    if (this.done) return;
    if (this.frames.length === 0) {
      // The first frame begins with the constants of both kinds, as commands.
      // After this, the state is complete. 96: 16 commands of 5 bytes, and zeros
      // up to a multiple of 32.
      // 最初のフレームの先頭には、両方の種類の定数をコマンドの形で入れる。これ
      // で状態がすべてそろう。96 は、5 バイトのコマンド 16 個に、32 の倍数に
      // なるまで 0 を足した大きさ。
      const both = new Uint8Array(96);
      this.constants.forEach((v, i) => {
        both[5 * i] = 0x61;
        new DataView(both.buffer).setUint32(5 * i + 1, (((0xe0 + (i >> 1)) << 24) | (i & 1 ? v | 0x800000 : v & 0x7fffff)) >>> 0);
      });
      this.add(both);
      this.addChanges();
    }
    this.add(line.slice().fill(0, 0, end));
  }

  /** Lines of RAM that have changed; the first time, all of them. (Also those with
   *  nothing but zeros: Dolphin's memory isn't empty when it begins to play.)
   *  RAM のうち変わったライン。初回はすべて。（0 だけのラインも含める。Dolphin が再
   *  生を始めるとき、メモリは空ではない。） */
  private addChanges(): void {
    const { mem, seen } = this;
    if (this.first) {
      this.first = false;
      seen.set(mem.u8.subarray(RAM, RAM + RAM_SIZE));
      this.frame.updates.push({ position: this.position, address: 0, bytes: mem.load(0, RAM_SIZE) });
      return;
    }
    let from = -1; // where the current run of changed lines begins / 変わったラインが続く範囲の先頭
    /** The run ends before `at`. / 範囲は `at` の手前で終わる。 */
    const end = (at: number): void => {
      if (from < 0) return;
      seen.set(mem.u8.subarray(RAM + from, RAM + at), from);
      this.frame.updates.push({ position: this.position, address: from, bytes: mem.load(from, at - from) });
      from = -1;
    };
    for (let at = 0; at < RAM_SIZE; at += PAGE) {
      if (!this.changed(at, PAGE)) {
        end(at);
        continue;
      }
      for (let line = at; line < at + PAGE; line += LINE) {
        if (!this.changed(line, LINE)) end(line);
        else if (from < 0) from = line;
      }
    }
    end(RAM_SIZE);
  }
  private changed(at: number, bytes: number): boolean {
    const now = this.mem.u32;
    const before = this.seenWords;
    for (let i = at >> 2, k = (RAM + at) >> 2; i < (at + bytes) >> 2; i++, k++) if (now[k] !== before[i]) return true;
    return false;
  }

  /**
   * The file. `ring`: where in RAM the game keeps commands on their way.
   *
   *   header   00  magic number, version, oldest version that can read it
   *            0c  registers of BP, of CP, XF's memory, XF's registers, and the
   *                frames: for each, where it is (8 bytes) and how many (4)
   *            4c  texture memory: where, and how many bytes
   *            58  size of RAM
   *            60  the game's id
   *   frame    00  commands: where (8 bytes), and how many bytes (4)
   *            0c  first and last address of the ring buffer
   *            14  memory updates: where (8), and how many (4)
   *   update   00  before which command, address in RAM
   *            08  its bytes: where (8), and how many (4)
   *            14  its kind, one byte
   *
   * ファイルを作る。`ring`: ゲームがこれから送るコマンドを置いている RAM 上の
   * 場所。
   *
   *   ヘッダ      00  マジックナンバー、バージョン、読める最も古いバージョン
   *               0c  BP のレジスタ、CP のレジスタ、XF のメモリ、XF のレジスタ、
   *                   フレーム。それぞれについて、場所（8 バイト）と個数（4）
   *               4c  テクスチャメモリ。場所とバイト数
   *               58  RAM のサイズ
   *               60  ゲームの ID
   *   フレーム    00  コマンド。場所（8 バイト）とバイト数（4）
   *               0c  リングバッファの先頭と末尾のアドレス
   *               14  メモリ更新。場所（8）と個数（4）
   *   メモリ更新  00  どのコマンドの前か、RAM のアドレス
   *               08  中身。場所（8）とバイト数（4）
   *               14  種類、1 バイト
   */
  file(game: string, ring: { start: number; end: number }): Uint8Array<ArrayBuffer> {
    if (!this.state || !this.done) throw new Error("log: not complete");
    const { frames, state } = this;
    // First, where everything goes: place() reserves some bytes at the end.
    // まず、どこに何を置くかを決める。place()は末尾に指定のバイト数を確保する。
    let size = HEADER + FRAME * frames.length;
    const place = (bytes: number): number => (size += bytes) - bytes;
    const [bp, cp, xf, registers, texture] = [256, 256, 4096, XF_REGISTERS, TEXTURE_MEMORY / 4].map((words) => place(4 * words));
    const parts = frames.map((f) => ({
      commands: place(f.commands.reduce((n, c) => n + c.length, 0)),
      updates: place(UPDATE * f.updates.length),
      bytes: f.updates.map((u) => place(u.bytes.length)),
    }));
    const out = new Uint8Array(size);
    const view = new DataView(out.buffer);
    const word = (at: number, v: number): void => view.setUint32(at, v, true);
    const words = (at: number, from: Uint32Array, count: number, start = 0): void => {
      for (let i = 0; i < count; i++) word(at + 4 * i, from[start + i]);
    };
    word(0x00, MAGIC);
    word(0x04, VERSION);
    word(0x08, 1); // the oldest version of the player that can read it
                   // これを読める再生側の最も古いバージョン
    // Places are numbers of 64 bits; the upper half stays 0.
    // 場所は 64 ビットの数で書く。上位の半分は常に 0。
    [[0x0c, bp, 256], [0x18, cp, 256], [0x24, xf, 4096], [0x30, registers, XF_REGISTERS], [0x3c, HEADER, frames.length]].forEach(([at, where, count]) => {
      word(at, where);
      word(at + 8, count);
    });
    word(0x4c, texture);
    word(0x54, TEXTURE_MEMORY);
    word(0x58, RAM_SIZE);
    for (let i = 0; i < Math.min(game.length, 8); i++) out[0x60 + i] = game.charCodeAt(i);
    words(bp, state.bp, 256);
    word(bp + 4 * 0xfe, 0xffffff); // the mask: all bits / マスク: 全ビット
    words(cp, state.cp, 256);
    words(xf, state.xf, 4096);
    words(registers, state.xf, XF_REGISTERS, 0x1000);
    frames.forEach((f, i) => {
      const [at, p] = [HEADER + FRAME * i, parts[i]];
      word(at, p.commands);
      word(at + 0x08, p.updates - p.commands);
      word(at + 0x0c, ring.start);
      word(at + 0x10, ring.end);
      word(at + 0x14, p.updates);
      word(at + 0x1c, f.updates.length);
      let to = p.commands;
      for (const c of f.commands) {
        out.set(c, to);
        to += c.length;
      }
      f.updates.forEach((u, k) => {
        const at = p.updates + UPDATE * k;
        word(at, u.position);
        word(at + 0x04, u.address);
        word(at + 0x08, p.bytes[k]);
        word(at + 0x10, u.bytes.length);
        out[at + 0x14] = TEXTURE;
        out.set(u.bytes, p.bytes[k]);
      });
    });
    return out;
  }
}

/** Bytes per step when playing. / 再生するとき、1 回に渡すバイト数。 */
const STEP = 0x4000;

/** Plays a file: gives everything in it to `parser`, whose `drawing` then
 *  makes the pictures. Uses the ring's place in RAM like the game did.
 *  ファイルを再生する。中身をすべて `parser` に渡すと、その `drawing` が画像を
 *  作る。RAM 上のリングバッファの場所は、ゲームと同じように使う。 */
export function playLog(file: Uint8Array, mem: GameCubeMemory, parser: Parser): void {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const word = (at: number): number => view.getUint32(at, true);
  if (word(0) !== MAGIC) throw new Error("log: not a FIFO log");
  const frames = word(0x3c);
  const ring = word(frames + 0x0c) & RAM_MASK;
  // Commands have to be in RAM for the parser, as in the console.
  // 実機と同じように、パーサーに渡すコマンドは RAM に置かなければならない。
  const send = (bytes: Uint8Array): void => {
    for (let at = 0; at < bytes.length; at += STEP) {
      const some = bytes.subarray(at, at + STEP);
      mem.store(ring, some);
      parser.feed(ring, some.length);
    }
  };

  // The registers, as commands (see parser.ts): 61 for BP, 08 for CP, 10 for XF,
  // with 8 words at a time.
  // レジスタの値を、コマンドの形にする（parser.ts を参照）。BP は 61、CP は
  // 08、XF は 10 で、XF は 1 回に 8 ワードずつ。
  const start: number[] = [];
  const bytes = (v: number): void => void start.push(v >>> 24, (v >>> 16) & 255, (v >>> 8) & 255, v & 255);
  for (let reg = 0; reg < 256; reg++) {
    if (ACTIONS.has(reg)) continue;
    start.push(0x61);
    bytes(((reg << 24) | (word(word(0x0c) + 4 * reg) & 0xffffff)) >>> 0);
  }
  for (let reg = 0x30; reg < 0xc0; reg++) {
    start.push(0x08, reg);
    bytes(word(word(0x18) + 4 * reg));
  }
  const xf = (from: number, count: number, at: number): void => {
    for (let i = 0; i < count; i += 8) {
      const n = Math.min(count - i, 8);
      start.push(0x10);
      bytes(((n - 1) << 16) | (from + i));
      for (let k = 0; k < n; k++) bytes(word(at + 4 * (i + k)));
    }
  };
  xf(0, 4096, word(0x24));
  xf(0x1000, XF_REGISTERS, word(0x30));
  while (start.length & 31) start.push(0);
  send(Uint8Array.from(start));

  // Frame by frame: commands up to a memory update, the update, and so on.
  // フレームごとに、メモリ更新の位置までのコマンド、その更新、次のコマンド、と
  // 順に進める。
  for (let i = 0; i < word(0x44); i++) {
    const at = frames + FRAME * i;
    const commands = file.subarray(word(at), word(at) + word(at + 0x08));
    let position = 0;
    for (let k = 0; k < word(at + 0x1c); k++) {
      const update = word(at + 0x14) + UPDATE * k;
      send(commands.subarray(position, word(update)));
      position = word(update);
      mem.store(word(update + 0x04), file.subarray(word(update + 0x08), word(update + 0x08) + word(update + 0x10)));
    }
    send(commands.subarray(position));
  }
}
