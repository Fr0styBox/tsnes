/**
 * All of the GameCube's memory and processor state, in one WebAssembly.Memory,
 * so that the interpreter (TypeScript) and the code the recompiler generates
 * (WebAssembly) work on the same bytes. The idea, and the byte order, are those
 * of the N64 core (../n64/memory.ts):
 *
 * == Byte order ==
 *
 * The GameCube is big-endian, the machines this runs on are not. Each aligned
 * 32-bit word is stored in host order, so that words and single precision
 * floats are plain loads. Smaller things sit elsewhere in their word:
 *
 *   word  at a:  u32[a >> 2]
 *   half  at a:  u16[(a ^ 2) >> 1]
 *   byte  at a:  u8[a ^ 3]        (each plus RAM, where RAM starts)
 *
 * A double is two words, first one first, so its halves come out swapped and a
 * 64-bit load has to be rotated by 32. A pair of singles, which the GameCube
 * loads with one instruction, is in the right order as it is.
 *
 * == The RAM window ==
 *
 * There are 24 MB of main memory, seen by programs at 0x80000000 (cached) and
 * 0xC0000000 (not cached, for talking to hardware). We set aside 32 MB, a power
 * of two: "is this address in RAM?" is then a question about a few bits, not
 * about a range, and that question is asked for a third of all instructions.
 * The 8 MB on top don't exist on the real machine, and no working program
 * touches them.
 *
 * ゲームキューブのメモリとプロセッサの状態を、すべて 1 つの WebAssembly.Memory
 * に置く。インタプリタ（TypeScript）と、再コンパイラが生成するコード
 * （WebAssembly）が、同じバイト列を扱えるようにするためだ。この考え方とバイト順
 * は、N64 コアと同じ（../n64/memory.ts）。
 *
 * == バイト順 ==
 *
 * ゲームキューブはビッグエンディアンだが、このエミュレーターが動く機械は違う。
 * そこで、アラインされた 32 ビットのワードを、それぞれホストのバイト順で格納
 * する。こうすれば、ワードと単精度の浮動小数点数は普通にロードできる。それより
 * 小さいものは、ワードの中での位置が変わる。
 *
 *   アドレス a のワード          u32[a >> 2]
 *   アドレス a のハーフワード    u16[(a ^ 2) >> 1]
 *   アドレス a のバイト          u8[a ^ 3]
 *
 * （どれも、RAM の開始位置を示す定数 RAM を a に足して使う。）
 *
 * 倍精度の数は 2 ワードで、上位のワードが先にある。そのため、読むと前半と後半が
 * 入れ替わった形になり、64 ビットのロードでは 32 ビットの回転が必要になる。
 * ゲームキューブが 1 命令でロードする単精度の数の組は、そのままで正しい順に並
 * んでいる。
 *
 * == RAM ウィンドウ ==
 *
 * メインメモリは 24 MB で、プログラムからは 0x80000000（キャッシュあり）と
 * 0xC0000000（キャッシュなし、ハードウェアとのやりとり用）に見える。ここでは 2
 * のべき乗の 32 MB を確保する。すると「このアドレスは RAM か」という判定が、
 * 範囲の比較ではなく、数ビットを調べるだけになる。この判定は、全命令の 3 分の 1
 * で必要になる。上の 8 MB は実機には存在せず、正しく動くプログラムが触ることは
 * ない。
 */

/** What the console has, in bytes, and what we set aside.
 *  本体にある容量と、ここで確保する容量（バイト単位）。 */
export const RAM_SIZE = 24 * 1024 * 1024;
export const RAM_WINDOW = 32 * 1024 * 1024;
export const RAM_MASK = RAM_WINDOW - 1;

