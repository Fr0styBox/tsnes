/**
 * Runs programs of the DSP one instruction after the other. What an instruction
 * does is defined here; the compiler (compiler.ts) has to do exactly the same.
 *
 * == Two instructions in one ==
 *
 * An instruction has 16 bits, some a second word with an address or number. Most
 * calculations need only the upper half of their word. The lower half then has a
 * second instruction that moves data, and both happen at the same time:
 *
 *   mulac'ldn  ax0, ac0 : ax0.h, ax1.h, @ar0
 *
 * adds the last product to ac0, multiplies the halves of ax0, and loads two
 * factors for the next multiplication. With one of these per sample and weight,
 * a filter needs a single instruction, repeated by a loop.
 *
 * "At the same time" means that both see the registers as they were before. So the
 * second one (second()) runs first, but only makes notes of what it has loaded,
 * and that is written after the calculation. See `late`.
 *
 * == Loops ==
 *
 * `bloop` puts the address of its last instruction and a counter on two
 * stacks, and the return address on that of calls. From then on, the DSP compares each
 * address with that, without any instruction for it, and goes back. So the end of a
 * loop costs no time.
 *
 * == Which instruction is it? ==
 *
 * The names used in comments are those of scripts/disassemble-dsp.ts, which also
 * has the bits of all of them. Letters in a comment such as `001d` are register
 * numbers.
 *
 * DSP のプログラムを、1 命令ずつ実行する。各命令の動作は、ここで定義されて
 * いる。コンパイラ（compiler.ts）は、これとまったく同じ動作をしなければなら
 * ない。
 *
 * == 1 つで 2 つ分の命令 ==
 *
 * 命令は 16 ビットで、アドレスや数を入れた 2 ワード目が続くものもある。計算命令の
 * ほとんどは、ワードの上位半分しか使わない。下位半分にはデータを動かす 2 つ目の
 * 命令が入り、両方が同時に実行される。
 *
 *   mulac'ldn  ax0, ac0 : ax0.h, ax1.h, @ar0
 *
 * これは、前の積を ac0 に足し、ax0 の上下を掛け、次の掛け算で使う因数を 2 つロー
 * ドする。サンプルと重みの 1 組につきこれを 1 回行えばよいので、フィルターは、
 * ループで繰り返す 1 命令で書ける。
 *
 * 「同時に」とは、どちらの命令からも、実行前のレジスタが見えるということ。そこで、
 * 2 つ目の命令（second()）を先に実行し、ロードした値は控えておくだけにして、計算の
 * 後で書き込む。`late` を参照。
 *
 * == ループ ==
 *
 * `bloop` は、ループの最後の命令のアドレスと回数を 2 つのスタックに積み、戻り先を
 * 呼び出し用のスタックに積む。以後、DSP はすべてのアドレスをこれと比べ、一致すれ
 * ば先頭に戻る。そのための命令はいらないので、ループの終わりに時間はかからない。
 *
 * == 命令の見分け方 ==
 *
 * コメント中の命令名は scripts/disassemble-dsp.ts のもので、すべての命令のビット
 * 列もそこにある。コメントに `001d` のように書いてある文字は、レジスタの番号。
 */

import { DspState, PORTS, R, RAM_WORDS, ROM, Signal, Sr, TABLE, TABLE_WORDS, wrapped } from "./state";

/** The registers from ff00 on (ports.ts). / ff00 からのレジスタ（ports.ts）。 */
export interface Ports {
  read(port: number): number;
  write(port: number, v: number): void;
}

/** Reasons to interrupt a program, by the number of their entry at the start of the
 *  instructions: each has two words there, enough for a jump.
 *  プログラムに割り込む理由。値は、命令メモリの先頭にある入り口の番号。入り口は 2
 *  ワードずつで、ジャンプ命令がちょうど入る。 */
export const enum Exception {
  RawReadEnd = 3, RawWriteEnd = 4, //  the end of a sound was reached: see ports.ts
  SampleEnd = 5, //                    音の終わりに達した。ports.ts を参照
  Nudge = 7, //                        the main processor wants something / メインプロセッサからの割り込み
  /** Not one of the DSP's: the instructions have changed, so leave compiled code.
   *  DSP の例外ではない。命令が書き換わったので、コンパイルしたコードを終える。 */
  NewCode = 8,
}

const TWO_POW_40 = 0x10000000000;
const signed16 = (v: number): number => (v << 16) >> 16;

