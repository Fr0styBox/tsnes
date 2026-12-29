/**
 * Copying, filling and clearing memory.
 *
 * メモリのコピー、塗りつぶし、消去。
 */

import { Access, type Arm7tdmi } from "../cpu/arm7tdmi";
import { type BiosFunction, PROGRESS, spend } from "./step";

// R2 for the two copying functions: / 2 つのコピー関数での R2:
const COUNT = 0x1fffff;
/** Don't move on in the source: write the same value everywhere.
 *  転送元を進めず、同じ値をすべての場所に書く。 */
const FILL = 1 << 24;
const WORDS = 1 << 26;

/**
 * What the original needs besides the accesses: before the first piece, for each
 * piece, and after the last. For CpuSet, this follows from three measurements on
 * consoles: alyosha's timing/cpy_data_bios (240 pieces) and timing/dma_from_bios
 * (2), and hw-test's haltcnt (1). For CpuFastSet, from mGBA's timing suite,
 * where the test is called "CpuSet". Filling is an estimate.
 *
 * 本物が、アクセス以外に使う時間。最初の 1 単位の前、1 単位ごと、最後の 1
 * 単位のあと。CpuSet の値は、実機での 3 つの測定から求めた。alyosha の
 * timing/cpy_data_bios（240 単位）と timing/dma_from_bios（2 単位）、hw-test の
 * haltcnt（1 単位）。CpuFastSet の値は mGBA の timing から（この中では、この
 * テストの名前は"CpuSet"になっている）。塗りつぶしの値は推定。
 */
const SET = { before: 33, copy: 9, fill: 7, after: 15 };
const FAST_SET = { before: 27, copy: 7, fill: 5, after: 18 };
/** One cycle of each step is for fetching our special instruction.
 *  1 回ごとに、1 サイクルはこちらの特別な命令を読むのに使う。 */
const FETCH = 1;

/** The functions refuse to read from the BIOS. Otherwise they would be a way
 *  around its protection.
 *  この 2 つの関数は、BIOS から読むことを断る。そうしないと、BIOS の保護を
 *  回避できてしまう。 */
function readsBios(source: number, bytes: number): boolean {
  return (source & 0x0e000000) === 0 || ((source + bytes) & 0x0e000000) === 0;
}

/**
 * SWI 0Bh, CpuSet: copy from R0 to R1. R2 has the number of units, and whether
 * they are 16 or 32 bits, and whether to copy or to fill.
 *
 * R0 and R1 move along, R2 counts down, and R3 has the value for filling.
 *
 * SWI 0Bh、CpuSet: R0 から R1 へコピーする。R2 には、個数と、16 ビット単位か 32
 * ビット単位か、コピーか塗りつぶしかが入っている。
 *
 * R0 と R1 は進み、R2 は減っていく。塗りつぶす値は R3 に入る。
 */
export const cpuSet: BiosFunction = (cpu) => {
  const { r, bus } = cpu;
  const words = (r[2] & WORDS) !== 0;
  const fill = (r[2] & FILL) !== 0;
  const size = words ? 4 : 2;
  // Addresses should be multiples of the size, but the original doesn't make
  // sure of it. Mostly the bus ignores the lowest bits. But the 8-bit memory for
  // saves doesn't, and if the CPU loads 16 bits from an odd address, it turns
  // them around. (Test ROM: mGBA's memory suite.)
  // アドレスは単位の倍数のはずだが、本物はそれを確かめない。ほとんどの場合、
  // 下位のビットはバスが無視する。しかし、8 ビット幅のセーブ用メモリでは
  // 無視されない。また、CPU が奇数アドレスから 16 ビットを読むと、上下の
  // バイトが入れ替わる。（テスト ROM: mGBA の memory）
  const read = (address: number) => {
    if (words) return bus.read32(address, Access.NonSequential);
    const value = bus.read16(address, Access.NonSequential);
    return address & 1 ? (value >>> 8) | (value << 24) : value;
  };

  if (r[PROGRESS] === 0) {
    r[PROGRESS] = 1;
    spend(cpu, SET.before - FETCH);
    if (readsBios(r[0], (r[2] & COUNT) * size)) return true;
    if (fill) r[3] = read(r[0]);
    return false;
  }
  // On the way out, each cycle is a step of its own. The last unit may have
  // started a DMA, and that may put the CPU to sleep. (hw-test's haltcnt does.)
  // 戻るときは、1 サイクルずつ別の回にする。最後の単位で DMA が始まり、それで
  // CPU が眠ることがあるため。（hw-test の haltcnt がそうする）
  if ((r[2] & COUNT) === 0) return r[PROGRESS]++ === SET.after;

  // The accesses come last, because they can have consequences: writing to
  // HALTCNT puts the CPU to sleep at once.
  // アクセスは最後にする。HALTCNT に書いて CPU がすぐに眠るなど、影響が
  // 出ることがあるため。
  spend(cpu, (fill ? SET.fill : SET.copy) - FETCH);
  if (!fill) {
    r[3] = read(r[0]);
    r[0] += size;
  }
  if (words) bus.write32(r[1], r[3], Access.NonSequential);
  else bus.write16(r[1], r[3] & 0xffff, Access.NonSequential);
  r[1] += size;
  r[2]--;
  return false;
};

const block = new Int32Array(8);