/**
 * For an address in cached main memory, address ^ RAM_BASE is the place in
 * RAM. It has none of the bits of RAM_TEST, and any other address has some.
 * Add size - 1 to the test, and it finds misaligned addresses as well.
 *
 * Uncached addresses fail it too and take the long way. Programs use them
 * for hardware, and little else.
 *
 * The constants aren't arbitrary: an ARM processor can have a constant
 * inside of a logical instruction if its ones are next to each other, going
 * around the end if need be. 0x80000000 and 0xfe000003 are such constants.
 *
 * キャッシュありのメインメモリのアドレスでは、address ^ RAM_BASE が RAM の中の
 * 位置になる。その値には RAM_TEST のビットが 1 つも立っておらず、ほかのアドレス
 * では必ずどれかが立つ。RAM_TEST に size - 1 を足しておけば、アラインされてい
 * ないアドレスも見つけられる。
 *
 * キャッシュなしのアドレスもこの判定を通らず、時間のかかる経路に回る。
 * プログラムがそれを使うのは、ほとんどハードウェアに対してだけだ。
 *
 * 定数は適当に選んだものではない。ARM プロセッサでは、1 のビットが隣り合って
 * 並ぶ定数なら（端から反対の端へ回り込んでもよい）、論理命令の中に入れられる。
 * 0x80000000 と 0xfe000003 は、そのような定数である。
 */
export const RAM_BASE = 0x80000000 | 0;
export const RAM_TEST = 0xfe000000 | 0;

/**
 * Where things are. The processor's state comes first: loading a register is
 * the most frequent thing of all, and an offset that is small fits into the
 * instruction. RAM follows after 64 KB. 32 general registers of 32 bits:
 *
 * 各データの場所。最初はプロセッサの状態。レジスタのロードはいちばん頻繁に起こ
 * り、小さなオフセットなら命令の中に収まるからだ。RAM は 64 KB の後から始まる。
 * まず、32 ビットの汎用レジスタが 32 本。
 */
export const STATE = 0;
export const GPR = STATE;
/** 32 floating point registers, each a pair of doubles (see cpu/gekko.ts).
 *  浮動小数点レジスタが 32 本。それぞれが倍精度の数 2 つの組（cpu/gekko.ts を
 *  参照）。 */
export const FPR = STATE + 0x100;
/** The 8 fields of the condition register, 64 bits each (cpu/cr.ts).
 *  コンディションレジスタの 8 つのフィールド。それぞれ 64 ビット（cpu/cr.ts）。 */
export const CR = STATE + 0x300;
/** Link and count register: where to return to from a function, and a counter
 *  for loops. Both can also be the target of a jump.
 *  リンクレジスタとカウントレジスタ。関数から戻る場所と、ループ用のカウンタ。
 *  どちらもジャンプ先として使える。 */
export const LR = STATE + 0x340;
export const CTR = STATE + 0x344;
/** XER is three flags (carry, overflow, and "there was an overflow") and a
 *  number, the length for string instructions. The carry changes all the time
 *  and the others hardly ever, so each has a word of its own.
 *  XER には、3 つのフラグ（キャリー、オーバーフロー、「オーバーフローが
 *  あった」）と、ストリング命令で使う長さがある。キャリーは常に変わるが、ほかは
 *  ほとんど変わらないので、それぞれに 1 ワードを割り当てる。 */
export const XER_CA = STATE + 0x348;
export const XER_SO = STATE + 0x34c;
export const XER_OV = STATE + 0x350;
export const XER_COUNT = STATE + 0x354;
/** The address of the current instruction; the processor's modes, like "are
 *  interrupts allowed?"; and those of the floating point unit.
 *  現在の命令のアドレス、プロセッサのモード（「割り込みを許可するか」など）、
 *  浮動小数点ユニットのモード。 */
export const PC = STATE + 0x358;
export const MSR = STATE + 0x35c;
export const FPSCR = STATE + 0x360;
/** Cycles until something else in the machine needs attention. Whoever executes
 *  instructions counts it down, and stops when it gets to 0 (gamecube.ts).
 *  ほかのハードウェアの処理が必要になるまでのサイクル数。命令を実行する側がこれ
 *  を減らしていき、0 になったら止まる（gamecube.ts）。 */
export const LEFT = STATE + 0x364;
/** 64 bits on their way between compiled code and TypeScript.
 *  コンパイル済みコードと TypeScript の間で受け渡す 64 ビットの値。 */