export class DspInterpreter extends DspState {
  ports: Ports = { read: () => 0, write: () => {} };
  /** The last instruction was a jump, a call or a return that was taken.
   *  前の命令が、実際に飛んだジャンプ、呼び出し、リターンのどれかだった。 */
  jumped = false;
  /** The program said `halt`. / プログラムが `halt` を実行した。 */
  halted = false;

  /** What the second instruction loads, until the first one is done: registers and
   *  values. -1: nothing.
   *  2 つ目の命令がロードしたもの。1 つ目が終わるまで控えておく。レジスタと値。
   *  -1 は「なし」。 */
  private late0 = -1;
  private value0 = 0;
  private late1 = -1;
  private value1 = 0;

  override reset(): void {
    super.reset();
    this.halted = false;
  }

  /** Run `count` instructions, and those up to the next jump. Only jumps are looked at
   *  because that costs compiled code (compiler.ts) less, and both have to
   *  stop at the same place. It ends earlier with `halt`, or if the ROM is entered
   *  (the caller has that). Returns how many it were.
   *  `count` 個の命令と、その次のジャンプまでを実行する。ジャンプのときにだけ調べるの
   *  は、コンパイルしたコード（compiler.ts）の負担を減らすため。両者は同じ場所で止まる
   *  必要がある。`halt` か、ROM に入ったとき（ROM は呼び出し側にある）は、その前に終わ
   *  る。実行した数を返す。 */
  run(count: number): number {
    let done = 0;
    while (this.pc < ROM && !this.halted) {
      if (this.waiting) this.except();
      this.step();
      done++;
      if (this.jumped && done >= count) break;
    }
    return done;
  }

  /** Enter an exception, if one is waiting and allowed: remember where we were
   *  and the status, and allow no other until the program returns (`rti`).
   *  許可された例外が待っていれば、それに入る。今の場所とステータスを保存し、
   *  プログラムが戻る（`rti`）まで、ほかの例外を許可しない。 */
  except(): void {
    this.waiting &= 0xff; // the bits above only make compiled code return / それより上のビットは、コンパイルしたコードを終わらせるためだけのもの
    const sr = this.r[R.Sr];
    const allowed = (sr & Sr.Interrupts ? 0x7f : 0) | (sr & Sr.Nudges ? 1 << Exception.Nudge : 0);
    const possible = this.waiting & allowed;
    if (!possible) return;
    const which = 31 - Math.clz32(possible);
    this.waiting &= ~(1 << which);
    this.push(R.Calls, this.pc);
    this.push(R.Data, sr);
    this.pc = 2 * which;
    this.r[R.Sr] &= ~(which === Exception.Nudge ? Sr.Nudges : Sr.Interrupts);
  }

  // ---- memory / メモリ ------------------------------------------------------------

  load(address: number): number {
    if (address < RAM_WORDS) return this.data[address];
    if (address >= PORTS) return this.ports.read(address & 0xff);
    return address < TABLE + TABLE_WORDS ? this.data[address] : 0;
  }
  store(address: number, v: number): void {
    this.signals[Signal.Changed] = 1;
    if (address < RAM_WORDS) this.data[address] = v;
    else if (address >= PORTS) this.ports.write(address & 0xff, v);
  }
  /** Of the instructions. What is in the ROM isn't known here.
   *  命令メモリから読む。ROM の内容は、ここではわからない。 */
  private loadCode(address: number): number {
    return address < RAM_WORDS ? this.code[address] : 0;
  }
  /** The word after the instruction. / 命令の次のワード。 */
  private next(): number {
    const v = this.loadCode(this.pc);
    this.pc = (this.pc + 1) & 0xffff;
    return v;
  }
  /** Move address `n`: 0 stay, 1 down, 2 up, 3 by ix.
   *  アドレス `n` を動かす。0 そのまま、1 減らす、2 増やす、3 ix の分だけ。 */
  private move(n: number, how: number): void {
    if (!how) return;
    const { r } = this;
    r[n] = wrapped(r[n], how === 1 ? -1 : how === 2 ? 1 : signed16(r[R.Ix + n]), r[R.Wr + n]);
  }

  // ---- flags / フラグ ---------------------------------------------------------------

