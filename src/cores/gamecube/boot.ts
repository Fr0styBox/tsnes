/**
 * Starting a game, in place of the boot ROM (which belongs to Nintendo, so
 * there is none here).
 *
 * Each disc has a small program for this, the APPLOADER. The boot ROM loads
 * it to 0x81200000 and gets three functions from it:
 *
 *   init(print)                       prepare
 *   main(&address, &length, &offset)  what to load next? 0: nothing more
 *   close()                           returns where the game starts
 *
 * They are called here on the emulated processor, with a function in
 * TypeScript in the place of the boot ROM. The apploader also puts the file
 * table where the game will look for it. What else a game expects to find in
 * the first 256 bytes of memory is written below.
 *
 * All of this takes no time on the machine's clock, and needs no hardware but
 * the disc's contents. From then on, the game reads its files through the disc
 * drive (hw/di.ts).
 *
 * ゲームの起動。実機ではブート ROM の仕事だが、ブート ROM は任天堂のもの
 * なので、ここには入っていない。
 *
 * どのディスクにも、起動のための小さなプログラム、apploader が入っている。
 * ブート ROM はこれを 0x81200000 に読み込み、次の 3 つの関数を受け取る。
 *
 *   init(print)                       準備
 *   main(&address, &length, &offset)  次に読み込むもの。0 なら、もうない
 *   close()                           ゲームの開始アドレスを返す
 *
 * ここでは、エミュレートしたプロセッサの上でこれらを呼び出し、ブート ROM の役は
 * TypeScript の関数が受け持つ。ゲームが探す場所にファイルテーブルを置くのも、
 * apploader の仕事。そのほかに、ゲームがメモリの先頭 256 バイトにあると期待して
 * いる値は、下のコードで書き込む。
 *
 * ここまでの処理は、本体の時計では時間がかからず、ハードウェアもディスクの中身
 * のほかには使わない。この後ゲームは、ディスクドライブ（hw/di.ts）を通して
 * ファイルを読む。
 */

import { newCard } from "./card-files";
import { IDLE_JUMPS } from "./cpu/idle";
import type { GameCube } from "./gamecube";
import { checksum } from "./hw/dsp";
import { CLOCK } from "./hw/machine";
import { CARD_ID_BYTES } from "./hw/settings";
import { CTR, GPR, LR, MSR, RAM_MASK } from "./memory";

/** Where it is on the disc: a header of 32 bytes, then the program.
 *  ディスク上の位置。32 バイトのヘッダがあり、その後にプログラムが続く。 */
const APPLOADER = 0x2440;
/** Special registers for writing the time base.
 *  タイムベース（時計用のカウンタ）に書き込むための特殊レジスタ。 */
const TIME_LOW = 284;
const TIME_HIGH = 285;
const LOAD_ADDRESS = 0x81200000;
/** Functions called from here return to this place, where there's an endless
 *  loop. The boot ROM's memory is free now.
 *  ここから呼び出した関数は、この場所に戻ってくる。そこには無限ループが置いて
 *  ある。ブート ROM のメモリは、もう空いている。 */
const RETURN = 0x81300000;
/** Three words for the results of main(). / main() の結果を入れる 3 ワード。 */
const RESULTS = 0x81300020;
const STACK = 0x81340000;

/**
 * Call a function of the emulated machine. Returns what it returns.
 *
 * All programs for PowerPC agree on how that's done: arguments go in r3, r4,
 * and so on, and the result comes back in r3; r1 points to the stack; and the
 * link register says where to go on afterwards.
 *
 * エミュレートした本体の関数を呼び出し、その戻り値を返す。
 *
 * 呼び出し方は、PowerPC のすべてのプログラムで共通している。引数は r3、r4、…に
 * 順に入れ、結果は r3 に返ってくる。r1 はスタックを指し、戻り先はリンクレジスタ
 * に入れる。
 */
function call(gc: GameCube, address: number, ...args: number[]): number {
  const { i32 } = gc.mem;
  args.forEach((v, i) => (i32[(GPR >> 2) + 3 + i] = v));
  i32[(GPR >> 2) + 1] = STACK;
  i32[LR >> 2] = RETURN | 0;
  i32[CTR >> 2] = address | 0;
  gc.cpu.pc = address;
  // Not on the machine's clock: its time stands still until the game starts.
  // 本体の時計は進めない。ゲームが始まるまで、時間は止まっている。
  for (let i = 0; gc.cpu.pc !== RETURN; i++) {
    if (i > 10_000_000) throw new Error("the apploader doesn't finish");
    gc.cpu.runBlock(1000);
  }
  return i32[(GPR >> 2) + 3];
}

