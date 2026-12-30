/**
 * The arithmetic parts of the ARM7TDMI: the barrel shifter and the adder.
 *
 * == The barrel shifter ==
 *
 * What sets ARM apart from most processors of its time: the second operand of
 * nearly every instruction passes through a shifter on its way to the ALU, at
 * no extra cost. `ADD r0, r1, r2, LSL #2` computes r1 + r2 * 4 in one cycle,
 * which is how compilers index arrays and multiply by small constants.
 *
 *   LSL  logical shift left      zeros come in from the right
 *   LSR  logical shift right     zeros come in from the left
 *   ASR  arithmetic shift right  copies of the sign bit come in from the left
 *   ROR  rotate right            what falls out on the right comes in left
 *
 * The last bit that fell out goes into the carry flag, if the instruction
 * sets flags and isn't an addition or subtraction, which make their own.
 *
 * The amount is either in the instruction (5 bits: 0-31) or in the lowest
 * byte of a register (0-255). The two treat 0 differently. A register that
 * holds 0 means "leave it alone". In the instruction, LSL #0 means that too,
 * but for the other three it would be a waste, so the encoding is used for
 * something else: LSR #0 and ASR #0 mean 32, and ROR #0 is RRX, a rotation by
 * one through the carry flag.
 *
 * A function here can only return one number. So the result is returned, and
 * the carry is left in `carryOut`.
 *
 * ARM7TDMI の計算を受け持つ部分。バレルシフタと加算器。
 *
 * == バレルシフタ ==
 *
 * ARM が当時のほとんどのプロセッサと違うのは、ほぼすべての命令で、2 番目の
 * オペランドが ALU に入る前にシフタを通ること。しかも余分な時間はかからない。
 * `ADD r0, r1, r2, LSL #2` は r1 + r2 * 4 を 1 サイクルで計算する。
 * コンパイラは、配列の添字の計算や、小さな定数のかけ算にこれを使う。
 *
 *   LSL  論理左シフト    右から 0 が入る
 *   LSR  論理右シフト    左から 0 が入る
 *   ASR  算術右シフト    左から符号ビットのコピーが入る
 *   ROR  右ローテート    右から出たものが左から入る
 *
 * 最後に外へ出たビットはキャリーフラグに入る。ただし、フラグを変える命令で、
 * しかも加算と減算以外の場合に限る。加算と減算は、自分でキャリーを作る。
 *
 * シフトする量は、命令の中（5 ビット、0〜31）か、レジスタの最下位バイト（0〜
 * 255）にある。0 の扱いは両者で違う。レジスタの 0 は「何もしない」を意味する。
 * 命令の中の LSL #0 も同じ意味だが、残りの 3 つで同じことをしても無駄なので、
 * 別の意味に使われている。LSR #0 と ASR #0 は 32 を表し、ROR #0 は RRX、つまり
 * キャリーフラグを通した 1 ビットのローテートになる。
 *
 * ここの関数は値を 1 つしか返せない。そこで、結果を返し、キャリーは `carryOut`
 * に残す。
 */

export const enum Shift {
  LSL,
  LSR,
  ASR,
  ROR,
}

/** Carry (0 or 1) of the latest shift or addition.
 *  直前のシフトか加算のキャリー（0 か 1）。 */
export let carryOut = 0;
/** Overflow (0 or 1) of the latest addition.
 *  直前の加算のオーバーフロー（0 か 1）。 */
export let overflowOut = 0;

/** Shift by an amount from the instruction (0-31).
 *  命令の中にある量（0〜31）でシフトする。 */