  /** For a result of 40 bits. `more`: Carry, and Overflow.
   *  40 ビットの結果について。`more`: Carry と Overflow。 */
  private flags(v: number, more = 0): void {
    const low = v | 0;
    const top = low >>> 30;
    this.r[R.Sr] = (this.r[R.Sr] & ~Sr.Flags) | more
      | (v === 0 ? Sr.Zero : v < 0 ? Sr.Negative : 0) | (v !== low ? Sr.Large : 0) | (top === 0 || top === 3 ? Sr.Small : 0);
  }
  /** For one of 16 bits. `large` is about the accumulator that it's in.
   *  16 ビットの結果について。`large` は、それが入っているアキュムレータの状態。 */
  private flags16(v: number, large: boolean): void {
    const top = (v & 0xffff) >>> 14;
    this.r[R.Sr] = (this.r[R.Sr] & ~Sr.Flags)
      | (v & 0xffff ? (v & 0x8000 ? Sr.Negative : 0) : Sr.Zero) | (large ? Sr.Large : 0) | (top === 0 || top === 3 ? Sr.Small : 0);
  }
  /** After `a` + `b` gave `sum`, cut to 40 bits. Carry: too large as numbers without
   *  a sign. Overflow: as numbers with one, so that the sign is wrong.
   *  `a` + `b` を 40 ビットに切り詰めた `sum` について。Carry: 符号なしの数として大き
   *  すぎた。Overflow: 符号付きの数として大きすぎ、符号が間違っている。 */
  private added(a: number, b: number, sum: number): void {
    this.flags(sum, (unsigned(a) > unsigned(sum) ? Sr.Carry : 0) | overflow(a < 0, b < 0, sum < 0));
  }
  /** For `a` - `b`, Carry is the opposite of a borrow.
   *  `a` - `b` では、Carry は桁借りの反対。 */
  private subtracted(a: number, b: number, rest: number): void {
    this.flags(rest, (unsigned(a) >= unsigned(rest) ? Sr.Carry : 0) | overflow(a < 0, b > 0, rest < 0));
  }

  private add(d: number, v: number): void {
    const before = this.acc(d);
    this.setAcc(d, before + v);
    this.added(before, v, this.acc(d));
  }
  private subtract(d: number, v: number): void {
    const before = this.acc(d);
    this.setAcc(d, before - v);
    this.subtracted(before, v, this.acc(d));
  }
  private compare(a: number, b: number): void {
    this.subtracted(a, b, cut(a - b));
  }
  /** Set an accumulator, and the flags for it. / アキュムレータと、そのフラグをセットする。 */
  private set(d: number, v: number, more = 0): void {
    this.setAcc(d, v);
    this.flags(this.acc(d), more);
  }
  /** Set only its middle, by a logic operation. / 論理演算の結果を、中央だけに入れる。 */
  private setMiddle(d: number, v: number): void {
    this.r[R.AcM + d] = v;
    const all = this.acc(d);
    this.flags16(v, all !== (all | 0));
  }

  /** Is a condition true? By its 4 bits. / 条件は成り立つか。4 ビットの番号で表す。 */
  private condition(cc: number): boolean {
    const sr = this.r[R.Sr];
    const less = !(sr & Sr.Overflow) !== !(sr & Sr.Negative);
    const zero = (sr & Sr.Zero) !== 0;
    let yes: boolean;
    switch (cc >> 1) {
      case 0: yes = !less; break; // ge, l
      case 1: yes = !less && !zero; break; // g, le
      case 2: yes = !zero; break; // nz, z
      case 3: yes = !(sr & Sr.Carry); break; // nc, c
      case 4: yes = !(sr & Sr.Large); break;
      case 5: yes = (sr & (Sr.Large | Sr.Small)) !== 0 && !zero; break;
      case 6: yes = !(sr & Sr.Matches); break; // lnz, lz
      default: return cc === 15 || (sr & Sr.Overflow) !== 0; // always, o
    }
    return cc & 1 ? !yes : yes;
  }

  // ---- products / 積 ----------------------------------------------------------------

  /** Most numbers are fractions with 15 bits, from -1 to 1, so a product has 30, and
   *  doubling it makes 31: one bit less to shift. Lower halves of longer numbers
   *  have no sign, if a mode says so.
   *  数はたいてい小数部 15 ビットの小数（-1〜1）なので、積の小数部は 30 ビットに
   *  なる。2 倍すれば 31 ビットになり、後でシフトする必要がない。長い数の下位半分
   *  は、モードによって符号なしになる。 */
  private times(a: number, b: number): number {
    return a * b * (this.r[R.Sr] & Sr.Single ? 1 : 2);
  }
  private factor(n: number, canBeUnsigned: boolean): number {
    const v = this.r[n];
    return canBeUnsigned && this.r[R.Sr] & Sr.Unsigned ? v : signed16(v);
  }
  /** ax0.l or ax0.h by ax1.l or ax1.h. / ax0.l か ax0.h と、ax1.l か ax1.h の積。 */
  private crossed(s: number, t: number): number {
    return this.times(this.factor(R.AxL + 2 * s, !s), this.factor(R.AxL + 1 + 2 * t, !t));
  }
  /** Without the lower 16 bits, rounded to the nearest, and to even in the middle.
   *  下位 16 ビットを落として、最も近い値に丸める。ちょうど中間なら偶数にする。 */
  private static rounded(v: number): number {
    const half = Math.floor(v / 0x10000) & 1 ? 0x8000 : 0x7fff;
    return Math.floor((v + half) / 0x10000) * 0x10000;
  }