/** What the boot ROM leaves in memory for every program: what kind of console this
 *  is, and what time it is. The machine has to be new.
 *  ブート ROM が、どのプログラムのためにもメモリに残すもの。どういう本体か、今は
 *  何時か。本体は、作ったばかりの状態でなければならない。 */
function prepare(gc: GameCube): void {
  const { mem, disc } = gc;
  const word = (at: number, v: number): void => mem.writePhysical(at, v);
  mem.store(0, disc.read(0, 0x20)); // which game this is / どのゲームか
  word(0x20, 0x0d15ea5e); // "disease": started the normal way / "disease"と読める値: 通常の起動
  word(0x24, 1); // the version of this table / この表の版
  word(0x28, 24 * 1024 * 1024); // memory / メモリの容量
  word(0x2c, 3); // which revision of the machine / 本体の版
  word(0xcc, 0); // NTSC
  word(0xd0, 16 * 1024 * 1024); // ARAM
  word(0xf0, 24 * 1024 * 1024); // memory again: machines for developers have more
                                // もう一度メモリの容量: 開発用の本体ではもっと多い
  word(0xf8, 162_000_000); // the clocks of the bus and the processor / バスとプロセッサのクロック
  word(0xfc, 486_000_000);
  // The processor's time base says what time it is, in ticks since 2000. It's
  // off when the console is, so it's set from the clock with the battery.
  // プロセッサのタイムベースは現在の時刻を表し、2000 年からのティック数になって
  // いる。本体の電源を切ると止まるので、電池で動く時計に合わせて設定する。
  const { settings } = gc.exi;
  const seconds = settings.time + settings.timeOffset;
  const ticks = BigInt(seconds) * BigInt(CLOCK / 12);
  gc.writeSpr(TIME_LOW, Number(BigInt.asIntN(32, ticks)));
  gc.writeSpr(TIME_HIGH, Number(BigInt.asIntN(32, ticks >> 32n)));
  mem.i32[MSR >> 2] = 0x3032; // floats allowed, addresses translated / 浮動小数点を許可、アドレス変換を有効に
  // Exceptions, until the game has handlers: just go back. System calls are
  // used as a way to wait for the data cache.
  // ゲームがハンドラを用意するまでの例外処理。元の場所に戻るだけ。
  // システムコールは、データキャッシュを待つ手段として使われる。
  for (let vector = 0x100; vector < 0x1800; vector += 0x100) word(vector, 0x4c000064); // rfi
}

/** The clock of a console that a movie starts with, in seconds since 2000: noon on
 *  14 September 2001, the day when the console was first sold.
 *  ムービーを始めるときの本体の時計。2000 年からの秒数で、発売日である 2001 年 9 月 14 日
 *  の正午。 */
const MOVIE_TIME = 622.5 * 24 * 60 * 60;
/** Bytes of its memory card: "251 blocks". / そのメモリーカードのバイト数。「251 ブロック」。 */
const MOVIE_CARD = 0x200000;

/** Before boot(): what a movie needs. It has only the buttons, so everything else that a
 *  game can see must be the same whenever it's played: the time, the console's settings, as
 *  they are on a new one, and an empty memory card.
 *  boot()の前に、ムービーに必要な準備をする。ムービーにはボタンの記録しかないので、ほかに
 *  ゲームから見えるものは、いつ再生しても同じでなければならない。時刻、新品と同じ本体の設
 *  定、空のメモリーカードがそれにあたる。 */
export function prepareForMovie({ exi }: GameCube): void {
  exi.settings.time = MOVIE_TIME;
  exi.insert(0, newCard(MOVIE_CARD, new Uint8Array(CARD_ID_BYTES), MOVIE_TIME));
}

/** Load the game from the disc, and set the processor to its first instruction.
 *  ディスクからゲームを読み込み、プロセッサをその最初の命令に合わせる。 */