export function shiftByImmediate(type: Shift, value: number, amount: number, carryIn: number): number {
  switch (type) {
    case Shift.LSL:
      if (amount === 0) {
        carryOut = carryIn;
        return value;
      }
      carryOut = (value >>> (32 - amount)) & 1;
      return value << amount;
    case Shift.LSR:
      if (amount === 0) {
        // LSR #32
        carryOut = value >>> 31;
        return 0;
      }
      carryOut = (value >>> (amount - 1)) & 1;
      return value >>> amount;
    case Shift.ASR:
      if (amount === 0) {
        // ASR #32: nothing but copies of the sign.
        // ASR #32: 符号のコピーだけが並ぶ。
        carryOut = value >>> 31;
        return value >> 31;
      }
      carryOut = (value >>> (amount - 1)) & 1;
      return value >> amount;
    default:
      if (amount === 0) {
        // RRX: 33 bits in a circle, the carry flag being one of them.
        // RRX: キャリーフラグも含めた 33 ビットを輪にして回す。
        carryOut = value & 1;
        return (value >>> 1) | (carryIn << 31);
      }
      carryOut = (value >>> (amount - 1)) & 1;
      return (value >>> amount) | (value << (32 - amount));
  }
}

/** Shift by the lowest byte of a register (0-255).
 *  レジスタの最下位バイトの量（0〜255）でシフトする。 */
export function shiftByRegister(type: Shift, value: number, amount: number, carryIn: number): number {
  if (amount === 0) {
    carryOut = carryIn;
    return value;
  }
  // JavaScript only looks at the lowest 5 bits of a shift amount, so 32 and
  // more need cases of their own. The ARM has no such limit.
  // JavaScript はシフト量の下位 5 ビットしか見ないので、32 以上は別に扱う
  // 必要がある。ARM にはこの制限がない。
  switch (type) {
    case Shift.LSL:
      if (amount < 32) return shiftByImmediate(type, value, amount, carryIn);
      carryOut = amount === 32 ? value & 1 : 0;
      return 0;
    case Shift.LSR:
      if (amount < 32) return shiftByImmediate(type, value, amount, carryIn);
      carryOut = amount === 32 ? value >>> 31 : 0;
      return 0;
    case Shift.ASR:
      if (amount < 32) return shiftByImmediate(type, value, amount, carryIn);
      carryOut = value >>> 31;
      return value >> 31;
    default:
      amount &= 31;
      if (amount === 0) {
        // A full turn, or several: the value is back where it was, but its top
        // bit was the last to move.
        // 1 周か、それ以上。値は元に戻るが、最後に動いたのは最上位ビット。
        carryOut = value >>> 31;
        return value;
      }
      return shiftByImmediate(type, value, amount, carryIn);
  }
}

/**
 * a + b + carryIn, and the flags of that.
 *
 * This one adder does all of ADD, ADC, SUB, SBC, RSB, RSC, CMP and CMN. To
 * subtract b, it adds NOT b plus one, which is the same thing in two's
 * complement. That explains a peculiarity of ARM: after a subtraction, the
 * carry flag is 1 if there was NO borrow, because it is simply the carry of
 * that addition. (On x86 it is the other way round.)
 *
 * a + b + carryIn と、そのフラグ。
 *
 * ADD、ADC、SUB、SBC、RSB、RSC、CMP、CMN のすべてを、この 1 つの加算器で行う。b
 * を引くには、NOT b に 1 を足したものを足す。2 の補数では、これが引き算と
 * 同じになる。ARM の変わった点もこれで説明がつく。引き算のあと、ボローが
 * *なければ* キャリーフラグは 1 になる。これは、その足し算のキャリーそのもの。
 * （x86 では逆になる）
 */
export function addWithCarry(a: number, b: number, carryIn: number): number {
  const result = (a + b + carryIn) | 0;
  // As unsigned numbers, did the sum pass 2^32? JavaScript's numbers have 53
  // exact bits, so it can simply be computed.
  // 符号なしの数として、和が 2^32 を超えたか。JavaScript の数は 53 ビットまで
  // 正確なので、そのまま計算できる。
  carryOut = (a >>> 0) + (b >>> 0) + carryIn > 0xffffffff ? 1 : 0;
  // As signed numbers, overflow means: both operands have the same sign, and
  // the result has the other one.
  // 符号付きの数としてのオーバーフロー。2 つのオペランドの符号が同じで、
  // 結果だけ符号が違うとき。
  overflowOut = ((a ^ result) & (b ^ result)) >>> 31;
  return result;
}
