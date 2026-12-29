/**
 * The CPU recompiler (src/cores/n64/jit/cpu.ts) against the interpreter.
 *
 * krom's ROMs show that the interpreter is right. Compiled code has to agree
 * with it on every register and byte of memory, and on the time as well: both
 * must stop at the same block after the same number of cycles. Otherwise
 * interrupts would arrive at different moments, and a movie recorded in a
 * browser with one would not replay in a browser with the other.
 *
 * These programs are generated, to reach combinations no real program happens
 * to use: faults in delay slots, code that overwrites itself, FPU registers
 * read in the wrong format. n64-cpu-jit-roms.spec.ts does the same with test
 * ROMs, which use the CPU the way real programs do.
 *
 * CPU の再コンパイラ（src/cores/n64/jit/cpu.ts）をインタプリタと比較する。
 *
 * インタプリタが正しいことは、krom の ROM で確かめている。コンパイル済みコード
 * は、レジスタとメモリの全バイトに加えて、時間でも一致しなければならない。同じ
 * サイクル数の後、同じブロックで止まる必要がある。そうでないと割り込みの届く
 * 時点がずれ、片方を使うブラウザで記録したムービーが、もう片方を使うブラウザ
 * では再生できなくなる。
 *
 * プログラムは自動生成したもので、実際のプログラムではまず現れない組み合わせを
 * 試す。遅延スロットでの例外、自分自身を上書きするコード、違う形式で読まれる
 * FPU レジスタなど。n64-cpu-jit-roms.spec.ts は同じことをテスト ROM で調べる。
 * そちらは、実際のプログラムと同じように CPU を使う。
 */

import { describe, expect, it } from "vitest";
import { CPU_GPR } from "../src/cores/n64/memory";
import { N64 } from "../src/cores/n64/n64";
import { cop, ENTRY, itype, type Options, randomProgram, randomRegisters, Rng, rtype, startingPoints } from "./n64_cpu_gen";

/** Registers in memory, from the first GPR to the last FPR.
 *  メモリ上のレジスタ。最初の GPR から最後の FPR まで。 */
const REGISTERS = [CPU_GPR, CPU_GPR + 0x300] as const;
/** As much of RDRAM as the generated programs use.
 *  RDRAM のうち、生成したプログラムが使う範囲。 */
const MEMORY = 0x200000;

function blankMachine(jit: boolean): N64 {
  const rom = new Uint8Array(0x2000);
  rom.set([0x80, 0x37, 0x12, 0x40, 0, 0, 0, 0, 0x80, 0, 0x04, 0], 0);
  const m = new N64(rom);
  if (!jit) m.cpu.jit = null;
  else if (!m.cpu.jit) throw new Error("no WebAssembly SIMD here: nothing to test");
  else m.cpu.jit.hot = 1; // compile everything, right away / 最初からすべてコンパイルする
  return m;
}

const plain = blankMachine(false);
const compiled = blankMachine(true);
const both = [plain, compiled];


const view = (m: N64, from: number, to: number): Uint8Array => m.mem.u8.subarray(from, to);
const rest = (m: N64): string =>
  [m.cpu.pc.toString(16), m.cpu.nextPc.toString(16), m.bus.cycles, m.cpu.cop1.fcr31, m.cpu.cop1.fr, m.cpu.llBit].join();

function same(): boolean {
  return rest(plain) === rest(compiled) &&
    Buffer.compare(view(plain, ...REGISTERS), view(compiled, ...REGISTERS)) === 0 &&
    Buffer.compare(view(plain, 0, MEMORY), view(compiled, 0, MEMORY)) === 0;
}

/** Everything that differs, for the failure message.
 *  違っている点すべて。失敗したときのメッセージに使う。 */
function differences(): string {
  const out = [`interpreter ${rest(plain)}`, `compiled    ${rest(compiled)}`];
  const compare = (name: (i: number) => string, from: number, to: number): void => {
    for (let i = from >> 2; i < to >> 2 && out.length < 30; i++) {
      const [a, b] = both.map((m) => m.mem.u32[i]);
      if (a !== b) out.push(`${name(i - (from >> 2))}: ${a.toString(16)}, compiled ${b.toString(16)}`);
    }
  };
  compare((i) => `register word ${i}`, ...REGISTERS);
  compare((i) => `memory ${(i * 4).toString(16)}`, 0, MEMORY);
  return out.join("\n");
}