export function boot(gc: GameCube): void {
  const { mem, disc } = gc;
  const word = (at: number, v: number): void => mem.writePhysical(at, v);
  const read = (at: number): number => mem.readPhysical(at);
  prepare(gc);
  gc.program = `${disc.id}-${disc.version}`;

  // The apploader. Its header says where its first function is, and the length
  // of its two parts, which are loaded in one piece.
  // apploader の読み込み。ヘッダには、最初の関数の場所と、2 つの部分の長さが書
  // かれている。2 つはまとめて読み込む。
  const head = new DataView(disc.read(APPLOADER, 0x20).slice().buffer);
  const [entry, size, trailer] = [0x10, 0x14, 0x18].map((at) => head.getUint32(at));
  mem.store(LOAD_ADDRESS, disc.read(APPLOADER + 0x20, size + trailer));
  word(RETURN & RAM_MASK, 0x48000000); // b .
  word((RETURN & RAM_MASK) + 8, 0x4e800020); // blr: the function that prints / blr: 文字を表示する関数
  // The first function writes the addresses of the three others.
  // 最初の関数は、ほかの 3 つのアドレスを書き込む。
  call(gc, entry, RESULTS, RESULTS + 4, RESULTS + 8);
  const [init, main, close] = [0, 4, 8].map((i) => read(RESULTS + i));
  call(gc, init, RETURN + 8);
  while (call(gc, main, RESULTS, RESULTS + 4, RESULTS + 8)) {
    const [address, length, offset] = [0, 4, 8].map((i) => read(RESULTS + i));
    mem.store(address, disc.read(offset, length));
  }
  gc.cpu.pc = call(gc, close) >>> 0;
  // Loops that only wait, for games where they can't be recognized (cpu/idle.ts).
  // 待つだけのループ。自動では見分けられないゲームのためのもの（cpu/idle.ts）。
  gc.cpu.idleJumps = new Set(IDLE_JUMPS[gc.program]);
  // There is a new program everywhere: the compiler has to forget what it knows.
  // メモリ全体に新しいプログラムが入ったので、コンパイラは今までの情報を捨てな
  // ければならない。
  gc.cpu.onCodeChange(0x80000000, 24 * 1024 * 1024);
}

/** The parts of a program file: up to 7 with code and 11 with data. The header has
 *  three tables: where they are in the file, their addresses, and their lengths.
 *  プログラムファイルの部分。コードが 7 つまで、データが 11 個まで。ヘッダには 3
 *  つの表があり、ファイル内での位置、アドレス、長さが並んでいる。 */
const PARTS = 18;
const ADDRESSES = 0x48;
const LENGTHS = 0x90;
/** Memory that shall be zero (address and length), and the first instruction.
 *  0 にしておくメモリ（アドレスと長さ）と、最初の命令。 */
const ZEROS = 0xd8;
const ENTRY = 0xe0;

/** Is this such a file? Its parts have to be in the file and fit into memory, and the first
 *  instruction in one of them. (It has no mark at the beginning, as other files do.)
 *  そのようなファイルかどうか。どの部分もファイルの中にあり、メモリに収まること、最初の命令
 *  がそのどれかに入っていることを確かめる。（ほかのファイルと違い、先頭に目印はない。） */
export function looksLikeProgram(file: Uint8Array): boolean {
  if (file.length < 0x100) return false;
  const head = new DataView(file.buffer, file.byteOffset);
  const entry = head.getUint32(ENTRY);
  let found = false;
  for (let at = 0; at < 4 * PARTS; at += 4) {
    const [from, address, length] = [head.getUint32(at), head.getUint32(ADDRESSES + at), head.getUint32(LENGTHS + at)];
    if (length === 0) continue;
    if (from + length > file.length || address >>> 28 !== 8 || (address & RAM_MASK) + length > 24 * 1024 * 1024) return false;
    if (entry >= address && entry < address + length) found = true;
  }
  return found;
}

/** Start a program from a file (.dol). Every disc has one of these too, and the
 *  apploader loads it. Programs that people make for the console at home usually
 *  come as such a file, without a disc.
 *  ファイル（.dol）からプログラムを起動する。どのディスクにもこの形式のファイルが 1
 *  つあり、apploader がそれを読み込む。個人が作ったプログラムは、たいてい、ディスク
 *  ではなくこのファイルの形で配られる。 */
export function bootProgram(gc: GameCube, file: Uint8Array): void {
  const { mem } = gc;
  const head = new DataView(file.buffer, file.byteOffset);
  prepare(gc);
  gc.program = `program-${checksum(file).toString(16)}`;
  mem.store(head.getUint32(ZEROS) & RAM_MASK, new Uint8Array(head.getUint32(ZEROS + 4)));
  for (let at = 0; at < 4 * PARTS; at += 4) {
    const length = head.getUint32(LENGTHS + at);
    if (length === 0) continue;
    const from = head.getUint32(at);
    mem.store(head.getUint32(ADDRESSES + at) & RAM_MASK, file.subarray(from, from + length));
  }
  mem.i32[(GPR >> 2) + 1] = STACK;
  gc.cpu.pc = head.getUint32(ENTRY);
  gc.cpu.onCodeChange(0x80000000, 24 * 1024 * 1024);
}
