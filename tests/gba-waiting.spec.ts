/**
 * Loops that only wait are cut short (src/cores/gba/waiting.ts), and nobody may be
 * able to tell. So each program here runs twice, once with that and once without,
 * and after each picture, everything in the two consoles has to be the same: the
 * time to the cycle, registers, memory, and the sound.
 *
 * 待つだけのループは途中を省く（src/cores/gba/waiting.ts）が、それが外からわかっては
 * ならない。そこで、ここのプログラムはどれも、省く場合と省かない場合の 2 回動かす。
 * 1 画面ごとに、2 つの本体のすべてが同じでなければならない。サイクル単位の時刻、
 * レジスタ、メモリ、そして音声。
 */

import { describe, expect, it } from "vitest";
import { Gba } from "../src/cores/gba/gba";

const ROM = 0x08000000;
const LARGE_RAM = 0x02000000;
const FAST_RAM = 0x03000000;
const REGISTERS = 0x04000000;
/** The variable that the interrupt handler counts up, and R4 points to.
 *  割り込みハンドラが 1 ずつ増やす変数。R4 がここを指す。 */
const VARIABLE = FAST_RAM + 0x100;

/** Acknowledge the interrupt and count it.
 *  割り込みを受け取ったことを知らせ、数える。 */
const HANDLER = [
  0xe3a00404, // mov  r0, #0x04000000
  0xe2800c02, // add  r0, r0, #0x200
  0xe1d010b2, // ldrh r1, [r0, #2]     IF
  0xe1c010b2, // strh r1, [r0, #2]
  0xe3a02403, // mov  r2, #0x03000000
  0xe5921100, // ldr  r1, [r2, #0x100]
  0xe2811001, // add  r1, r1, #1
  0xe5821100, // str  r1, [r2, #0x100]
  0xe12fff1e, // bx   lr
];

/** Wait until the variable is no longer R5, count that in R6, and again.
 *  変数が R5 と違う値になるまで待ち、R6 で数えて、また最初から。 */
const ARM_LOOP = [
  0xe5941000, // ldr  r1, [r4]
  0xe1510005, // cmp  r1, r5
  0x0afffffc, // beq  to the first / 最初へ
  0xe2866001, // add  r6, r6, #1
  0xe1a05001, // mov  r5, r1
  0xeafffff9, // b    to the first / 最初へ
];
const THUMB_LOOP = [
  0x8821, // ldrh r1, [r4]
  0x42a9, // cmp  r1, r5
  0xd0fc, // beq  to the first / 最初へ
  0x3601, // add  r6, #1
  0x000d, // mov  r5, r1
  0xe7f9, // b    to the first / 最初へ
];
/** The same loops with something else in them.
 *  同じループに、ほかのことを加えたもの。 */
const withOneMore = (instruction: number) => [0xe5941000, instruction, 0xe1510005, 0x0afffffb, 0xe2866001, 0xe1a05001, 0xeafffff8];

interface Setting {
  code: readonly number[];
  thumb?: boolean;
  /** Where the program is. / プログラムの置き場所。 */
  at: number;
  /** IE. */
  interrupts: number;
  waitControl?: number;
}

function start({ code, thumb = false, at, interrupts, waitControl = 0 }: Setting): Gba {
  const rom = new Uint8Array(0x1000);
  new Uint32Array(rom.buffer).set(HANDLER, 0x800 / 4);
  const program = new Uint8Array((thumb ? new Uint16Array(code) : new Uint32Array(code)).buffer);
  if (at >= ROM) rom.set(program, at - ROM);
  const gba = new Gba(rom);
  if (at < ROM) program.forEach((byte, i) => gba.pokeRam(at + i, byte));

  const { bus, cpu } = gba;
  const write = (register: number, value: number) => bus.poke(REGISTERS + register, value, 2);
  bus.poke(FAST_RAM + 0x7ffc, ROM + 0x800, 4); // where the BIOS looks for the handler / BIOS がハンドラを探す場所
  write(0x204, waitControl);
  write(0x004, 0x18); // V-blank and H-blank ask for interrupts / VBlank と HBlank が割り込みを要求する
  // Timer 0 plays samples from RAM with a DMA, and asks for interrupts as well.
  // タイマー 0 は、DMA で RAM のサンプルを再生し、割り込みも要求する。
  write(0x084, 0x80);
  write(0x082, 0x0304);
  for (let i = 0; i < 0x400; i++) gba.pokeRam(LARGE_RAM + i, (i * i) & 0xff);
  bus.poke(REGISTERS + 0xbc, LARGE_RAM, 4);
  bus.poke(REGISTERS + 0xc0, REGISTERS + 0xa0, 4);
  write(0xc6, 0xb600);
  write(0x100, 0x10000 - 1237);
  write(0x102, 0xc0);
  write(0x200, interrupts);
  write(0x208, 1);

  cpu.r[4] = VARIABLE;
  cpu.r[5] = cpu.r[6] = cpu.r[7] = 0;
  cpu.thumb = thumb ? 1 : 0;
  cpu.jump(at);
  return gba;
}

