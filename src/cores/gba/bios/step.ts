/** What all functions of the BIOS have in common. bios.ts explains it.
 *  BIOS のすべての関数に共通するもの。説明は bios.ts にある。 */

import { Access, type Arm7tdmi } from "../cpu/arm7tdmi";

/** One step of a function. True: finished.
 *  関数を 1 回分進める。true なら終わり。 */
export type BiosFunction = (cpu: Arm7tdmi) => boolean;

/** The register in which a function keeps track of where it is. It begins
 *  with 0.
 *  関数が、どこまで進んだかを入れておくレジスタ。最初は 0。 */
export const PROGRESS = 11;

/**
 * Cycles in which the original does something that nobody can see. It would be
 * fetching instructions in that time, so we fetch something as well. That is not
 * the same as doing nothing: if a DMA wants the bus, it has to be waited for.
 * (Test ROM: alyosha's timing/dma_from_bios.)
 *
 * 本物が、外からは見えない何かをしている時間。本物はその間も命令を
 * 読んでいるので、ここでも読む。何もしないのとは違う。DMA がバスを
 * 求めていれば、待たなければならないため。（テスト ROM: alyosha の
 * timing/dma_from_bios）
 */
export function spend(cpu: Arm7tdmi, cycles: number): void {
  for (let i = 0; i < cycles; i++) cpu.bus.fetch32(cpu.r[15], Access.Sequential);
}

/**
 * Give the CPU something to wait for: `cycles` of them, a few at a time, so that
 * interrupts can come in between. For functions whose result is there at once,
 * while the original has to calculate. True: the time is over.
 *
 * A function calls it in its first step with the number of cycles, and in all
 * others without. What is left is kept in R11.
 *
 * CPU に待つ仕事を与える。`cycles` サイクルを少しずつ待つので、途中で割り込みが
 * 入れる。本物は計算に時間がかかるが、こちらでは結果がすぐに出る
 * 関数のためのもの。true なら、時間が過ぎた。
 *
 * 関数は、最初の回にサイクル数を付けて呼び、そのあとの回では付けずに呼ぶ。
 * 残りは R11 に入れておく。
 */
export function wait(cpu: Arm7tdmi, cycles = 0): boolean {
  const { r } = cpu;
  // 1 more, because 0 stands for "not begun".
  // 1 を足すのは、0 が「まだ始まっていない」を表すため。
  if (r[PROGRESS] === 0) r[PROGRESS] = cycles + 1;
  const now = Math.min(r[PROGRESS] - 1, 8);
  if (now > 0) spend(cpu, now - FETCH);
  r[PROGRESS] -= now;
  return r[PROGRESS] === 1;
}

/** One cycle of each step is for fetching our special instruction.
 *  1 回ごとに 1 サイクルは、こちらの特別な命令の読み込みに使われる。 */
export const FETCH = 1;

/** R4 to R10 belong to the game. A function that needs more than R0 to R3 does
 *  what the original does, and what every C function does: it puts them on
 *  the stack first, and gets them back at the end.
 *  R4〜R10 はゲームのもの。R0〜R3 で足りない関数は、本物と同じこと、つまり C
 *  の関数ならどれでもすることをする。先にスタックへ保存しておき、最後に元に
 *  戻す。 */
const FIRST_SAVED = 4;
const SAVED = 7;

export function borrowRegisters(cpu: Arm7tdmi): void {
  const { r, bus } = cpu;
  r[13] -= 4 * SAVED;
  for (let i = 0; i < SAVED; i++) {
    bus.write32(r[13] + 4 * i, r[FIRST_SAVED + i], i === 0 ? Access.NonSequential : Access.Sequential);
  }
}

export function returnRegisters(cpu: Arm7tdmi): void {
  const { r, bus } = cpu;
  for (let i = 0; i < SAVED; i++) {
    r[FIRST_SAVED + i] = bus.read32(r[13] + 4 * i, i === 0 ? Access.NonSequential : Access.Sequential);
  }
  r[13] += 4 * SAVED;
}

/** The functions refuse to read from the BIOS. Otherwise they would be a way
 *  around its protection.
 *  これらの関数は、BIOS から読むことを断る。そうしないと、BIOS の保護を
 *  回避できてしまう。 */
export function readsBios(source: number, bytes: number): boolean {
  return (source & 0x0e000000) === 0 || ((source + bytes) & 0x0e000000) === 0;
}
