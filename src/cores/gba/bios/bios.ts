/**
 * The functions of the BIOS, and how they are called.
 *
 * == In steps ==
 *
 * On the console, a function is ordinary code, and an interrupt can come after
 * each of its instructions. Copying 100 KB takes many lines of the picture,
 * and the handler that changes colors for each line has to run meanwhile. So a
 * function here can't simply do everything at once. It does a small piece, and
 * says whether it is finished. If not, the CPU executes the same instruction
 * again, and between two instructions there may be an interrupt.
 *
 * Where a function is has to be remembered from one step to the next, and it
 * may only be kept in the CPU's registers. The interrupt handler might call the
 * very same function, but whatever it does, it leaves the registers as they
 * were. It also means that savestates need nothing extra. R11 is 0 when a
 * function begins, and it is free to use, along with R0 to R3. R12 is the
 * function's number.
 *
 * == Time ==
 *
 * Accesses to memory cost what they cost. Everything else that the original
 * does in between, its loops and comparisons, is made up for with `spend`. The
 * numbers are chosen so that common functions take as long as the original's.
 * (Test ROM: mGBA's timing suite, "BIOS Division", "CpuSet".)
 *
 * BIOS の関数と、その呼び出し方。
 *
 * == 少しずつ進める ==
 *
 * 実機では、関数は普通のコードで、どの命令のあとにも割り込みが入れる。100 KB を
 * コピーするには何本もの走査線分の時間がかかり、その間にも、ラインごとに色を
 * 変えるハンドラが動かなければならない。そのため、ここの関数も一度に全部を
 * 済ませるわけにはいかない。少しだけ進めて、終わったかどうかを返す。
 * 終わっていなければ、CPU は同じ命令をもう一度実行する。命令と命令の間なら、
 * 割り込みが入れる。
 *
 * どこまで進んだかは次の回まで覚えておく必要があり、置き場所は CPU の
 * レジスタだけにする。割り込みハンドラが同じ関数を呼ぶことがあっても、
 * レジスタは元どおりにして返すからである。ステートセーブに何も
 * 追加しなくてよいという利点もある。R11 は、関数の始まりでは 0 になっている。
 * R0〜R3 と同じく自由に使ってよい。R12 は関数の番号。
 *
 * == 時間 ==
 *
 * メモリへのアクセスには、普段どおりの時間がかかる。元の BIOS がその
 * 間にするほかのこと（ループや比較）の時間は、`spend` で補う。よく使われる
 * 関数が本物と同じ時間になるように、値を選んである。（テスト ROM: mGBA の
 * timing の"BIOS Division"と"CpuSet"）
 */

import { Access, type Arm7tdmi, Mode } from "../cpu/arm7tdmi";
import { GBA_BIOS_SUM } from "../hardware";
import { backgroundMatrix, spriteMatrix } from "./affine";
import { arcTangent, arcTangent2, divide, divideArm, squareRoot } from "./math";
import { cpuFastSet, cpuSet, registerRamReset } from "./memory";
import { isStart } from "./program";
import { type BiosFunction, PROGRESS, wait } from "./step";
import { midiKeyToFrequency, soundBias, SOUNDBIAS } from "./sound";
import {
  bitUnpack, differences16, differencesVram, differencesWram, huffman, lz77Vram, lz77Wram, runLengthsVram, runLengthsWram,
} from "./unpack";
import { customHalt, halt, interruptWait, stop, vblankWait } from "./wait";

/** The register with the function's number.
 *  関数の番号が入っているレジスタ。 */
const NUMBER = 12;

const FUNCTIONS: Readonly<Record<number, BiosFunction>> = {
  0x00: softReset,
  0x01: registerRamReset,
  0x02: halt,
  0x03: stop,
  0x04: interruptWait,
  0x05: vblankWait,
  0x06: divide,
  0x07: divideArm,
  0x08: squareRoot,
  0x09: arcTangent,
  0x0a: arcTangent2,
  0x0b: cpuSet,
  0x0c: cpuFastSet,
  0x0d: checksum,
  0x0e: backgroundMatrix,
  0x0f: spriteMatrix,
  0x10: bitUnpack,
  0x11: lz77Wram,
  0x12: lz77Vram,
  0x13: huffman,
  0x14: runLengthsWram,
  0x15: runLengthsVram,
  0x16: differencesWram,
  0x17: differencesVram,
  0x18: differences16,
  0x19: soundBias,
  0x1f: midiKeyToFrequency,
  0x25: sendProgram,
  0x26: start,
  0x27: customHalt,
};