/** Run it both ways. How many instructions were executed in each?
 *  2 通りに動かす。それぞれ何個の命令を実行したか。 */
function compare(setting: Setting): { cutShort: number; inFull: number } {
  const consoles = [start(setting), start(setting)];
  consoles[1].cpu.onLoop = null;
  const executed = [0, 0];
  consoles.forEach(({ cpu }, i) => {
    const step = cpu.step.bind(cpu);
    cpu.step = () => {
      executed[i]++;
      step();
    };
  });
  const samples = [new Float32Array(4096), new Float32Array(4096)];
  const unused = new Float64Array(100);
  for (let frame = 0; frame < 8; frame++) {
    const states = consoles.map((gba, i) => {
      gba.runFrame();
      samples[i].fill(0);
      gba.drainSamples(samples[i]);
      // The prefetch counts what has arrived when somebody asks. Ask in both.
      // プリフェッチは、誰かに尋ねられたときに届いた分を数える。両方に尋ねておく。
      gba.bus.describe(unused, 0);
      return Buffer.from(gba.saveState());
    });
    expect(consoles[0].time.now).toBe(consoles[1].time.now);
    expect(states[0].equals(states[1]), `frame ${frame}`).toBe(true);
    expect(samples[0]).toEqual(samples[1]);
  }
  // It has been waiting for something that came. / 待っていたものは来ている。
  expect(consoles[0].cpu.r[6]).toBeGreaterThan(5);
  return { cutShort: executed[0], inFull: executed[1] };
}

const [VBLANK, HBLANK, TIMER] = [1, 2, 8];

describe("a loop that waits is cut short, and nothing else changes", () => {
  it.each<[string, Setting]>([
    ["ARM in fast RAM", { code: ARM_LOOP, at: FAST_RAM, interrupts: VBLANK }],
    ["ARM in large RAM", { code: ARM_LOOP, at: LARGE_RAM + 0x1000, interrupts: VBLANK }],
    ["ARM in the cartridge", { code: ARM_LOOP, at: ROM + 0x200, interrupts: VBLANK }],
    ["ARM in the cartridge, with prefetch", { code: ARM_LOOP, at: ROM + 0x200, interrupts: VBLANK, waitControl: 0x4317 }],
    ["Thumb in fast RAM", { code: THUMB_LOOP, thumb: true, at: FAST_RAM, interrupts: VBLANK, waitControl: 0x4317 }],
    ["Thumb in the cartridge", { code: THUMB_LOOP, thumb: true, at: ROM + 0x200, interrupts: VBLANK }],
    ["Thumb in the cartridge, with prefetch", { code: THUMB_LOOP, thumb: true, at: ROM + 0x200, interrupts: VBLANK, waitControl: 0x4317 }],
    ["three kinds of interrupts", { code: THUMB_LOOP, thumb: true, at: ROM + 0x200, interrupts: VBLANK | HBLANK | TIMER, waitControl: 0x4317 }],
  ])("%s", (_, setting) => {
    const { cutShort, inFull } = compare(setting);
    expect(cutShort).toBeLessThan(inFull / 2);
  });
});

describe("a loop that does something is executed in full", () => {
  it.each([
    ["it counts", 0xe2877001], // add r7, r7, #1
    ["it writes", 0xe5841004], // str r1, [r4, #4]
    ["it looks at the line that is being drawn", 0xe3a00404, 0xe1d070b6], // mov r0, #0x04000000; ldrh r7, [r0, #6]
    ["it reads from the picture chip's memory", 0xe3a00406, 0xe1d070b0], // mov r0, #0x06000000; ldrh r7, [r0]
  ])("%s", (_, ...more) => {
    const code = more.length === 1
      ? withOneMore(more[0] as number)
      : [0xe5941000, ...(more as number[]), 0xe1510005, 0x0afffffa, 0xe2866001, 0xe1a05001, 0xeafffff7];
    const { cutShort, inFull } = compare({ code, at: FAST_RAM, interrupts: VBLANK });
    expect(cutShort).toBe(inFull);
  });
});

it("a savestate from the middle of a waiting loop goes on in the same way", () => {
  const setting: Setting = { code: THUMB_LOOP, thumb: true, at: ROM + 0x200, interrupts: VBLANK | TIMER, waitControl: 0x4317 };
  const original = start(setting);
  for (let i = 0; i < 3; i++) original.runFrame();
  const copy = start(setting);
  for (let i = 0; i < 2; i++) copy.runFrame(); // it is in the same loop already / もう同じループの中にいる
  copy.loadState(original.saveState());
  for (let i = 0; i < 5; i++) {
    original.runFrame();
    copy.runFrame();
  }
  expect(Buffer.from(copy.saveState()).equals(Buffer.from(original.saveState()))).toBe(true);
});
