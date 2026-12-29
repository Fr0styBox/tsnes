/**
 * The RSP recompiler (src/cores/n64/jit/rsp.ts) against the interpreter.
 *
 * The interpreter is checked with krom's ROMs; compiled code has to agree with
 * it on every register, flag and byte of memory, and stop at the same
 * instruction. These programs are generated, so they reach operand and flag
 * combinations no real microcode happens to use.
 *
 * RSP の再コンパイラ（src/cores/n64/jit/rsp.ts）をインタプリタと比較する。
 *
 * インタプリタは krom の ROM で確かめている。コンパイル済みコードは、すべての
 * レジスタ、フラグ、メモリの全バイトでこれと一致し、同じ命令で止まらなければ
 * ならない。プログラムは自動生成したものなので、実際のマイクロコードではまず
 * 現れないオペランドとフラグの組み合わせまで試せる。
 */

import { describe, expect, it } from "vitest";
import { N64 } from "../src/cores/n64/n64";
import { IMEM_BASE, RSP_FLAGS, RSP_GPR, SPMEM_BASE } from "../src/cores/n64/memory";

const BREAK = 0x0000000d;
const NOP = 0;

/** Small deterministic generator (no Math.random: failures must repeat).
 *  小さな決定的乱数生成器（失敗を再現できなければならないので、Math.random は使
 *  わない）。 */
class Rng {
  constructor(private s: number) {}
  next(): number {
    this.s = (Math.imul(this.s, 1664525) + 1013904223) >>> 0;
    return this.s >>> 8;
  }
  below(n: number): number {
    return this.next() % n;
  }
  pick<T>(a: readonly T[]): T {
    return a[this.below(a.length)];
  }
  /** 16-bit values, leaning towards the ones where saturation, carries
   *  and sign handling change behavior.
   *  16 ビットの値。飽和、キャリー、符号の扱いで動作が変わる値を多めに出す。 */
  half(): number {
    return this.below(3) ? this.next() & 0xffff : this.pick([0, 1, 2, 0x7ffe, 0x7fff, 0x8000, 0x8001, 0xfffe, 0xffff]);
  }
}

class Machine {
  readonly m: N64;
  constructor(jit: boolean) {
    const rom = new Uint8Array(0x2000);
    rom.set([0x80, 0x37, 0x12, 0x40, 0, 0, 0, 0, 0x80, 0, 0x04, 0], 0);
    this.m = new N64(rom);
    const { rsp } = this.m.bus;
    if (!jit) rsp.jit = null;
    else if (!rsp.jit) throw new Error("no wasm SIMD here: nothing to test");
    // Compile early, so that these short programs mostly run compiled.
    // 早めにコンパイルして、短いプログラムでもほとんどがコンパイル済みコードで
    // 動くようにする。
    else rsp.jit.hot = 40;
  }

  load(program: readonly number[], seed: number): void {
    const { m } = this;
    const { rsp } = m.bus;
    const rnd = new Rng(seed);
    const { u32 } = m.bus.mem;
    for (let i = 0; i < 1024; i++) u32[(SPMEM_BASE >> 2) + i] = (rnd.half() << 16) | rnd.half();
    for (let i = 0; i < 1024; i++) u32[(SPMEM_BASE >> 2) + 1024 + i] = program[i] ?? NOP;
    rsp.imemDirty = true;
    for (let i = 1; i < 32; i++) rsp.r[i] = (rnd.half() << 16) | rnd.half();
    for (let i = 0; i < 256; i++) rsp.vpr[i] = rnd.half();
    for (let n = 0; n < 8; n++) {
      // Mostly small accumulators: that's where saturation is decided.
      // アキュムレータは小さい値を多くする。飽和するかどうかの境目がそこに
      // ある。
      const lo = rnd.half();
      rsp.accHi[n] = rnd.pick([0, 0xffff, rnd.half()]);
      rsp.accMd[n] = rnd.half();
      rsp.accLo[n] = lo;
    }
    rsp.vcoLo = rnd.next() & 0xff;
    rsp.vcoHi = rnd.next() & 0xff;
    rsp.vccLo = rnd.next() & 0xff;
    rsp.vccHi = rnd.next() & 0xff;
    rsp.vce = rnd.next() & 0xff;
    rsp.divIn = rnd.half();
    rsp.divOut = rnd.half();
    rsp.divDp = rnd.below(2);
    rsp.pc = 0;
    rsp.nextPc = 4;
  }

