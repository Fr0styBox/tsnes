/**
 * What the GameCube's sound processor, the DSP, consists of: its memory and its
 * registers.
 *
 * A DSP ("digital signal processor") is made for one kind of work: multiply
 * long rows of numbers by others and add up the products. This one can do a
 * multiplication, an addition, a load and a store in a single cycle, 81 million
 * times per second. It's a small world of its own: it sees neither the main
 * memory nor the main processor, only what is copied to it, and mails (ports.ts).
 *
 * == Memory ==
 *
 * It counts in words of 16 bits, not in bytes, and has separate address spaces for
 * instructions and data:
 *
 *   instructions  0000-0fff RAM    8000-8fff ROM (rom.ts)
 *   data          0000-0fff RAM    1000-17ff ROM with tables    ff00-ffff ports
 *
 * == Registers ==
 *
 * There are 32, of 16 bits each, and nearly all have a special purpose:
 *
 *   ar0-3   addresses. Instructions can change them as they use them.
 *   ix0-3   steps, to be added to those
 *   wr0-3   where they wrap around: see wrapped()
 *   st0-3   the tops of four small stacks: return addresses, data, and for
 *           loops the address of the last instruction and how often to go
 *   ac0-1   accumulators, two sums of 40 bits. Each has three registers: h with the
 *           upper 8 bits, m and l.
 *   ax0-1   two factors of 32 bits, h and l
 *   prod    the last product, 40 bits. The multiplier doesn't finish the last
 *           addition: the middle is in two parts, m1 and m2.
 *   page    the upper half of the address for short loads and stores
 *   sr      status: flags of the last result, and modes
 *
 * All of it is in a single WebAssembly memory, because compiled code (compiler.ts)
 * uses it, too.
 *
 * ゲームキューブのサウンドプロセッサ DSP を構成するもの。メモリとレジスタ。
 *
 * DSP（デジタルシグナルプロセッサ）は、1 種類の仕事のために作られている。長く
 * 並んだ数に別の数を掛け、その積を足していくことである。この DSP は、掛け算、
 * 足し算、ロード、ストアを 1 サイクルでまとめて実行でき、それを毎秒 8100 万回
 * 繰り返す。小さな独立した世界で、メインメモリもメインプロセッサも見えない。
 * 見えるのは、コピーされてきたデータと、メールだけ（ports.ts）。
 *
 * == メモリ ==
 *
 * バイトではなく、16 ビットのワード単位で数える。命令とデータでは、アドレス空間
 * が別になっている。
 *
 *   命令    0000-0fff RAM    8000-8fff ROM（rom.ts）
 *   データ  0000-0fff RAM    1000-17ff 表の入った ROM    ff00-ffff ポート
 *
 * == レジスタ ==
 *
 * 16 ビットのものが 32 個あり、ほとんどに決まった用途がある。
 *
 *   ar0-3   アドレス。命令は、使うのと同時に値を変えられる
 *   ix0-3   それに足す増分
 *   wr0-3   どこで折り返すか。wrapped()を参照
 *   st0-3   4 つの小さなスタックの一番上。戻り先アドレス、データ、ループの最後の
 *           命令のアドレス、ループの残り回数
 *   ac0-1   アキュムレータ。40 ビットの和が 2 つ。それぞれ 3 つのレジスタに分か
 *           れ、h が上位 8 ビット、その下が m と l
 *   ax0-1   32 ビットの因数が 2 つ。h と l に分かれる
 *   prod    最後の積。40 ビット。乗算器は最後の足し算を済ませないので、中央の
 *           部分が m1 と m2 の 2 つに分かれている
 *   page    短いロードとストアで使う、アドレスの上位半分
 *   sr      ステータス。最後の結果のフラグと、モード
 *
 * これらはすべて、1 つの WebAssembly メモリに置く。コンパイルしたコード
 * （compiler.ts）も同じものを使うため。
 */

/** Registers by number, as instructions name them.
 *  命令の中で使われる、レジスタの番号。 */
export const enum R {
  Ar = 0, Ix = 4, Wr = 8,
  Calls = 12, Data = 13, LoopEnd = 14, LoopCount = 15, // st0-3
  AcH = 16, Page = 18, Sr = 19,
  ProdL = 20, ProdM = 21, ProdH = 22, ProdM2 = 23,
  AxL = 24, AxH = 26, AcL = 28, AcM = 30,
}

