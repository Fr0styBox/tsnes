/**
 * Waiting, without keeping the CPU busy.
 *
 * A game has some 280,000 cycles for each picture, and is often done after half
 * of them. What it should do then is halt the CPU, which saves batteries, until
 * the picture has been drawn.
 *
 * CPU を働かせずに待つ。
 *
 * ゲームには 1 画面につき約 280,000 サイクルの時間があり、その半分で
 * 済んでしまうことも多い。残りの時間は、画面が描き終わるまで CPU を
 * 止めておくのがよい。電池の節約になる。
 */

import { Access, type Arm7tdmi } from "../cpu/arm7tdmi";
import { PROGRESS, spend } from "./step";

const HALTCNT = 0x04000301;
const IME = 0x04000208;
/** Here a game's handler notes which interrupts it has seen: IF itself has been
 *  cleared by then. (03007FF8, reached as in program.ts.)
 *  ゲームのハンドラは、受け取った割り込みをここに記録する。その時点で、IF
 *  はもう消されているため。（03007FF8。program.ts と同じ方法で届く） */
const SEEN = 0x03fffff8;

function sleep(cpu: Arm7tdmi, stop: boolean): void {
  cpu.bus.write8(HALTCNT, stop ? 0x80 : 0, Access.NonSequential);
}

/** SWI 02h, Halt: until any interrupt that is enabled in IE.
 *  SWI 02h、Halt: IE で選んだ割り込みのどれかが来るまで。 */
export function halt(cpu: Arm7tdmi): boolean {
  spend(cpu, 7);
  sleep(cpu, false);
  return true;
}

/** SWI 03h, Stop: switch off nearly everything. Only a button, the cartridge or
 *  the link cable can end it. Games use it as "sleep mode".
 *  SWI 03h、Stop: ほとんどすべてをオフにする。解除できるのは、ボタン、
 *  カートリッジ、通信ケーブルだけ。ゲームの「スリープモード」はこれを使う。 */
export function stop(cpu: Arm7tdmi): boolean {
  spend(cpu, 7);
  sleep(cpu, true);
  return true;
}

/** SWI 27h, CustomHalt: one of the two, as R2 says.
 *  SWI 27h、CustomHalt: R2 に応じて、上の 2 つのどちらか。 */
export function customHalt(cpu: Arm7tdmi): boolean {
  spend(cpu, 7);
  cpu.bus.write8(HALTCNT, cpu.r[2] & 0xff, Access.NonSequential);
  return true;
}

/** What IntrWait does next, in R11.
 *  IntrWait が次にすること。R11 に入れる。 */
const enum Next {
  Begin = 0,
  /** It has slept. / 一度眠った。 */
  WakeUp,
  Look,
}

/**
 * SWI 04h, IntrWait: until one of the interrupts in R1. If R0 is 0, one that the
 * handler has already seen counts, too.
 *
 * Other interrupts also wake the CPU. Their handlers run, and then we are back
 * here, see that it wasn't the right one, and sleep again.
 *
 * The time from waking up to the return is exact. Programs use it to get in step
 * with a timer. (Test ROM: mGBA's timer suite.)
 *
 * SWI 04h、IntrWait: R1 で選んだ割り込みのどれかが来るまで。R0 が 0 なら、
 * ハンドラがすでに受け取ったものも数に入れる。
 *
 * ほかの割り込みでも CPU は起きる。そのハンドラが動いたあとここに戻ってきて、
 * 待っているものではなかったとわかると、また眠る。
 *
 * 起きてから戻るまでの時間は正確にしてある。タイマーと歩調を合わせるために使う
 * プログラムがある。（テスト ROM: mGBA のタイマーのテスト）
 */
export function interruptWait(cpu: Arm7tdmi): boolean {
  const { r } = cpu;
  const next = r[PROGRESS] as Next;
  if (next === Next.WakeUp) {
    // The interrupt itself takes a moment longer to get through than waking up
    // does. The original uses it for a jump, and is interrupted after that.
    // 割り込み自体が届くのは、起きるよりも少し遅い。本物はその間に
    // ジャンプをし、そのあとで割り込まれる。
    spend(cpu, 2);
    r[PROGRESS] = Next.Look;
    return false;
  }
  if (next === Next.Begin) spend(cpu, 6);
  const seen = takeSeen(cpu, r[1]);
  if (seen && !(next === Next.Begin && r[0] !== 0)) {
    spend(cpu, 4);
    return true;
  }
  spend(cpu, 4);
  r[PROGRESS] = Next.WakeUp;
  sleep(cpu, false);
  return false;
}

/**
 * Has the handler seen one of these? If so, take note, and clear it.
 *
 * Nothing may come between looking and clearing, or an interrupt could get
 * lost. The original switches off IME for these few cycles. For us it is all one
 * step, so nothing can.
 *
 * ハンドラが、このうちのどれかを受け取ったか。受け取っていれば、それを記録から
 * 消す。
 *
 * 見ることと消すことの間には、何も入ってはいけない。割り込みが 1 つ
 * 失われるおそれがある。本物は、この数サイクルの間だけ IME をオフにする。
 * ここでは 1 回で済ませるので、何も入らない。
 */
function takeSeen(cpu: Arm7tdmi, wanted: number): boolean {
  const { bus } = cpu;
  spend(cpu, 5);
  const seen = bus.read16(SEEN, Access.NonSequential);
  spend(cpu, 3);
  if (seen & wanted) bus.write16(SEEN, seen & ~wanted, Access.NonSequential);
  spend(cpu, 1);
  bus.write8(IME, 1, Access.NonSequential);
  spend(cpu, 3);
  return (seen & wanted) !== 0;
}

/** SWI 05h, VBlankIntrWait: until the picture is finished. The most frequently
 *  called of all.
 *  SWI 05h、VBlankIntrWait: 画面を描き終えるまで。最もよく呼ばれる関数。 */
export function vblankWait(cpu: Arm7tdmi): boolean {
  if (cpu.r[PROGRESS] === 0) {
    cpu.r[0] = 1;
    cpu.r[1] = 1;
  }
  return interruptWait(cpu);
}