  /** Everything the RSP can affect. / RSP が変える可能性のあるものすべて。 */
  state(): Record<string, unknown> {
    const { bus } = this.m;
    const { rsp } = bus;
    const { u32 } = bus.mem;
    const words = (from: number, n: number): string =>
      Array.from(u32.subarray(from >> 2, (from >> 2) + n), (w) => w.toString(16)).join(" ");
    return {
      pc: rsp.pc,
      nextPc: rsp.nextPc,
      gpr: words(RSP_GPR, 32),
      vpr: words(RSP_GPR + 0x80, 128),
      acc: words(RSP_GPR + 0x280, 12),
      flags: words(RSP_FLAGS, 8),
      dmem: words(SPMEM_BASE, 1024),
      status: [rsp.halted, rsp.stopped, rsp.breakPending, rsp.signals, rsp.semaphore],
      dma: [rsp.memAddr, rsp.dramAddr],
    };
  }

  /** Compile right away rather than after a warm-up.
   *  何度か実行されるのを待たず、すぐにコンパイルする。 */
  heat(): void {
    const { rsp, mem } = this.m.bus;
    const jit = rsp.jit!;
    const p = jit["program"]();
    p.enter(rsp.pc >> 2, mem.u32.subarray(IMEM_BASE >> 2, (IMEM_BASE >> 2) + 1024));
    if (p.stale) jit["compile"](p);
  }
}

const slow = new Machine(false);
const fast = new Machine(true);

/** Quick check; state() is for explaining a difference.
 *  高速な判定。違いを説明するときは state()を使う。 */
function sameState(): boolean {
  const [a, b] = [slow, fast].map(({ m }) => m.bus);
  // SP memory, then the registers up to and including the flags.
  // SP メモリ、続いてフラグまでのレジスタ。
  for (const [from, to] of [[SPMEM_BASE, SPMEM_BASE + 0x2000], [RSP_GPR, RSP_FLAGS + 32]]) {
    for (let i = from >> 2; i < to >> 2; i++) if (a.mem.u32[i] !== b.mem.u32[i]) return false;
  }
  const rest = (r: typeof a.rsp): string =>
    [r.pc, r.nextPc, r.halted, r.stopped, r.breakPending, r.signals, r.semaphore, r.memAddr, r.dramAddr].join();
  return rest(a.rsp) === rest(b.rsp);
}

/** Run on both engines in slices, comparing after each.
 *  両方のエンジンで区切りながら実行し、区切りごとに比較する。 */
function compare(program: readonly number[], seed: number, label: string, slices = 1, budget = 20000): void {
  slow.load(program, seed);
  fast.load(program, seed);
  fast.heat();
  for (let i = 0; i < slices; i++) {
    const a = slow.m.bus.rsp.run(budget);
    const b = fast.m.bus.rsp.run(budget);
    const what = `${label} seed ${seed} slice ${i}`;
    expect(b, `${what}: instructions run`).toBe(a);
    if (!sameState()) expect(fast.state(), what).toEqual(slow.state());
    if (slow.m.bus.rsp.stopped) return;
  }
}

const vop = (fn: number, e: number, vt: number, vs: number, vd: number): number =>
  ((0x12 << 26) | (1 << 25) | (e << 21) | (vt << 16) | (vs << 11) | (vd << 6) | fn) >>> 0;
const itype = (op: number, rs: number, rt: number, imm: number): number =>
  ((op << 26) | (rs << 21) | (rt << 16) | (imm & 0xffff)) >>> 0;
const rtype = (fn: number, rs: number, rt: number, rd: number, sa: number): number =>
  ((rs << 21) | (rt << 16) | (rd << 11) | (sa << 6) | fn) >>> 0;
const vmem = (op: number, base: number, vt: number, type: number, e: number, off: number): number =>
  ((op << 26) | (base << 21) | (vt << 16) | (type << 11) | (e << 7) | (off & 0x7f)) >>> 0;
const cop2 = (rs: number, rt: number, rd: number, e: number): number =>
  ((0x12 << 26) | (rs << 21) | (rt << 16) | (rd << 11) | (e << 7)) >>> 0;