/** The CPU has come to one of our special instructions.
 *  CPU が、こちらの特別な命令に来た。 */
export function runBios(cpu: Arm7tdmi, trap: number): boolean {
  if (isStart(trap)) return start(cpu);
  const run = FUNCTIONS[cpu.r[NUMBER]];
  // Numbers without a function do nothing. (The original jumps to whatever
  // follows its table, and usually crashes.)
  // 関数のない番号では何もしない。（本物は表の後ろにあるものへジャンプし、
  // たいてい暴走する）
  return run === undefined || run(cpu);
}

// ---- starting a game / ゲームの開始 --------------------------------------------------

const ROM = 0x08000000;
const LARGE_RAM = 0x02000000;

/**
 * The console as the BIOS leaves it when a game starts. Without the logo: we
 * go straight to the cartridge.
 *
 * ゲームが始まるときに、BIOS が残す本体の状態。ロゴは出さず、そのまま
 * カートリッジへ進む。
 */
export function start(cpu: Arm7tdmi): boolean {
  prepareStacks(cpu);
  cpu.bus.write16(SOUNDBIAS, 0x0200, Access.NonSequential); // the middle, for the logo's sound
                                                            // 出力の真ん中。ロゴの音のため
  // The link cable's lines are general inputs. / 通信ケーブルの線は、普通の入力にしておく。
  cpu.bus.write16(0x04000134, 0x8000, Access.NonSequential);
  cpu.jump(ROM);
  return true;
}

/** Each mode needs a stack of its own. They are at the end of the fast RAM, and
 *  there is only a little space: interrupts have 160 bytes.
 *  モードごとに専用のスタックが必要。高速 RAM の終わりにあり、広くはない。
 *  割り込み用は 160 バイト。 */
function prepareStacks(cpu: Arm7tdmi): void {
  cpu.cpsr = 0xc0 | Mode.Supervisor;
  cpu.r[13] = 0x03007fe0;
  cpu.r[14] = 0;
  cpu.savedStatus = 0;
  cpu.cpsr = 0xc0 | Mode.Irq;
  cpu.r[13] = 0x03007fa0;
  cpu.r[14] = 0;
  cpu.savedStatus = 0;
  cpu.cpsr = Mode.System;
  cpu.r.fill(0, 0, 13);
  cpu.r[13] = 0x03007f00;
}

/** SWI 00h: start the game again, without disturbing the rest of the memory. A
 *  flag says whether it is in the cartridge or was sent into the large RAM.
 *  SWI 00h: ほかのメモリはそのままで、ゲームを最初からやり直す。ゲームが
 *  カートリッジにあるか、大容量の RAM に送られてきたものかは、フラグで
 *  決まる。 */
function softReset(cpu: Arm7tdmi): boolean {
  const { bus } = cpu;
  const inRam = bus.read8(0x03007ffa, 0) !== 0;
  for (let address = 0x03007e00; address < 0x03008000; address += 4) bus.write32(address, 0, 0);
  prepareStacks(cpu);
  cpu.r[14] = inRam ? LARGE_RAM : ROM;
  cpu.jump(cpu.r[14]);
  return true;
}

// ---- the rest / そのほか ---------------------------------------------------------------

/** SWI 0Dh: the sum of all words of the BIOS. A program can find out with it
 *  whether it runs on a GBA or on a DS, whose copy differs in one byte. We say
 *  what a GBA would. The time is an estimate.
 *  SWI 0Dh: BIOS の全ワードの合計。GBA で動いているのか DS で動いているのかを、
 *  これで見分けられる。DS の BIOS は 1 バイトだけ違うため。ここでは GBA の値を
 *  返す。時間は推定。 */
function checksum(cpu: Arm7tdmi): boolean {
  if (cpu.r[PROGRESS] > 0) return wait(cpu);
  cpu.r[0] = GBA_BIOS_SUM;
  return wait(cpu, 7 * (0x4000 / 4));
}

/** SWI 25h, MultiBoot: send a program to other consoles through the link cable.
 *  There is no cable here, so it always fails, which is 1.
 *  SWI 25h、MultiBoot: 通信ケーブルで、ほかの本体にプログラムを送る。ここには
 *  ケーブルがないので、必ず失敗する。失敗は 1。 */
function sendProgram(cpu: Arm7tdmi): boolean {
  cpu.r[0] = 1;
  return true;
}