export const VALUE = STATE + 0x368;
/** Reservation of lwarx/stwcx., a pair of instructions that notices if somebody
 *  else has written to an address in between. Here, only another stwcx. ends it
 *  (see cpu/gekko.ts).
 *  lwarx/stwcx.の予約。この 2 つの命令は組で使い、その間にほかの誰かがアドレス
 *  に書き込んだら、それに気づく。ここで予約を終わらせるのは、別の stwcx.だけ
 *  （cpu/gekko.ts を参照）。 */
export const RESERVED = STATE + 0x370;
/** Not 0 while something wants to interrupt the processor. Bit 0: a device
 *  (hw/pi.ts). Bit 1: the decrementer.
 *  何かがプロセッサに割り込もうとしている間は 0 以外。ビット 0: 周辺装置
 *  （hw/pi.ts）。ビット 1: デクリメンタ。 */
export const PENDING = STATE + 0x374;
/** Bytes waiting in PIPE. / PIPE にたまっているバイト数。 */
export const PIPE_COUNT = STATE + 0x378;
/** For idle loops, see cpu/idle.ts: the last load that wasn't from RAM, and
 *  how many cycles have been skipped.
 *  待ちループ用。cpu/idle.ts を参照。RAM 以外から読んだ最後のロードと、
 *  これまでに飛ばしたサイクル数。 */
export const TOUCHED = STATE + 0x37c;
export const SKIPPED = STATE + 0x3c0;
/** The 16 segment registers. Kept, but not used: see cpu/gekko.ts.
 *  16 本のセグメントレジスタ。値は保持するが、使わない。cpu/gekko.ts を参照。 */
export const SEGMENTS = STATE + 0x380;
/** The other special registers, by number. / そのほかの特殊レジスタ。番号順。 */
export const SPR = STATE + 0x1000;
/** Graphics quantization registers, 8 of them from this number on: formats for
 *  psq_l and psq_st, which load and store pairs of numbers.
 *  グラフィックス量子化レジスタ（GQR）。この番号から 8 本あり、数の組をロードと
 *  ストアする psq_l と psq_st の形式を決める。 */
export const GQR0 = 912;

/** Main memory. After it come the locked cache, and what the emulator itself
 *  needs.
 *  メインメモリ。その後ろに、ロックドキャッシュと、エミュレーター自身が使う領域
 *  が続く。 */
export const RAM = 0x10000;

/** Locked cache: half of the data cache can be turned into 16 KB of very
 *  fast memory, at this address by convention.
 *  ロックドキャッシュ（locked cache）。データキャッシュの半分は、16 KB の非常に
 *  速いメモリに変えられる。アドレスは、慣例としてここになる。 */
export const LOCKED_CACHE = RAM + RAM_WINDOW;
export const LOCKED_CACHE_SIZE = 0x4000;
export const LOCKED_CACHE_ADDRESS = 0xe0000000;

/**
 * Graphics commands on their way: games write them to one address, a few
 * bytes at a time and tens of thousands of times per picture. They collect
 * here, and the hardware (hw/pi.ts) takes them when there are enough. Bytes
 * are in the order in which they were written, big-endian, unlike in RAM.
 *
 * 処理を待つグラフィックスコマンド。ゲームは、1 つのアドレスに数バイトずつ、1
 * 画面あたり何万回も書き込む。それをここにためておき、十分な量になったら
 * ハードウェア（hw/pi.ts）が取り出す。RAM とは違い、バイトは書き込まれた順、
 * つまりビッグエンディアンで並ぶ。
 */
export const PIPE = LOCKED_CACHE + LOCKED_CACHE_SIZE;
export const PIPE_SIZE = 0x8000;

/**
 * Where compiled code is: one word per instruction of the RAM window, 0 or
 * (function << 10 | entry). As big as RAM itself, but pages nobody touches
 * take no real memory, and finding code is a single load.
 *
 * コンパイル済みコードがどこにあるか。RAM ウィンドウの 1 命令につき 1 ワード
 * で、値は 0 か(function << 10 | entry)。RAM と同じ大きさだが、触られないページ
 * は実際のメモリを消費しない。コードは 1 回のロードで見つかる。
 */