/** Bits of sr. The first six say something about the last result.
 *  sr のビット。最初の 6 つは、最後の結果について示す。 */
export const enum Sr {
  Carry = 0x01, Overflow = 0x02, Zero = 0x04, Negative = 0x08,
  Large = 0x10, //         doesn't fit into 32 bits / 32 ビットに収まらない
  Small = 0x20, //         its two upper bits (of 32) are the same: could be doubled
                //         （32 ビットの）上位 2 ビットが同じ。2 倍にしても収まる
  Flags = 0x3f,
  Matches = 0x40, //       of a comparison of bits (andf, andcf) / ビットの比較（andf、andcf）が成り立つ
  Overflowed = 0x80, //    Overflow since this was last cleared / 前に消してから Overflow が起きた
  Interrupts = 0x200, //   allow exceptions / 例外を許可する
  Nudges = 0x800, //       allow interrupts by the main processor / メインプロセッサからの割り込みを許可する
  Single = 0x2000, //      products as they are, not doubled / 積を 2 倍にせず、そのまま使う
  Wide = 0x4000, //        "40-bit mode": see readRegister() / 「40 ビットモード」。readRegister()を参照
  Unsigned = 0x8000, //    lower halves are factors without a sign / 下位半分を、符号のない因数として扱う
}

/** Bit 8 is always 0. / ビット 8 は常に 0。 */
export const SR_BITS = 0xfeff;

export const RAM_WORDS = 0x1000;
export const TABLE = 0x1000; //     the ROM with tables, in data / データ側にある、表の入った ROM
export const TABLE_WORDS = 0x800;
export const ROM = 0x8000; //       the ROM with instructions / 命令の入った ROM
export const PORTS = 0xff00;

/** Where things are in the WebAssembly memory, in bytes.
 *  WebAssembly メモリの中での位置（バイト単位）。 */
export const enum At {
  Data = 0x0000, Code = 0x4000, Registers = 0x6000,
  /** What is in the stacks below their tops, and how many that are, a byte for each.
   *  スタックの、一番上より下の内容。続いて、その段数（1 つにつき 1 バイト）。 */
  Stacks = 0x6040, Depths = 0x6080,
  /** Four numbers of 32 bits: see DspState.signals.
   *  32 ビットの数が 4 つ。DspState.signals を参照。 */
  Signals = 0x6090,
  Ports = 0x6100, //   what ports.ts keeps, ff00 to ffff / ports.ts が保持する、ff00〜ffff の値
  Entries = 0x8000, // for each address, where compiled code has it (compiler.ts)
                    // アドレスごとの、コンパイルしたコードでの位置（compiler.ts）
}
/** The places in DspState.signals. / DspState.signals の中での位置。 */
export const enum Signal { Waiting, Changed, Pc, Reason }

/** Levels of each stack. / 各スタックの段数。 */
export const LEVELS = 8;

/**
 * Move an address by `step`, in a ring buffer. `subtract`: by -`step`.
 *
 * Sound comes in endless streams, so a program keeps the last so many
 * samples in a buffer, and when it reaches the end, it goes on at the start. The DSP
 * can do that by itself. The buffer has `last` + 1 words, and ends right before an
 * address where as many lower bits are zero as `last` has bits: one of 48 words can
 * be 10 to 3f, or 50 to 7f. ffff means no buffer at all, as every address
 * wraps around there anyway.
 *
 * What the chip looks at are carries. Going up, there's one into the bit above those
 * of `last` when the address gets past the end, and then it takes back the length.
 * Going down, it adds the length, unless that would get it past the end.
 *
 * リングバッファの中で、アドレスを `step` だけ動かす。`subtract`: -`step` だけ動かす。
 *
 * 音は終わりのない流れなので、プログラムは最近のサンプルをいくつかバッファに置き、
 * 末尾まで来たら先頭に戻る。DSP はこれを自動でできる。バッファは `last` + 1 ワード
 * で、`last` のビット数だけ下位ビットが 0 になるアドレスの直前で終わる。たとえば、
 * 48 ワードのバッファは、10〜3f や 50〜7f に置ける。ffff はバッファなしを表す。どの
 * アドレスも、もともとそこで折り返すため。
 *
 * チップが見るのは桁上がり。増やすときは、アドレスが末尾を越えると、`last` のビッ
 * トのすぐ上のビットに桁上がりが入るので、そのとき長さを引く。減らすときは長さを足
 * すが、それで末尾を越えるなら足さない。
 */