  // ---- instructions / 命令 ----------------------------------------------------------

  step(): void {
    const { r } = this;
    this.jumped = false;
    this.execute(this.next());
    if (r[R.LoopCount] && r[R.LoopEnd] === ((this.pc - 1) & 0xffff) && r[R.LoopEnd]) {
      if (--r[R.LoopCount]) this.pc = r[R.Calls];
      else {
        this.pop(R.Calls);
        this.pop(R.LoopEnd);
        this.pop(R.LoopCount);
      }
    }
  }

  /** Leave out the next instruction. / 次の命令を飛ばす。 */
  private skip(): void {
    if (isLong(this.next())) this.next();
  }
  private repeat(count: number, end: number): void {
    if (count) {
      this.push(R.Calls, this.pc);
      this.push(R.LoopEnd, end);
      this.push(R.LoopCount, count);
    } else {
      this.pc = end;
      this.skip();
    }
  }
  private jump(to: number): void {
    this.pc = to;
    this.jumped = true;
  }
  private call(to: number): void {
    this.push(R.Calls, this.pc);
    this.jump(to);
  }

  private execute(op: number): void {
    // Loads go by the mode from before, even if the first instruction changes it.
    // 1 つ目の命令がモードを変えても、ロードは変わる前のモードに従う。
    const wide = this.r[R.Sr] & Sr.Wide;
    switch (op >> 12) {
      case 0: return this.control(op);
      case 1: return this.immediate(op);
      case 2: return this.short(op);
      case 3:
        this.second(op & 0x7f);
        this.logic(op);
        break;
      default:
        this.second(op & 0xff);
        if (op < 0x8000) this.sum(op);
        else this.multiply(op);
    }
    // What the second instruction has loaded.
    // 2 つ目の命令がロードしたもの。
    if (this.late0 >= 0) {
      this.writeRegister(this.late0, this.value0, wide);
      this.late0 = -1;
      if (this.late1 >= 0) {
        this.writeRegister(this.late1, this.value1, wide);
        this.late1 = -1;
      }
    }
  }

