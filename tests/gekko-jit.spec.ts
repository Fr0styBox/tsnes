/**
 * The GameCube's CPU compiler (src/cores/gamecube/jit/) against its
 * interpreter: the same random programs on both, stopped at random times.
 * Registers, memory, the place where they stopped and the time it took have
 * to be the same, to the bit.
 *
 * ゲームキューブの CPU コンパイラ（src/cores/gamecube/jit/）をインタプリタと
 * 比較する。同じランダムなプログラムを両方で動かし、ランダムな時点で止める。
 * レジスタ、メモリ、止まった場所、かかった時間が、1 ビットも違わず同じ
 * でなければならない。
 */

import { describe, expect, it } from "vitest";
import { b, BLR, bt, EQ, lbz, lwz, sth } from "../src/cores/gamecube/bench/asm";
import { Gekko, type Hardware } from "../src/cores/gamecube/cpu/gekko";
import { CpuJit } from "../src/cores/gamecube/jit/cpu";
import { CTR, FPR, GameCubeMemory, GPR, LEFT, LOCKED_CACHE, LR, PIPE, PIPE_COUNT, RAM, SPR, XER_CA } from "../src/cores/gamecube/memory";
import { ENTRY, float, integer, type Options, randomProgram, randomRegisters } from "./gekko_gen";
import { Rng } from "./n64_cpu_gen";

/** Hardware that remembers what was done to it.
 *  受けた操作を記録しておくハードウェア。 */
class Recorder implements Hardware {
  log: string[] = [];
  read(addr: number, size: number): number {
    this.log.push(`read ${addr.toString(16)} ${size}`);
    return Math.imul(addr, 0x9e3779b1) >>> 7;
  }
  mem: GameCubeMemory | null = null;
  write(addr: number, size: number, value: number): void {
    if (addr >>> 12 === 0xcc008) { // the graphics pipe is in memory / グラフィックスパイプはメモリの中にある
      if (this.mem?.pushPipe(size, value)) this.drain();
    } else this.log.push(`write ${addr.toString(16)} ${size} ${value}`);
  }
  drain(): void {
    this.log.push("drain");
    this.mem!.u32[PIPE_COUNT >> 2] = 0;
  }
}

const hardware = [new Recorder(), new Recorder()];
const cpus = hardware.map((h) => new Gekko(new GameCubeMemory(), h));
hardware.forEach((h, i) => (h.mem = cpus[i].mem));
const [plain, compiled] = cpus;
const jit = new CpuJit(compiled, compiled.mem);
jit.hot = 1; // everything, right away / 最初からすべてコンパイルする
jit.batch = 1;

/** What differs, or an empty string. / 違っている点。なければ空文字列。 */
function differences(): string {
  const out: string[] = [];
  const compare = (name: string, from: number, to: number): void => {
    for (let i = from >> 2; i < to >> 2 && out.length < 20; i++) {
      const [p, q] = cpus.map((c) => c.mem.u32[i]);
      if (p !== q) out.push(`${name} ${(4 * i - from).toString(16)}: ${p.toString(16)}, compiled ${q.toString(16)}`);
    }
  };
  if (plain.pc !== compiled.pc) out.push(`pc: ${plain.pc.toString(16)}, compiled ${compiled.pc.toString(16)}`);
  compare("gpr", GPR, GPR + 0x80);
  compare("fpr", FPR, FPR + 0x200);
  compare("lr", LR, LR + 4);
  compare("ctr", CTR, CTR + 4);
  compare("xer", XER_CA, XER_CA + 16);
  compare("left", LEFT, LEFT + 4);
  compare("spr", SPR, SPR + 0x1000);
  for (let i = 0; i < 8; i++) {
    if (plain.getCr(i) !== compiled.getCr(i)) out.push(`cr${i}: ${plain.getCr(i)}, compiled ${compiled.getCr(i)}`);
  }
  const memory = cpus.map((c) => Buffer.from(c.mem.memory.buffer, RAM, 0x200000));
  if (!memory[0].equals(memory[1])) compare("memory", RAM, RAM + 0x200000);
  compare("locked cache", LOCKED_CACHE, LOCKED_CACHE + 0x4000);
  compare("pipe", PIPE_COUNT, PIPE_COUNT + 4);
  compare("pipe", PIPE, PIPE + ((cpus[0].mem.u32[PIPE_COUNT >> 2] + 3) & ~3));
  const logs = hardware.map((h) => h.log.join("\n"));
  if (logs[0] !== logs[1]) out.push("different use of hardware");
  return out.join("\n");
}

/** Start the next test from the same state, after a difference.
 *  違いが見つかった後、次のテストを同じ状態から始められるようにする。 */
function copyMemory(): void {
  compiled.mem.u8.set(plain.mem.u8.subarray(0, RAM + 0x200000));
  compiled.mem.u8.set(plain.mem.u8.subarray(LOCKED_CACHE, LOCKED_CACHE + 0x4000), LOCKED_CACHE);
}

/** Programs given up because they overwrote themselves without saying so.
 *  Compiled code then does what the old instructions said, as a real
 *  instruction cache might; there is no right result to compare with.
 *  途中で打ち切ったプログラムの数。変更を知らせずに自分自身を上書きしたもの。
 *  その場合、コンパイル済みコードは古い命令のとおりに動く。実機の命令キャッシュ
 *  でも起こりうることで、比較の基準になる正しい結果がない。 */
let givenUp = 0;