export function wrapped(address: number, step: number, last: number, subtract = false): number {
  const size = last + 1;
  /** The bit above those that `last` has. / `last` のビットの、すぐ上のビット。 */
  const above = 2 << (31 - Math.clz32(last | 1));
  // -x is ~x + 1, and that is how the chip subtracts: it makes a difference to the carries.
  // -x は ~x + 1 で、チップもこのように引き算をする。桁上がりの起き方が変わる。
  const added = subtract ? ~step : step;
  const moved = address + added + (subtract ? 1 : 0);
  // In a sum, a bit is only different from what the two numbers' bits make if a carry
  // came in.
  // 和のビットが、2 つの数の同じ位置のビットから決まる値と違うのは、桁上がりが
  // 入ってきたときだけ。
  const carried = (address ^ added ^ moved) & above;
  if (subtract ? step < 0 && step > -0x8000 : step >= 0) return (carried ? moved - size : moved) & 0xffff;
  const longer = moved + size;
  return (carried && (longer ^ moved) & above ? moved : longer) & 0xffff;
}

export class DspState {
  readonly memory = new WebAssembly.Memory({ initial: 1, maximum: 1 });
  /** What programs see as data below ff00: RAM, then the tables.
   *  プログラムから見た、ff00 より下のデータ。RAM、続いて表。 */
  readonly data = new Uint16Array(this.memory.buffer, At.Data, TABLE + TABLE_WORDS);
  readonly code = new Uint16Array(this.memory.buffer, At.Code, RAM_WORDS);
  readonly r = new Uint16Array(this.memory.buffer, At.Registers, 32);
  /** The next instruction. / 次の命令。 */
  pc = 0;
  /** What compiled code has to know or to say, by `Signal`: exceptions that wait;
   *  whether anything but registers has changed; and when it returns, where it is, and
   *  why.
   *  コンパイルしたコードとのやりとりに使う値。`Signal` で選ぶ。待っている例外、レジ
   *  スタ以外の何かが変わったか、そして、戻ってきたときの場所と理由。 */
  readonly signals = new Int32Array(this.memory.buffer, At.Signals, 4);

  /** The stacks, without their tops, which are registers. Real programs never
   *  come close to the limit.
   *  スタック。一番上はレジスタなので、ここには含まない。実際のプログラムが上限
   *  に近づくことはない。 */
  readonly stacks = new Uint16Array(this.memory.buffer, At.Stacks, 4 * LEVELS);
  readonly depths = new Uint8Array(this.memory.buffer, At.Depths, 4);

  /** As after a reset. / リセット直後の状態にする。 */
  reset(): void {
    this.r.fill(0);
    // No ring buffers, short addresses are those of the ports, 40 bits, and all
    // interrupts are allowed.
    // リングバッファはなし、短いアドレスはポートを指す。40 ビットモードで、割り込み
    // はすべて許可。
    this.r.fill(0xffff, R.Wr, R.Wr + 4);
    this.r[R.Page] = 0xff;
    this.r[R.Sr] = 0x2264;
    this.stacks.fill(0);
    this.depths.fill(0);
    this.signals.fill(0);
    this.pc = 0;
  }

  /** Exceptions that wait until they are allowed, a bit for each (`Exception` in
   *  interpreter.ts).
   *  許可されるのを待っている例外。1 つにつき 1 ビット（interpreter.ts の
   *  `Exception`）。 */
  get waiting(): number {
    return this.signals[Signal.Waiting];
  }
  set waiting(v: number) {
    this.signals[Signal.Waiting] = v;
  }

  /** `stack`: R.Calls, R.Data, R.LoopEnd or R.LoopCount.
   *  `stack`: R.Calls、R.Data、R.LoopEnd、R.LoopCount のどれか。 */
  push(stack: number, v: number): void {
    const i = stack - R.Calls;
    this.stacks[LEVELS * i + (this.depths[i]++ & (LEVELS - 1))] = this.r[stack];
    this.r[stack] = v;
  }
  pop(stack: number): number {
    const i = stack - R.Calls;
    const v = this.r[stack];
    this.r[stack] = this.stacks[LEVELS * i + (--this.depths[i] & (LEVELS - 1))];
    return v;
  }