export const CODE = LOCKED_CACHE + 0x10000;

/** For the graphics commands: where they are taken apart, and what comes out
 *  (gx/vertices.ts).
 *  グラフィックスコマンド用。コマンドを分解する場所と、その結果を置く場所
 *  （gx/vertices.ts）。 */
export const GRAPHICS = CODE + RAM_WINDOW;
export const GRAPHICS_SIZE = 0x1080000;

/** WebAssembly counts memory in pages of 64 KB.
 *  WebAssembly はメモリを 64 KB のページ単位で数える。 */
export const PAGES = (GRAPHICS + GRAPHICS_SIZE) >>> 16;

export class GameCubeMemory {
  readonly memory: WebAssembly.Memory;
  readonly pages = PAGES;
  // The same bytes, seen as numbers of different kinds.
  // 同じバイト列を、いろいろな種類の数として見たもの。
  readonly u8: Uint8Array;
  readonly u16: Uint16Array;
  readonly u32: Uint32Array;
  readonly i32: Int32Array;
  readonly f32: Float32Array;
  readonly f64: Float64Array;

  /** `shared`: other threads can see it as well.
   *  `shared`: ほかのスレッドからも見えるようにする。 */
  constructor(readonly shared = false) {
    this.memory = new WebAssembly.Memory({ initial: PAGES, maximum: PAGES, shared });
    const b = this.memory.buffer;
    this.u8 = new Uint8Array(b);
    this.u16 = new Uint16Array(b);
    this.u32 = new Uint32Array(b);
    this.i32 = new Int32Array(b);
    this.f32 = new Float32Array(b);
    this.f64 = new Float64Array(b);
  }

  /** Add a graphics command to those that wait, 1 to 4 bytes of it. True if
   *  it's time to take them away: the pipe is full but for a few bytes.
   *  Compiled code does the same without calling this (jit/cpu-code.ts).
   *  待っているグラフィックスコマンドの後ろに、1〜4 バイトを追加する。取り出す
   *  時期なら、つまりパイプの空きが残りわずかなら true。コンパイル済みコード
   *  は、これを呼ばずに同じことをする（jit/cpu-code.ts）。 */
  pushPipe(size: number, v: number): boolean {
    const { u8, u32 } = this;
    const n = u32[PIPE_COUNT >> 2];
    for (let i = 0; i < size; i++) u8[PIPE + n + i] = v >>> (8 * (size - 1 - i));
    u32[PIPE_COUNT >> 2] = n + size;
    return n + size > PIPE_SIZE - 64;
  }

  // For hardware, which uses real addresses: 0 is the start of RAM. (Those that
  // programs use work as well: what is different is above RAM_MASK.)
  // ハードウェア用。ハードウェアは物理アドレスを使い、0 が RAM の先頭になる。
  // （プログラムが使うアドレスでも動く。違うのは RAM_MASK より上のビットだけ
  // だから。）

  /** The word at an address that is a multiple of 4.
   *  4 の倍数のアドレスにあるワード。 */
  readPhysical(at: number): number {
    return this.u32[(RAM + (at & RAM_MASK)) >> 2];
  }
  writePhysical(at: number, v: number): void {
    this.u32[(RAM + (at & RAM_MASK)) >> 2] = v;
  }
  /** Copy bytes into RAM, which has them in another order.
   *  バイト列を RAM にコピーする。RAM の中では並び順が違う。 */
  store(at: number, bytes: Uint8Array): void {
    for (let i = 0; i < bytes.length; i++) this.u8[(RAM + ((at + i) & RAM_MASK)) ^ 3] = bytes[i];
  }
  /** Copy bytes out of RAM, into the order in which programs see them.
   *  RAM からバイト列をコピーし、プログラムから見える順に並べる。 */
  load(at: number, length: number): Uint8Array {
    const out = new Uint8Array(length);
    for (let i = 0; i < length; i++) out[i] = this.u8[(RAM + ((at + i) & RAM_MASK)) ^ 3];
    return out;
  }
}