/** The same program on both, in turns of random length, compared after each.
 *  Every third turn begins somewhere else, with new registers.
 *  同じプログラムを両方で、ランダムな長さに区切って動かし、区切りごとに比較
 *  する。3 回に 1 回は、レジスタの値を新しくして別の場所から始める。 */
function race(seed: number, options: Options): void {
  let starts: number[] = [];
  for (const c of cpus) {
    c.powerOn();
    starts = randomProgram(c, new Rng(seed), options);
    c.onCodeChange(0x80000000, 0x10000);
  }
  // All but the last line, which is overwritten properly.
  // 最後のキャッシュラインを除くすべて。そこは正しい手順で上書きされる。
  const code = plain.mem.u8.subarray(RAM + (ENTRY & 0x1ffffff), RAM + (starts[starts.length - 1] & 0x1ffffff));
  const original = code.slice();
  const r = new Rng(seed ^ 0x5bd1e995);
  for (let slice = 0; slice < 90; slice++) {
    if (slice % 3 === 0) {
      const values = r.next();
      for (const c of cpus) randomRegisters(c, new Rng(values), starts);
    }
    for (const h of hardware) h.log = [];
    const cycles = 1 + r.below(seed % 2 ? 60 : 900);
    let error: unknown = null;
    try {
      plain.run(cycles);
      jit.run(cycles);
    } catch (e) {
      error = e; // what it wrote may not even be instructions / 書き込んだものが命令ですらないこともある
    }
    if (Buffer.compare(code, original) !== 0) {
      givenUp++;
      copyMemory();
      return;
    }
    if (error) throw error;
    const found = differences();
    if (found) expect.fail(`seed ${seed}, slice ${slice}, ${cycles} cycles\n${found}`);
  }
}

describe("Gekko recompiler", () => {
  // When something is wrong, this says with which instruction.
  // 何か間違いがあれば、どの命令の問題かがこれで分かる。
  it.each([["integer", integer], ["floating point", float]] as const)("every %s instruction by itself", (_, make) => {
    const wrong = new Map<string, string>();
    const r = new Rng(1);
    for (const c of cpus) {
      c.powerOn();
      randomProgram(c, new Rng(1), { float: 0, system: 0, branch: 0 });
    }
    const at = (RAM + (ENTRY & 0x1ffffff)) >> 2;
    for (let i = 0; i < 6000; i++) {
      const op = make(r);
      const values = r.next();
      cpus.forEach((c, n) => {
        c.mem.u32[at] = op;
        c.mem.u32[at + 1] = BLR;
        c.onCodeChange(ENTRY, 8);
        randomRegisters(c, new Rng(values), [ENTRY]);
        hardware[n].log = [];
      });
      plain.run(2);
      jit.run(2);
      const found = differences();
      if (!found) continue;
      const major = op >>> 26;
      const x = (op >>> 1) & 0x3ff;
      wrong.set(`${major}${[4, 19, 31, 59, 63].includes(major) ? `, ${x & 31} or ${x}` : ""}`, `${op.toString(16)}\n${found}`);
      copyMemory();
    }
    if (wrong.size) expect.fail([...wrong].map(([k, v]) => `${k}: ${v}`).join("\n"));
  });

  // One path to the last line reads a byte through r3 and one a word, so on
  // only one of them it's certain that r3 is aligned.
  // 最後の行に至る経路は 2 つある。片方は r3 でバイトを、もう片方はワードを
  // 読む。r3 の境界が揃っていると確実に言えるのは、そのうちの一方だけ。
  it("only trusts what is known on all paths", () => {
    const code = [bt(EQ, 3), lwz(5, 0, 3), b(2), lbz(5, 0, 3), lwz(6, 4, 3), sth(6, 8, 3), BLR];
    for (const c of cpus) {
      c.powerOn();
      c.mem.u32.set(code, (RAM + (ENTRY & 0x1ffffff)) >> 2);
      for (let i = 0; i < 16; i++) c.mem.u8[RAM + 0x20000 + i] = 17 * i + 5;
      c.onCodeChange(ENTRY, 4 * code.length);
    }
    for (const [offset, zero] of [[0, 0], [0, 2], [2, 2], [1, 2], [2, 0], [1, 0]]) {
      const values = 1 + offset;
      cpus.forEach((c, n) => {
        randomRegisters(c, new Rng(values), [ENTRY]);
        c.mem.i32[(GPR >> 2) + 3] = 0x80020000 + offset;
        c.setCr(0, zero);
        hardware[n].log = [];
      });
      plain.run(5);
      jit.run(5);
      expect(differences(), `offset ${offset}, condition ${zero}`).toBe("");
    }
  });

  for (const nested of [true, false]) {
    it.each<[string, Options]>([
      ["integers", { float: 0, system: 0, branch: 8 }],
      ["mostly jumps", { float: 5, system: 0, branch: 45 }],
      ["floating point", { float: 70, system: 0, branch: 8 }],
      ["formats, flags and code that change", { float: 25, system: 20, branch: 15 }],
    ])(`random programs, calls ${nested ? "nested" : "not nested"}: %s`, (_, options) => {
      jit.options = { ...jit.options, nested };
      const { regions, inlined } = jit.stats;
      givenUp = 0;
      for (let seed = 1; seed <= 60; seed++) race(seed, options);
      expect(jit.stats.regions - regions).toBeGreaterThan(100);
      expect(jit.stats.inlined - inlined).toBeGreaterThan(100);
      expect(givenUp).toBeLessThan(10); // of 60 / 60 個のうち
    });
  }
});