  /** 0...: jumps, loops, and numbers in the next word.
   *  0...: ジャンプ、ループ、次のワードにある数を使うもの。 */
  private control(op: number): void {
    const { r } = this;
    const low = op & 0xff;
    if (op >= 0x0800) return this.writeRegister(R.AxL + ((op >> 8) & 7), (low << 24) >> 24); // lris
    const d = (op >> 8) & 1;
    switch (op >> 9) {
      case 2: return this.add(d, ((low << 24) >> 24) * 0x10000); // addis
      case 3: return this.compare(this.acc(d), ((low << 24) >> 24) * 0x10000); // cmpis
      case 0: {
        if (d) return;
        const n = op & 31;
        switch (low >> 5) {
          case 0: {
            const at = op & 3;
            if (low >= 0x10) r[at] = wrapped(r[at], signed16(r[R.Ix + ((op >> 2) & 3)]), r[R.Wr + at]); // addarn
            else if (low >= 0x0c) r[at] = wrapped(r[at], signed16(r[R.Ix + at]), r[R.Wr + at], true); // subarn
            else if (low >= 0x04) this.move(at, low >> 2); // dar, iar
            return;
          }
          case 1:
            if (low !== 0x21) return;
            this.halted = true;
            this.pc = (this.pc - 1) & 0xffff;
            return;
          case 2: return this.repeat(this.readRegister(n), this.pc); // loop
          case 3: { // bloop
            const count = this.readRegister(n);
            return this.repeat(count, this.next());
          }
          case 4: return this.writeRegister(n, this.next()); // lri
          case 6: return this.writeRegister(n, this.load(this.next())); // lr
          case 7: { // sr
            const v = this.readRegister(n);
            return this.store(this.next(), v);
          }
        }
        return;
      }
    }
    const middle = R.AcM + d;
    switch (low >> 4) {
      case 0x0: return this.add(d, signed16(this.next()) * 0x10000); // addi
      case 0x2: return this.setMiddle(d, r[middle] ^ this.next()); // xori
      case 0x4: return this.setMiddle(d, r[middle] & this.next()); // andi
      case 0x6: return this.setMiddle(d, r[middle] | this.next()); // ori
      case 0x8: return this.compare(this.acc(d), signed16(this.next()) * 0x10000); // cmpi
      case 0xa: return this.matches((r[middle] & this.next()) === 0); // andf
      case 0xc: { // andcf
        if ((low & 0xfe) === 0xca) return this.shiftBy(0, -r[R.AcM + 1], low === 0xcb); // lsrn, asrn: positive to the right / 正なら右
        const bits = this.next();
        return this.matches((r[middle] & bits) === bits);
      }
      case 0x1: { // ilrr
        const at = op & 3;
        this.writeRegister(middle, this.loadCode(r[at]));
        return this.move(at, (op >> 2) & 3);
      }
    }
    const yes = this.condition(op & 15);
    switch (low >> 4) {
      case 0x7: if (!yes) this.skip(); return; // if
      case 0x9: { // j
        const to = this.next();
        if (yes) this.jump(to);
        return;
      }
      case 0xb: { // call
        const to = this.next();
        if (yes) this.call(to);
        return;
      }
      case 0xd: case 0xf: // ret, rti
        if (!yes) return;
        if (low & 0x20) r[R.Sr] = this.pop(R.Data);
        this.jump(this.pop(R.Calls));
    }
  }
  private matches(yes: boolean): void {
    this.r[R.Sr] = yes ? this.r[R.Sr] | Sr.Matches : this.r[R.Sr] & ~Sr.Matches;
  }

  /** 1...: numbers in the instruction, moving registers, and loads and stores with an
   *  address from a register.
   *  1...: 命令の中の数を使うもの、レジスタ間のコピー、レジスタのアドレスを使う
   *  ロードとストア。 */
  private immediate(op: number): void {
    const { r } = this;
    const low = op & 0xff;
    switch ((op >> 8) & 15) {
      case 0x0: return this.repeat(low, this.pc); // loopi
      case 0x1: return this.repeat(low, this.next()); // bloopi
      case 0x2: r[R.Sr] &= ~(1 << ((op & 7) + 6)); return; // sbclr
      case 0x3: r[R.Sr] |= 1 << ((op & 7) + 6); return; // sbset
      case 0x4: case 0x5: { // lsl, lsr, asl, asr
        const d = (op >> 8) & 1;
        const by = op & 63;
        return low & 0x40 ? this.right(d, (64 - by) & 63, low >= 0xc0) : this.set(d, this.acc(d) * 2 ** by);
      }
      case 0x6: return this.store(PORTS | low, this.next()); // si
      case 0x7: { // jr, callr
        const to = R.Ar + ((op >> 5) & 7);
        if (!this.condition(op & 15)) return;
        if (op & 0x10) this.call(r[to]);
        else this.jump(r[to]);
        return;
      }
      case 0x8: case 0x9: { // lrr
        const at = (op >> 5) & 3;
        this.writeRegister(op & 31, this.load(r[at]));
        return this.move(at, (op >> 7) & 3);
      }
      case 0xa: case 0xb: { // srr
        const at = (op >> 5) & 3;
        this.store(r[at], this.readRegister(op & 31));
        return this.move(at, (op >> 7) & 3);
      }
      default: return this.writeRegister((op >> 5) & 31, this.readRegister(op & 31)); // mrr
    }
  }

  /** 2...: loads and stores with half an address; `page` has the other.
   *  2...: アドレスの半分だけを持つロードとストア。もう半分は `page` にある。 */
  private short(op: number): void {
    const at = (this.r[R.Page] << 8) | (op & 0xff);
    const n = (op >> 8) & 7;
    if (op < 0x2800) this.writeRegister(R.AxL + n, this.load(at)); // lrs
    else if (op >= 0x2c00) this.store(at, this.readRegister(R.AcL + (n & 3))); // srs
    else if (n < 2) this.store(at, this.r[R.AcH + n]); // srsh
  }

