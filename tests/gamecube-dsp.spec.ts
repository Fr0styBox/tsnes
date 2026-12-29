/**
 * The GameCube's DSP (src/cores/gamecube/dsp/): the interpreter against results from
 * Dolphin, and compiled code against the same. See gamecube_dsp_golden.ts for how that's
 * done. Then a small sound program of our own, with everything around it: mail,
 * samples, the ROM's mixing, and copying to main memory.
 *
 * ゲームキューブの DSP（src/cores/gamecube/dsp/）。インタプリタを Dolphin の結果と比べ、
 * コンパイルしたコードも同じ結果と比べる。方法は gamecube_dsp_golden.ts を参照。そのほか
 * に、自作の小さなサウンドプログラムを、周辺も含めて動かす。メール、サンプル、ROM の
 * ミキシング、メインメモリへのコピーを使う。
 */

import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { DspJit } from "../src/cores/gamecube/dsp/compiler";
import { DspInterpreter } from "../src/cores/gamecube/dsp/interpreter";
import { RunningProgram } from "../src/cores/gamecube/dsp/running";
import { At } from "../src/cores/gamecube/dsp/state";
import { GameCubeMemory } from "../src/cores/gamecube/memory";
import { CASE_WORDS, dspGolden, playCase, sumsOf } from "./gamecube_dsp_golden";

const golden = dspGolden();
const file = readFileSync(new URL("./gamecube-dsp-golden.bin", import.meta.url));

/** Names of the groups that aren't as on Dolphin. / Dolphin と違う結果になったグループ
 *  の名前。 */
function wrong(play: (c: Uint16Array) => void): string[] {
  const words = golden.words.slice();
  for (let at = 0; at < words.length; at += CASE_WORDS) play(words.subarray(at, at + CASE_WORDS));
  const sums = sumsOf(golden, words);
  return golden.groups.filter((_, i) => sums[i] !== file.readUInt32LE(4 * i)).map((g) => g.name);
}

test("every instruction does what it does on Dolphin", () => {
  expect(file.length).toBe(4 * golden.groups.length);
  const dsp = new DspInterpreter();
  expect(wrong((c) => playCase(dsp, c))).toEqual([]);
});

test("so does compiled code", () => {
  const dsp = new DspInterpreter();
  const jit = new DspJit(dsp);
  expect(wrong((c) => playCase(dsp, c, jit))).toEqual([]);
  expect(jit.compiled).toBeGreaterThan(1000);
});

/** Waits for the address of a buffer, and plays a sound of 5 samples in a circle into
 *  it, at half the volume. Then it waits for an interrupt.
 *  バッファのアドレスを待ち、5 サンプルの音をループさせながら、半分の音量でそこに入れ
 *  る。その後、割り込みを待つ。 */