/** A random instruction that isn't a branch and can't stop the RSP.
 *  ランダムな命令を 1 つ作る。分岐と、RSP を止める可能性のあるものは除く。 */
function anyOp(r: Rng, reg: () => number): number {
  switch (r.below(10)) {
    case 0: return rtype(r.pick([0, 2, 3, 4, 6, 7, 0x20, 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x2a, 0x2b]), reg(), reg(), reg(), r.below(32));
    case 1: return itype(r.pick([8, 9, 10, 11, 12, 13, 14, 15]), reg(), reg(), r.half());
    case 2: return itype(r.pick([0x20, 0x21, 0x23, 0x24, 0x25, 0x27, 0x28, 0x29, 0x2b]), reg(), reg(), r.half());
    case 3: return vmem(r.pick([0x32, 0x3a]), reg(), r.below(32), r.below(13), r.below(16), r.next());
    case 4: return cop2(r.pick([0, 2, 4, 6]), reg(), r.below(32), r.below(16));
    default: return vop(r.below(64), r.below(16), r.below(32), r.below(32), r.below(32));
  }
}

describe("n64 RSP recompiler matches the interpreter", () => {
  it("every vector op, element and register aliasing", () => {
    for (let fn = 0; fn < 64; fn++) {
      const program: number[] = [];
      for (let e = 0; e < 16; e++) {
        for (const [vt, vs, vd] of [[1, 2, 3], [1, 2, 1], [1, 2, 2], [4, 4, 5], [6, 6, 6]]) {
          program.push(vop(fn, e, vt, vs, vd));
        }
      }
      // One op per program first, so a failure names the culprit.
      // 最初は 1 つのプログラムに 1 命令だけ入れる。失敗すれば、どの命令が原因
      // かが分かる。
      for (let i = 0; i < program.length; i += 7) compare([program[i], BREAK], fn * 100 + i, `fn 0x${fn.toString(16)} op ${i}`);
      program.push(BREAK);
      for (let seed = 0; seed < 12; seed++) compare(program, seed, `fn 0x${fn.toString(16)}`);
    }
  });

  it("every vector load and store, element and alignment", () => {
    for (const op of [0x32, 0x3a]) {
      for (let type = 0; type < 16; type++) {
        const program: number[] = [];
        for (let e = 0; e < 16; e++) {
          for (let align = 0; align < 16; align++) {
            program.push(itype(9, 0, 1, 0x100 + align), vmem(op, 1, (e + align) & 31, type, e, align * 5 - 40));
          }
        }
        program.push(BREAK);
        for (let seed = 0; seed < 3; seed++) compare(program, seed, `op 0x${op.toString(16)} type ${type}`);
      }
    }
  });

  it("random straight-line programs", () => {
    for (let seed = 1; seed <= 150; seed++) {
      const r = new Rng(seed);
      const program = Array.from({ length: 200 }, () => anyOp(r, () => r.below(32)));
      compare([...program, BREAK], seed, "straight line");
    }
  });

  // Games keep more microcode than fits in IMEM and swap parts of it in
  // as they go. Two programs that keep loading each other, with the DMA
  // both in a jump's delay slot and in plain code.
  // ゲームのマイクロコードは IMEM に収まる量より多く、動作中に一部を
  // 入れ替える。ここでは、2 つのプログラムが互いを読み込み続ける。DMA は、
  // ジャンプの遅延スロットと普通の場所の両方にある。
  it("programs that replace themselves", () => {
    const mtc0 = (rt: number, reg: number): number => ((0x10 << 26) | (4 << 21) | (rt << 16) | (reg << 11)) >>> 0;
    const [PC_SLOT, PC_PLAIN] = [0, 0x100];
    const program = (other: number, step: number): number[] => {
      const code = new Array<number>(1024).fill(NOP);
      const setup = [
        itype(9, 0, 1, 0x1000), mtc0(1, 0), //  SP address: start of IMEM / SP アドレス: IMEM の先頭
        itype(9, 0, 2, other), mtc0(2, 1), //   RDRAM address / RDRAM アドレス
        itype(9, 0, 3, 0xfff), //               all 4KB / 4KB すべて
        itype(9, 4, 4, step), //                shows which program ran / どちらのプログラムが動いたかを示す
      ];
      setup.forEach((op, i) => (code[i] = code[PC_PLAIN / 4 + i] = op));
      const n = setup.length;
      code[n] = ((2 << 26) | (PC_PLAIN / 4)) >>> 0; // J, loading in the slot / J。遅延スロットで読み込む
      code[n + 1] = mtc0(3, 2);
      code[PC_PLAIN / 4 + n] = mtc0(3, 2);
      code[PC_PLAIN / 4 + n + 1] = itype(9, 4, 4, step * 16); // from the new code / 新しいコードのもの
      code[PC_PLAIN / 4 + n + 2] = ((2 << 26) | (PC_SLOT / 4)) >>> 0;
      return code;
    };
    const [a, b] = [program(0x2000, 1), program(0x1000, 0x100)];
    for (const { m } of [slow, fast]) {
      m.bus.mem.u32.set(a, 0x1000 >> 2);
      m.bus.mem.u32.set(b, 0x2000 >> 2);
    }
    // Twice, so that the second round runs with both programs compiled.
    // 2 回実行する。2 周目には両方のプログラムがコンパイル済みになっている。
    compare(b, 1, "warm-up", 1, 100);
    for (let budget = 1; budget <= 60; budget++) compare(a, budget, `budget ${budget}`, 20, budget);
    expect(fast.m.bus.rsp.r[4]).not.toBe(0);
  });

  it("only what can execute identifies a program", () => {
    const { rsp, mem } = fast.m.bus;
    const program = [itype(9, 4, 4, 1), itype(9, 4, 4, 2), BREAK];
    fast.load(program, 1);
    fast.heat();
    const { compiled } = rsp.jit!.stats;
    for (let i = 0; i < 5; i++) {
      fast.load(program, 1);
      mem.u32[(IMEM_BASE + 0xec0) >> 2] = i; // data behind the code / コードの後ろにあるデータ
      rsp.r[4] = 0;
      rsp.run(1000);
      expect(rsp.r[4]).toBe(3);
    }
    expect(rsp.jit!.stats.compiled).toBe(compiled);
    // ...but a change in the code itself must not go unnoticed.
    // …ただし、コード自体の変更を見逃してはならない。
    program[1] = itype(9, 4, 4, 5);
    fast.load(program, 1);
    rsp.r[4] = 0;
    rsp.run(1000);
    expect(rsp.r[4]).toBe(6);
  });

  it("random control flow, stopping at the same instruction", () => {
    for (let seed = 1; seed <= 150; seed++) {
      const r = new Rng(seed * 7919);
      const length = 1024; // all of IMEM: wrapping around is part of the test
                           // IMEM 全体。末尾から先頭への折り返しもテストに含まれる
      const program: number[] = [];
      while (program.length < length) {
        const i = program.length;
        const near = i + 1 + r.below(40) - 20;
        switch (r.below(12)) {
          case 0: program.push(itype(r.pick([4, 5, 6, 7]), r.below(32), r.below(4), near - i - 1)); break;
          case 1: program.push(itype(1, r.below(32), r.pick([0, 1, 0x10, 0x11, 2]), near - i - 1)); break;
          case 2: program.push(((r.pick([2, 3]) << 26) | (near & 0x3ff)) >>> 0); break;
          case 3: program.push(rtype(r.pick([8, 9]), r.below(32), 0, 31, 0)); break; // JR/JALR
          case 4: if (r.below(12) === 0) program.push(BREAK | (r.below(4) << 6)); break;
          case 5: // MTC0 and MFC0: DMA registers, status (halt, signals), semaphore
                  // MTC0 と MFC0: DMA レジスタ、ステータス（停止、シグナル）、セマフォ
            if (r.below(4) === 0) program.push(((0x10 << 26) | (4 << 21) | (r.below(32) << 16) | (r.pick([0, 1, 2, 3, 7]) << 11)) >>> 0);
            else program.push(((0x10 << 26) | (r.below(32) << 16) | (r.pick([0, 1, 2, 3, 4, 5, 6, 7]) << 11)) >>> 0);
            break;
          default: program.push(anyOp(r, () => r.below(32)));
        }
      }
      compare(program, seed, "control flow", 40, 1 + r.below(300));
    }
  });
});