  /** Shift to the right, with the sign (`asr`) or zeros (`lsr`) coming in.
   *  右シフト。上から符号が入る（`asr`）か、0 が入る（`lsr`）。 */
  private right(d: number, by: number, withSign: boolean): void {
    const v = this.acc(d);
    this.set(d, Math.floor((withSign ? v : unsigned(v)) / 2 ** by));
  }
  /** By a number of 7 bits with a sign: positive to the left. Its lowest value, -64,
   *  does nothing.
   *  符号付き 7 ビットの数だけシフトする。正なら左。最小の値 -64 では何もしない。 */
  private shiftBy(d: number, by: number, withSign: boolean): void {
    const n = by & 63 ? (by << 25) >> 25 : 0;
    if (n <= 0) this.right(d, -n, withSign);
    else this.set(d, this.acc(d) * 2 ** n);
  }

  /** 3...: bits. The second instruction has only 7 bits here.
   *  3...: ビットの演算。ここでは、2 つ目の命令は 7 ビットしかない。 */
  private logic(op: number): void {
    const { r } = this;
    const d = (op >> 8) & 1;
    const a = r[R.AcM + d];
    const other = r[R.AcM + 1 - d];
    const factor = r[R.AxH + ((op >> 9) & 1)];
    switch (((op >> 9) & 7) | ((op & 0x80) >> 4)) {
      case 0x0: case 0x1: return this.setMiddle(d, a ^ factor); // xorr
      case 0x2: case 0x3: return this.setMiddle(d, a & factor); // andr
      case 0x4: case 0x5: return this.setMiddle(d, a | factor); // orr
      case 0x6: return this.setMiddle(d, a & other); // andc
      case 0x7: return this.setMiddle(d, a | other); // orc
      case 0x8: return this.setMiddle(d, a ^ other); // xorc
      case 0x9: return this.setMiddle(d, ~a); // not
      case 0xa: case 0xb: return this.shiftBy(d, factor, false); // lsrnrx
      case 0xc: case 0xd: return this.shiftBy(d, factor, true); // asrnrx
      case 0xe: return this.shiftBy(d, other, false); // lsrnr
      default: return this.shiftBy(d, other, true); // asrnr
    }
  }

  /** 4... to 7...: sums. / 4...〜7...: 和。 */
  private sum(op: number): void {
    const { r } = this;
    const d = (op >> 8) & 1;
    const s = (op >> 9) & 3;
    switch (op >> 11) {
      case 0x8: return this.add(d, signed16(r[R.AxL + s]) * 0x10000); // addr
      case 0x9: // addax, add, addp
        return this.add(d, s < 2 ? this.ax(s) : s === 2 ? this.acc(1 - d) : this.product);
      case 0xa: return this.subtract(d, signed16(r[R.AxL + s]) * 0x10000); // subr
      case 0xb: // subax, sub, subp
        return this.subtract(d, s < 2 ? this.ax(s) : s === 2 ? this.acc(1 - d) : this.product);
      case 0xc: return this.set(d, signed16(r[R.AxL + s]) * 0x10000); // movr
      case 0xd: // movax, mov, movp
        return this.set(d, s < 2 ? this.ax(s) : s === 2 ? this.acc(1 - d) : this.product);
      case 0xe:
        if (s < 2) return this.add(d, r[R.AxL + s]); // addaxl
        return this.add(d, s === 2 ? 0x10000 : 1); // incm, inc
      default:
        if (s < 2) return this.subtract(d, s === 0 ? 0x10000 : 1); // decm, dec
        if (s === 2) { // neg
          const v = this.acc(d);
          this.setAcc(d, -v);
          return this.subtracted(0, v, this.acc(d));
        }
        return this.set(d, -this.product); // movnp
    }
  }