/** Run a program on both in slices of random length, comparing at every
 *  stop and starting over somewhere else every few slices.
 *  プログラムをランダムな長さに区切って両方で動かし、止まるたびに比較する。数
 *  区切りごとに、別の場所から始め直す。 */
function race(seed: number, label: string, options: Options): void {
  for (const m of both) {
    m.reset();
    randomProgram(m, new Rng(seed), options);
    m.cpu.jit?.revalidate();
  }
  const r = new Rng(seed ^ 0x5bd1e995);
  const starts = startingPoints(r);
  const longest = seed % 2 ? 60 : 600;
  for (let i = 0; i < 120; i++) {
    if (i % 3 === 2) {
      const values = r.next();
      const from = r.pick(starts);
      for (const m of both) randomRegisters(m, new Rng(values), options, from);
    }
    const until = plain.bus.cycles + 1 + r.below(longest);
    for (const m of both) {
      m.cpu.jit?.beginFrame();
      m.bus.runUntil(until, m.cpu);
    }
    if (!same()) expect.fail(`${label}, seed ${seed}, slice ${i}\n${differences()}`);
  }
}

describe("N64 CPU recompiler", () => {
  // Seeds are split up so that a failure says which kind of program it was.
  // シードを種類ごとに分けておくと、失敗したときにどの種類のプログラム
  // だったかが分かる。
  it.each([
    ["integers", { float: 0, system: 0, selfModifying: false }],
    ["floating point", { float: 60, system: 0, selfModifying: false }],
    ["TLB, status and timer", { float: 10, system: 12, selfModifying: false }],
    ["programs that overwrite themselves", { float: 10, system: 2, selfModifying: true }],
    ["stores in repeat mode", { float: 10, system: 0, selfModifying: true, repeat: true }],
  ])("random programs: %s", (label, options) => {
    for (let seed = 1; seed <= 60; seed++) race(seed, label, options);
    // All that proves nothing if hardly any of it was compiled.
    // ほとんどコンパイルされていなかったら、ここまでの結果は何の証明にもなら
    // ない。
    expect(compiled.cpu.jit!.stats.regions).toBeGreaterThan(100);
  });

  // What random programs hit too rarely: each needs one exact sequence.
  // ランダムなプログラムではめったに起きないもの。どれも決まった命令の並びが
  // 必要になる。
  const at = ENTRY & 0x1fffff;
  const [v0, v1, a0, a1, t0, t1] = [2, 3, 4, 5, 8, 9];
  it.each<[string, number[]]>([
    ["half of a double, before and after the whole", [
      cop(1, 4, t0, 1), //             mtc1    t0, $f1     the upper half of $f0 / $f0 の上位半分
      cop(1, 0x11, 4, 2, 0x00), //     add.d   $f0, $f2, $f4
      cop(1, 0, v0, 1), //             mfc1    v0, $f1
      cop(1, 4, t0, 0), //             mtc1    t0, $f0     and the lower one / 下位半分
      cop(1, 0, v1, 0), //             mfc1    v1, $f0
      cop(1, 0x11, 0, 0, (6 << 6) | 6), // mov.d $f6, $f0
    ]],
    ["a constant that is replaced", [
      itype(0x0f, 0, t0, 0x8010), //   lui     t0, 0x8010
      itype(0x23, t0, t1, 0), //       lw      t1, 0(t0)
      rtype(0x21, t1, a0, t0), //      addu    t0, t1, a0
      itype(0x09, t0, v0, 4), //       addiu   v0, t0, 4   not 0x80100004 / 0x80100004 ではない
      itype(0x0f, 0, t0, 0x8010),
      itype(0x23, t0, t0, 4), //       lw      t0, 4(t0)
      itype(0x0d, t0, v1, 1), //       ori     v1, t0, 1
    ]],
    ["a store that changes the instruction behind it", [
      itype(0x0f, 0, t0, 0x8000), //   lui     t0, 0x8000
      itype(0x0d, t0, t0, (at + 28) & 0xffff), // ori t0, t0, (the addiu below) / 下の addiu のアドレス
      itype(0x23, t0, t1, 0), //       lw      t1, 0(t0)
      itype(0x09, t1, t1, 1), //       addiu   t1, t1, 1   ...adds one more each time
                              //       加える数が毎回 1 増える
      itype(0x09, a1, a1, 1), //       addiu   a1, a1, 1
      itype(0x2b, t0, t1, 0), //       sw      t1, 0(t0)
      0,
      itype(0x09, v0, v0, 0), //       addiu   v0, v0, (changing) / 値は変わっていく
    ]],
  ])("%s", (label, program) => {
    for (const m of both) {
      m.reset();
      randomProgram(m, new Rng(1), { float: 0, system: 0, selfModifying: false });
      m.mem.u32.fill(0, at >> 2, (at >> 2) + 1024);
      m.mem.u32.set([...program, itype(4, 0, 0, -program.length - 1), 0], at >> 2); // b start / 先頭へ戻る
      m.cpu.cop0[12] = 0x30000000; // FPU on, FR=0 / FPU は有効、FR=0
      m.cpu.cop1.fr = false;
      m.cpu.jit?.revalidate();
    }
    for (let slice = 0; slice < 40; slice++) {
      const until = plain.bus.cycles + 13;
      for (const m of both) {
        m.cpu.jit?.beginFrame();
        m.bus.runUntil(until, m.cpu);
      }
      if (!same()) expect.fail(`${label}, slice ${slice}\n${differences()}`);
    }
  });

  it("notices code that a DMA replaced", () => {
    const { bus, cpu } = compiled;
    const program = (value: number): number[] => [
      0x24020000 | value, // addiu v0, zero, value
      0x1000fffe, //         b    the start / 先頭へ戻る
      0x00000000,
    ];
    const run = (): number => {
      cpu.pc = ENTRY;
      cpu.nextPc = ENTRY + 4;
      for (let i = 0; i < 4; i++) {
        cpu.jit!.beginFrame();
        bus.runUntil(bus.cycles + 100, cpu);
      }
      return cpu.gpr[4];
    };
    compiled.reset();
    compiled.mem.u32.fill(0, 0, MEMORY >> 2); // no leftovers of random programs
                                              // ランダムなプログラムの残りを消す
    cpu.jit!.revalidate();
    program(1).forEach((op, i) => bus.write32(at + 4 * i, op));
    const { stats } = cpu.jit!;
    const before = stats.regions;
    expect(run()).toBe(1);
    expect(stats.regions).toBeGreaterThan(before);
    // SP DMA, from DMEM to RDRAM.
    // SP DMA。DMEM から RDRAM へ。
    program(2).forEach((op, i) => bus.write32(0x04000000 + 4 * i, op));
    bus.write32(0x04040000, 0);
    bus.write32(0x04040004, at);
    bus.write32(0x0404000c, 15);
    expect(run()).toBe(2);
    // SI DMA, from PIF RAM.
    // SI DMA。PIF RAM から。
    program(3).forEach((op, i) => bus.write32(0x1fc007c0 + 4 * i, op));
    bus.write32(0x04800000, at);
    bus.write32(0x04800004, 0);
    expect(run()).toBe(2); // the data isn't there yet / データはまだ届いていない
    while (bus.read32(0x04800018) & 1) run();
    expect(run()).toBe(3);
    // PI DMA, from the cartridge, which is empty: zeros are NOPs.
    // PI DMA。空のカートリッジから読む。0 は NOP になる。
    const { dropped } = stats;
    bus.write32(0x04600000, at);
    bus.write32(0x04600004, 0x10001000);
    bus.write32(0x0460000c, 15);
    expect(stats.dropped).toBeGreaterThan(dropped);
  });

  it("keeps code when a store beside it, or the same code again, arrives", () => {
    const { bus, cpu } = compiled;
    const { dropped } = cpu.jit!.stats;
    bus.write32(at + 0x80, 1234); // data on the same page / 同じページにあるデータ
    bus.write32(at, bus.read32(at));
    expect(cpu.jit!.stats.dropped).toBe(dropped);
  });
});