const PROGRAM: Readonly<Record<number, number[]>> = {
  0x0a: [0x029f, 0x0060], // the end of a sound: j / 音の終わり: j
  0x0e: [0x029f, 0x0070], // interrupted by the main processor / メインプロセッサからの割り込み
  0x10: [
    0x8e00, 0x1305, //                  set16; sbset: allow interrupts / 割り込みを許可する
    0x16fc, 0x8000, 0x16fd, 0x1234, //  si: say 80001234 / si: 80001234 と送る
    0x16fb, 0x0001, //                  si: and interrupt / si: 割り込みを起こす
    0x26fe, 0x02c0, 0x8000, //     0018 lrs ac0.m, andcf: is there a mail? / メールがあるか
    0x029c, 0x0018, //                  jlnz
    0x26fe, 0x2ece, 0x26ff, 0x2ecf, //  the buffer, for the DMA / DMA に渡すバッファの場所
    0x16d1, 0x000a, //                  16 bits / 16 ビット形式
    0x16d4, 0x0000, 0x16d5, 0x0000, //  start / 開始
    0x16d6, 0x0000, 0x16d7, 0x0004, //  end / 終了
    0x16d8, 0x0000, 0x16d9, 0x0000, //  now / 現在位置
    0x16de, 0x0800, //                  gain: 1 / ゲイン: 1
    0x0080, 0x0200, //                  lri ar0
    0x1120, 0x0036, //                  bloopi 32
    0x26dd, 0x1b1e, //             0035 lrs ac0.m from the accelerator, srri / アクセラレータから読む
    0x0080, 0x0200, 0x0081, 0x0240, //  lri: samples, volume, bus, result / lri: サンプル、音量、バス、結果
    0x0082, 0x0280, 0x0083, 0x0280,
    0x009e, 0x4000, 0x00fe, 0x0240, //  one half / 2 分の 1
    0x02bf, 0x81f9, //                  call the ROM / ROM を呼ぶ
    0x16cd, 0x0280, 0x16c9, 0x0001, 0x16cb, 0x0080, // copy the bus / バスをコピーする
    0x16fc, 0xdcd1, 0x16fd, 0x0002,
    0x00de, 0x0300, 0x02a0, 0xffff, // 004f lr ac0.m, andf: has the handler run? / ハンドラが動いたか
    0x029d, 0x004f, //                  jlz
    0x16fc, 0xaaaa, 0x16fd, 0x0001,
    0x0021, //                          halt
  ],
  0x60: [0x16dc, 0x0000, 0x02ff], //            si: go on; rti / si: 続ける、rti
  0x70: [0x0098, 0x0001, 0x00f8, 0x0300, 0x02ff], // lri ax0.l, sr, rti
};

function play(compiled: boolean): { program: RunningProgram; mem: GameCubeMemory; said: string[]; go: () => void } {
  const mem = new GameCubeMemory();
  const words = new Uint8Array(0x100);
  for (const [at, code] of Object.entries(PROGRAM)) code.forEach((op, i) => new DataView(words.buffer).setUint16(2 * (Number(at) + i), op));
  mem.store(0x2000, words);
  const aram = new Uint8Array(1 << 16);
  [100, -200, 300, -400, 500].forEach((v, i) => new DataView(aram.buffer).setInt16(2 * i, v));
  const said: string[] = [];
  let due = false;
  const program = new RunningProgram(mem, aram, {
    say: (mail) => said.push((mail >>> 0).toString(16)), later: () => { due = true; }, interrupt: () => said.push("!"), unread: false,
  }, { takeOver: () => false, restart: () => said.push("restart"), unknown: (what) => said.push(what) });
  program.jit.enabled = compiled;
  program.begin({ from: 0x2000, length: 0x100, to: 0, entry: 0x10, data: 0, dataLength: 0, dataTo: 0 });
  if (compiled) program.jit.compileHere();
  const go = (): void => {
    for (let slices = 0; due && slices < 100; slices++) {
      due = false;
      program.due();
    }
  };
  go();
  return { program, mem, said, go };
}

test("a sound program runs, waits without costing time, and is woken up", () => {
  const states = [false, true].map((compiled) => {
    const { program, mem, said, go } = play(compiled);
    expect(said).toEqual(["80001234", "!"]);
    expect(program.asleep).toBe(true);
    program.hear(0x80001000);
    go();
    expect(said.slice(2)).toEqual(["dcd10002"]);
    const bus = new DataView(mem.load(0x1000, 128).buffer);
    expect(Array.from({ length: 32 }, (_, i) => bus.getInt32(4 * i)))
      .toEqual(Array.from({ length: 32 }, (_, i) => [50, -100, 150, -200, 250][i % 5]));
    // It looks at its own memory now, not at a mailbox.
    // 今度はメールボックスではなく、自分のメモリを調べて待っている。
    expect(program.asleep).toBe(true);
    program.nudge();
    go();
    expect(said.slice(3)).toEqual(["aaaa0001"]);
    expect(program.dsp.halted).toBe(true);
    expect(program.jit.compiled).toBe(compiled ? 1 : 0);
    return { all: new Uint8Array(program.dsp.memory.buffer, 0, At.Depths + 4).slice(), instructions: program.instructions };
  });
  expect(states[1].instructions).toBe(states[0].instructions);
  expect(states[1].all).toEqual(states[0].all);
});