  /** 8... to f...: products, and a few others. Those that also do something with an
   *  accumulator use the product from before.
   *  8...〜f...: 積と、そのほかいくつか。アキュムレータも扱う命令は、前の積を使
   *  う。 */
  private multiply(op: number): void {
    const { r } = this;
    const d = (op >> 8) & 1;
    const s = (op >> 12) & 1;
    const t = (op >> 11) & 1;
    switch (op >> 13) {
      case 4: // 8..., 9...
        if (op >= 0x9000 || (op & 0x0700) === 0x0100) break;
        return this.special((op >> 8) & 15, op);
      case 5: // a..., b...
        if ((op & 0x0700) === 0x0100) break;
        this.withProduct((op >> 9) & 3, d);
        this.product = this.crossed(s, t);
        return;
      case 6: { // c..., d...
        if ((op & 0x0700) === 0x0100) {
          const v = signed16(r[R.AxH + s]) * 0x10000; // cmpaxh
          return this.compare(this.acc(t), v);
        }
        const v = this.times(signed16(r[R.AcM + s]), signed16(r[R.AxH + t]));
        this.withProduct((op >> 9) & 3, d);
        this.product = v;
        return;
      }
      default: { // e..., f...
        const [a, b] = [(op >> 9) & 1, d];
        switch ((op >> 10) & 7) {
          // Unlike mulx, these always see factors with a sign.
          // mulx と違い、因数を常に符号付きとして扱う。
          case 0: this.product += this.times(signed16(r[R.AxL + 2 * a]), signed16(r[R.AxL + 1 + 2 * b])); return; // maddx
          case 1: this.product -= this.times(signed16(r[R.AxL + 2 * a]), signed16(r[R.AxL + 1 + 2 * b])); return; // msubx
          case 2: this.product += this.times(signed16(r[R.AcM + a]), signed16(r[R.AxH + b])); return; // maddc
          case 3: this.product -= this.times(signed16(r[R.AcM + a]), signed16(r[R.AxH + b])); return; // msubc
          case 4: // lsl16, madd
            if (a) this.product += this.times(signed16(r[R.AxL + d]), signed16(r[R.AxH + d]));
            else this.set(d, this.acc(d) * 0x10000);
            return;
          case 5: // lsr16, msub
            if (a) this.product -= this.times(signed16(r[R.AxL + d]), signed16(r[R.AxH + d]));
            else this.right(d, 16, false);
            return;
          case 6: { // addpaxz
            const before = this.product;
            const v = DspInterpreter.rounded(before) + signed16(r[R.AxH + a]) * 0x10000;
            this.setAcc(d, v);
            const sum = this.acc(d);
            return this.flags(sum, unsigned(cut(before)) > unsigned(sum) ? Sr.Carry : 0);
          }
          default: // clrl, movpz
            return this.set(d, DspInterpreter.rounded(a ? this.product : this.acc(d)));
        }
      }
    }
    // 8 to b, with 001 below: / 8〜b で、その下が 001 のもの:
    if ((op & 0x0700) === 0x0100) {
      const n = t;
      switch (op >> 12) {
        case 0x8: return this.set(n, 0); // clr
        case 0x9: return this.right(n, 16, true); // asr16
        case 0xa: { // abs
          const v = this.acc(n);
          return this.set(n, v < 0 ? -v : v);
        }
        default: return this.flags(this.acc(n)); // tst
      }
    }
    // mul: the halves of ax0, or of ax1. / mul: ax0、または ax1 の上下を掛ける。
    this.withProduct((op >> 9) & 3, d);
    this.product = this.times(signed16(r[R.AxL + t]), signed16(r[R.AxH + t]));
  }

  /** What is done with the last product: 0 nothing, 1 mvz, rounded, 2 ac, add, 3 mv.
   *  Adding doesn't set Carry or Overflow here, unlike addp.
   *  前の積をどうするか。0 何もしない、1 mvz（丸める）、2 ac（足す）、3 mv。addp と
   *  違い、足しても Carry と Overflow はセットされない。 */
  private withProduct(how: number, d: number): void {
    if (how === 1) this.set(d, DspInterpreter.rounded(this.product));
    else if (how === 2) this.set(d, this.acc(d) + this.product);
    else if (how === 3) this.set(d, this.product);
  }

  /** 80 to 8f. */
  private special(which: number, op: number): void {
    const { r } = this;
    switch (which) {
      case 0x2: return this.compare(this.acc(0), this.acc(1)); // cmp
      case 0x3: { // mulaxh
        const v = signed16(r[R.AxH]);
        this.product = this.times(v, v);
        return;
      }
      case 0x4: // clrp. The two parts of the middle make 0 together.
                // clrp。中央の 2 つの部分は、足すと 0 になる。
        r[R.ProdL] = 0;
        r[R.ProdM] = 0xfff0;
        r[R.ProdH] = 0xff;
        r[R.ProdM2] = 0x10;
        return;
      case 0x5: return this.flags(this.product); // tstprod. Its parts can make more than 40 bits / tstprod。各部分の和は 40 ビットを超えることがある
      case 0x6: case 0x7: return this.flags16(r[R.AxH + (op >> 8 & 1)], false); // tstaxh
      case 0xa: r[R.Sr] &= ~Sr.Single; return; // m2
      case 0xb: r[R.Sr] |= Sr.Single; return; // m0
      case 0xc: r[R.Sr] &= ~Sr.Unsigned; return; // clr15
      case 0xd: r[R.Sr] |= Sr.Unsigned; return; // set15
      case 0xe: r[R.Sr] &= ~Sr.Wide; return; // set16
      case 0xf: r[R.Sr] |= Sr.Wide; return; // set40
    } // the others do nothing / ほかは何もしない
  }