/**
 * SWI 0Ch, CpuFastSet: the same, but always eight words at a time. The original
 * uses LDM and STM, which read and write up to 16 registers with one
 * instruction. After the first word, all are in sequence, and the instruction
 * itself has to be fetched only once. The count is rounded up.
 *
 * SWI 0Ch、CpuFastSet: 同じものだが、いつも 8 ワードずつ。本物は LDM と STM を
 * 使う。どちらも、1 命令で最大 16 個のレジスタを読み書きできる。最初のワード
 * 以外は連続アクセスになり、命令自体の読み込みも 1 回で済む。個数は切り上げる。
 */
export const cpuFastSet: BiosFunction = (cpu) => {
  const { r, bus } = cpu;
  const fill = (r[2] & FILL) !== 0;

  if (r[PROGRESS] === 0) {
    r[PROGRESS] = 1;
    spend(cpu, FAST_SET.before - FETCH);
    if (readsBios(r[0], (r[2] & COUNT) * 4)) return true;
    if (fill) r[3] = bus.read32(r[0], Access.NonSequential);
    return false;
  }
  const left = r[2] & COUNT;
  if (left === 0) return r[PROGRESS]++ === FAST_SET.after;

  spend(cpu, (fill ? FAST_SET.fill : FAST_SET.copy) - FETCH);
  if (fill) {
    block.fill(r[3]);
  } else {
    for (let i = 0; i < 8; i++) {
      block[i] = bus.read32(r[0] + 4 * i, i === 0 ? Access.NonSequential : Access.Sequential);
    }
    r[0] += 32;
  }
  for (let i = 0; i < 8; i++) {
    bus.write32(r[1] + 4 * i, block[i], i === 0 ? Access.NonSequential : Access.Sequential);
  }
  r[1] += 32;
  r[2] = (r[2] & ~COUNT) | Math.max(left - 8, 0);
  return false;
};

/** What RegisterRamReset can clear, for bits 0 to 4 of R0. The last 512 bytes of
 *  the fast RAM are spared: the stacks are there.
 *  RegisterRamReset が消せるもの。R0 のビット 0〜4 に対応する。高速 RAM の
 *  最後の 512 バイトは、スタックがあるので残す。 */
const AREAS: readonly [start: number, end: number][] = [
  [0x02000000, 0x02040000],
  [0x03000000, 0x03007e00],
  [0x05000000, 0x05000400],
  [0x06000000, 0x06018000],
  [0x07000000, 0x07000400],
];
const REGISTERS = 0x04000000;

/**
 * SWI 01h, RegisterRamReset: clear memory and registers, as chosen by the bits
 * of R0. Most games do this first.
 *
 * R11 is the address that comes next, and goes through the areas in turn.
 *
 * SWI 01h、RegisterRamReset: R0 のビットで選んだメモリとレジスタを消す。
 * ほとんどのゲームが最初に呼ぶ。
 *
 * R11 は次に消すアドレスで、選んだ領域を順番に進んでいく。
 */
export const registerRamReset: BiosFunction = (cpu) => {
  const { r, bus } = cpu;
  let address = r[PROGRESS];
  if (address === 0) {
    // Switch off the picture
    // 画面をオフにする
    bus.write16(REGISTERS, 0x0080, Access.NonSequential);
    address = nextArea(r[0], 0);
  } else {
    for (let i = 0; i < 8; i++) {
      bus.write32(address + 4 * i, 0, i === 0 ? Access.NonSequential : Access.Sequential);
    }
    spend(cpu, FAST_SET.fill - FETCH);
    address += 32;
    const area = AREAS.findIndex(([, end]) => end === address);
    if (area >= 0) address = nextArea(r[0], area + 1);
  }
  r[PROGRESS] = address;
  if (address !== 0) return false;
  resetRegisters(cpu, r[0]);
  return true;
};

/** Start of the first chosen area from a certain one on. 0: there is none.
 *  ある領域以降で、最初に選ばれている領域の先頭アドレス。0 はもうないことを
 *  表す。 */
function nextArea(chosen: number, from: number): number {
  for (let i = from; i < AREAS.length; i++) if (chosen & (1 << i)) return AREAS[i][0];
  return 0;
}

function resetRegisters(cpu: Arm7tdmi, chosen: number): void {
  const clear = (from: number, to: number) => {
    for (let register = from; register < to; register += 2) set(register, 0);
  };
  const set = (register: number, value: number) => {
    cpu.bus.write16(REGISTERS + register, value, Access.NonSequential);
  };
  if (chosen & 0x20) {
    clear(0x110, 0x130);
    // The link cable's lines, as general inputs
    // 通信ケーブルの線を、普通の入力にする
    set(0x134, 0x8000);
    clear(0x140, 0x15a);
  }
  if (chosen & 0x40) {
    clear(0x60, 0x88);
    set(0x88, 0x0200); // the zero line of the sound / 音声の中心の値
    clear(0x90, 0xa8);
  }
  if (chosen & 0x80) {
    clear(0x04, 0x60);
    // Backgrounds that can be rotated: not rotated, and in their own size.
    // 回転できる背景。回転なし、原寸にしておく。
    for (const scale of [0x20, 0x26, 0x30, 0x36]) set(scale, 0x0100);
    clear(0xb0, 0xe0);
    clear(0x100, 0x110);
    clear(0x130, 0x134);
    clear(0x200, 0x20a);
  }
}