  /**
   * Read a register as a value to store or to copy.
   *
   * The middle of an accumulator is what programs usually want of a sum: the
   * upper bits are only there so that it can become too large in between. In
   * "40-bit mode", a sum that is still too large when it's stored becomes
   * the largest number, or the smallest. That is a distortion that is hardly
   * heard. Without it, the sign would change, and that cracks.
   *
   * ストアやコピーのために、レジスタの値を読む。
   *
   * プログラムが和から取り出すのは、普通はアキュムレータの中央の部分。上位ビット
   * は、途中で大きくなりすぎてもよいようにあるだけ。「40 ビットモード」では、
   * ストアするときにまだ大きすぎる和は、最大または最小の数になる。このひずみは、
   * ほとんど聞こえない。これがないと符号が変わってしまい、バチッという音がする。
   */
  readRegister(n: number): number {
    const { r } = this;
    if (n >= R.AcM && r[R.Sr] & Sr.Wide) {
      const h = r[R.AcH + n - R.AcM];
      const m = r[n];
      if (h !== (m & 0x8000 ? 0xffff : 0)) return h & 0x80 ? 0x8000 : 0x7fff;
      return m;
    }
    if (n >= R.Calls && n <= R.LoopCount) return this.pop(n); // reading takes it off / 読むと取り除かれる
    return r[n];
  }

  /** Write a register, as loads and copies do. In 40-bit mode, the middle of an
   *  accumulator sets all of it: the value, with its sign above and zeros below.
   *  ロードやコピーと同じように、レジスタに書き込む。40 ビットモードでは、
   *  アキュムレータの中央に書くと全体が決まる。上は符号、下は 0 になる。 */
  writeRegister(n: number, v: number, wide = this.r[R.Sr] & Sr.Wide): void {
    const { r } = this;
    if (n >= R.AcM) {
      r[n] = v;
      if (wide) {
        r[R.AcH + n - R.AcM] = v & 0x8000 ? 0xffff : 0;
        r[R.AcL + n - R.AcM] = 0;
      }
    } else if (n === R.AcH || n === R.AcH + 1) r[n] = (v << 24) >> 24; // 8 bits with a sign / 符号付きの 8 ビット
    else if (n === R.Page || n === R.ProdH) r[n] = v & 0xff;
    else if (n === R.Sr) r[n] = v & SR_BITS;
    else if (n >= R.Calls && n <= R.LoopCount) this.push(n, v);
    else r[n] = v;
  }

  // ---- numbers of 40 bits / 40 ビットの数 -----------------------------------------
  // JavaScript's numbers are exact up to 53 bits, so ordinary arithmetic works.
  // JavaScript の数は 53 ビットまで正確なので、普通の計算ができる。

  acc(n: number): number {
    const { r } = this;
    return ((r[R.AcH + n] << 24) >> 24) * 0x100000000 + r[R.AcM + n] * 0x10000 + r[R.AcL + n];
  }
  /** What doesn't fit is cut off. / 収まらない部分は切り捨てる。 */
  setAcc(n: number, v: number): void {
    const { r } = this;
    r[R.AcL + n] = v;
    r[R.AcM + n] = Math.floor(v / 0x10000);
    r[R.AcH + n] = (Math.floor(v / 0x100000000) << 24) >> 24;
  }
  ax(n: number): number {
    return (this.r[R.AxH + n] << 16) | this.r[R.AxL + n];
  }
  get product(): number {
    const { r } = this;
    return ((r[R.ProdH] << 24) >> 24) * 0x100000000 + (r[R.ProdM] + r[R.ProdM2]) * 0x10000 + r[R.ProdL];
  }
  set product(v: number) {
    const { r } = this;
    r[R.ProdL] = v;
    r[R.ProdM] = Math.floor(v / 0x10000);
    r[R.ProdH] = Math.floor(v / 0x100000000) & 0xff;
    r[R.ProdM2] = 0;
  }
}