  /** The second instruction, in the lower byte. Stores and new addresses don't disturb
   *  the first one; loads wait.
   *  下位バイトにある 2 つ目の命令。ストアとアドレスの変更は、1 つ目の命令に影響
   *  しない。ロードは後まで待つ。 */
  private second(op: number): void {
    const { r } = this;
    const at = op & 3;
    if (op >= 0xc0) {
      const how = op & 4 ? 3 : 2;
      const other = op & 8 ? 3 : 2;
      const first = at === 3 ? (op >> 5) & 1 : at;
      const v = this.load(r[first]);
      // Two loads at once need two parts of the RAM, which has parts of 1024 words.
      // In the same one, both get the first.
      // 2 つを同時にロードするには、RAM の別々の部分にある必要がある。RAM は 1024
      // ワードずつに分かれていて、同じ部分なら、両方とも 1 つ目の値になる。
      const w = r[first] >> 10 === r[3] >> 10 ? v : this.load(r[3]);
      if (at === 3) { // 'ldax
        this.late0 = R.AxH + ((op >> 4) & 1);
        this.late1 = R.AxL + ((op >> 4) & 1);
      } else { // 'ld
        this.late0 = op & 0x20 ? R.AxH : R.AxL;
        this.late1 = (op & 0x10 ? R.AxH : R.AxL) + 1;
      }
      this.value0 = v;
      this.value1 = w;
      this.move(first, how);
      this.move(3, other);
    } else if (op >= 0x80) { // 'ls, 'sl
      const from = op & 2 ? 3 : 0;
      // If both have the same address, what is stored is also what is loaded.
      // 両方のアドレスが同じなら、ストアした値がそのままロードされる。
      this.store(r[3 - from], this.readRegister(R.AcM + (op & 1)));
      this.late0 = R.AxL + ((op >> 4) & 3);
      this.value0 = this.load(r[from]);
      this.move(0, op & 4 ? 3 : 2);
      this.move(3, op & 8 ? 3 : 2);
    } else if (op >= 0x40) { // 'l
      this.late0 = R.AxL + ((op >> 3) & 7);
      this.value0 = this.load(r[at]);
      this.move(at, op & 4 ? 3 : 2);
    } else if (op >= 0x20) { // 's
      this.store(r[at], this.readRegister(R.AcL + ((op >> 3) & 3)));
      this.move(at, op & 4 ? 3 : 2);
    } else if (op >= 0x10) { // 'mv
      this.late0 = R.AxL + ((op >> 2) & 3);
      this.value0 = this.readRegister(R.AcL + (op & 3));
    } else this.move(at, op >> 2); // 'dr, 'ir, 'nr
  }
}

/** Does this instruction have a second word? / 2 ワードの命令か。 */
export function isLong(op: number): boolean {
  const kind = (op >> 4) & 15;
  switch (op >> 8) {
    case 0x00: return (kind >= 6 && kind < 10) || kind >= 12; // bloop, lri, lr, sr
    case 0x02: case 0x03: // addi ... andcf, j, call; but not lsrn, asrn, ilrr, if, ret, rti
      return (kind % 2 === 0 ? kind < 14 : kind === 9 || kind === 11) && (op & 0xfe) !== 0xca;
    case 0x11: case 0x16: return true; // bloopi, si
    default: return false;
  }
}

/** As if it had no sign. / 符号なしの数として読む。 */
const unsigned = (v: number): number => (v < 0 ? v + TWO_POW_40 : v);
/** Cut off what doesn't fit into 40 bits, and find the sign.
 *  40 ビットに収まらない部分を切り捨て、符号を付ける。 */
function cut(v: number): number {
  const rest = v - Math.floor(v / TWO_POW_40) * TWO_POW_40;
  return rest >= TWO_POW_40 / 2 ? rest - TWO_POW_40 : rest;
}
/** Two numbers with the same sign gave one with the other.
 *  同じ符号の 2 つの数から、違う符号の結果が出た。 */
const overflow = (a: boolean, b: boolean, sum: boolean): number => (a === b && a !== sum ? Sr.Overflow | Sr.Overflowed : 0);
