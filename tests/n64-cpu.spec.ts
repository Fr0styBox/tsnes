/**
 * The parts of the CPU that games hardly touch: 64-bit addresses, user and
 * supervisor mode, details of the TLB, and instructions that don't exist. What
 * to expect comes from n64-systemtest, whose authors measured it on consoles
 * (https://github.com/lemmy-64/n64-systemtest, src/tests/, MIT).
 *
 * ゲームがほとんど使わない CPU の機能のテスト。64 ビットアドレス、
 * ユーザーモードとスーパーバイザーモード、TLB の細かい規則、存在しない命令を
 * 調べる。期待する結果は n64-systemtest のもので、作者たちが実機で測定した
 * （https://github.com/lemmy-64/n64-systemtest 、src/tests/、MIT）。
 */

import { beforeEach, describe, expect, it } from "vitest";
import { N64 } from "../src/cores/n64/n64";
import { cop, itype, rtype } from "./n64_cpu_gen";

const rom = new Uint8Array(0x2000);
rom.set([0x80, 0x37, 0x12, 0x40, 0, 0, 0, 0, 0x80, 0x00, 0x04, 0x00]);
const machine = new N64(rom);
const { cpu, mem } = machine;
const regs = new BigInt64Array(cpu.gpr.buffer, cpu.gpr.byteOffset, 32);
const reg = (r: number): string => BigInt.asUintN(64, regs[r]).toString(16);
const set = (r: number, v: bigint): void => void (regs[r] = v);

const CODE = 0x2000;
const PC = 0x80002000;
const [v0, a0, a1, a2, a3] = [2, 4, 5, 6, 7];
const [INDEX, RANDOM, LO0, LO1, CONTEXT, PAGEMASK, WIRED, BADVADDR] = [0, 1, 2, 3, 4, 5, 6, 8];
const [ENTRYHI, STATUS, CAUSE, EPC, PRID, CONFIG, LLADDR, XCONTEXT, PERR, CACHEERR, TAGLO, TAGHI, ERROREPC] =
  [10, 12, 13, 14, 15, 16, 17, 20, 26, 27, 28, 29, 30];
const mtc0 = (r: number, c: number) => cop(0, 4, r, c);
const dmfc0 = (r: number, c: number) => cop(0, 1, r, c);
const TLBR = cop(0, 0x10, 0, 0, 1);
const TLBWI = cop(0, 0x10, 0, 0, 2);
const ERET = cop(0, 0x10, 0, 0, 0x18);
const KERNEL = 0x34000000;
const KX = 0x80;
const EXL = 2;

/** Run instructions one after the other, in the current mode.
 *  命令を現在のモードで順に実行する。 */
function run(...ops: number[]): void {
  mem.u32.set(ops, CODE >> 2);
  cpu.pc = PC;
  cpu.nextPc = PC + 4;
  const step = (cpu as unknown as { step(): number }).step.bind(cpu);
  for (let i = 0; i < ops.length; i++) step();
}
function write0(c: number, v: bigint): void {
  set(1, v);
  run(mtc0(1, c));
}
function read0(c: number): string {
  run(dmfc0(1, c));
  return reg(1);
}
/** Which exception there was; "" for none. / どの例外が起きたか。なければ""。 */
function exception(): string {
  if (!(cpu.cop0[STATUS] & EXL)) return "";
  return { 0: "Int", 1: "Mod", 2: "TLBL", 3: "TLBS", 4: "AdEL", 5: "AdES", 8: "Sys", 10: "RI", 11: "CpU", 15: "FPE" }[
    (cpu.cop0[CAUSE] >> 2) & 31] ?? "?";
}
function tlb(index: number, mask: number, lo0: number, lo1: number, hi: bigint): void {
  write0(INDEX, BigInt(index));
  write0(PAGEMASK, BigInt(mask));
  write0(LO0, BigInt(lo0));
  write0(LO1, BigInt(lo1));
  write0(ENTRYHI, hi);
  run(TLBWI);
}

beforeEach(() => {
  machine.reset();
  cpu.jit = null;
  cpu.cop0[CAUSE] = 0;
  write0(STATUS, BigInt(KERNEL));
  mem.u32.fill(0, 0, 0x10000 >> 2);
  // Empty entries match, too. Give each a page that nobody uses.
  // 空のエントリも一致の対象になる。それぞれに、使われないページを割り当てて
  // おく。
  for (let i = 0; i < 32; i++) tlb(i, 0, 0, 0, 0xffffffff80000000n + BigInt(i * 0x2000));
});

/** For test names. / テストの名前に使う。 */
const hex = <T extends readonly unknown[]>(rows: readonly T[]): [string, ...T][] =>
  rows.map((row) => [row.map((v) => (typeof v === "bigint" ? v.toString(16) : String(v))).join(" "), ...row]);

describe("n64 CPU: control registers", () => {
  it.each<[string, number, bigint, bigint]>([
    ["Index", INDEX, 0x8000003fn, 0n],
    ["Random", RANDOM, 0n, 0n],
    ["EntryLo0", LO0, 0x3fffffffn, 0n],
    ["EntryLo1", LO1, 0x3fffffffn, 0n],
    ["Context", CONTEXT, 0xffffffffff800000n, 0n],
    ["PageMask", PAGEMASK, 0x1ffe000n, 0n],
    ["Wired", WIRED, 0x3fn, 0n],
    ["BadVAddr", BADVADDR, 0n, 0n],
    ["EntryHi", ENTRYHI, 0xc00000ffffffe0ffn, 0n],
    ["EPC", EPC, 0xffffffffffffffffn, 0n],
    ["PRId", PRID, 0n, 0xb22n],
    ["Config", CONFIG, 0x0f00800fn, 0x70066460n],
    ["LLAddr", LLADDR, 0xffffffffn, 0n],
    ["XContext", XCONTEXT, 0xfffffffe00000000n, 0n],
    ["PErr", PERR, 0xffn, 0n],
    ["CacheErr", CACHEERR, 0n, 0n],
    ["TagLo", TAGLO, 0xffffffffn, 0n],
    ["TagHi", TAGHI, 0n, 0n],
    ["ErrorEPC", ERROREPC, 0xffffffffffffffffn, 0n],
  ])("%s", (name, index, mask, fixed) => {
    for (const v of [0xf123456789abcdefn, 0xffffffffffffffffn, 0xffffffffn, 0x12345678ffffffffn, 0n]) {
      write0(index, v);
      if (name === "Random") continue; // it moves; the next test has it / 値が動く。次のテストで調べる
      // DMFC0 doesn't sign-extend anything. The registers with 64 bits are
      // copied whole.
      // DMFC0 は何も符号拡張しない。64 ビットのレジスタは全体がそのままコピーさ
      // れる。
      expect(read0(index)).toBe(BigInt.asUintN(64, (v & mask) | fixed).toString(16));
    }
  });

  it("Random counts down to Wired and starts over", () => {
    for (const wired of [0, 5, 31, 32, 40, 63]) {
      let expected = 31;
      const base = cpu.bus.cycles;
      write0(WIRED, BigInt(wired));
      const { bus } = cpu;
      const cycles = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(bus), "cycles")!;
      for (let t = 0; t < 200; t++) {
        Object.defineProperty(bus, "cycles", { get: () => base + t, configurable: true });
        expect(cpu.readCop0(RANDOM)).toBe(expected);
        expected = expected === wired ? 31 : (expected - 1) & 63;
      }
      delete (bus as unknown as Record<string, unknown>).cycles;
      expect(cycles.get).toBeDefined();
    }
  });

  it("registers that don't exist repeat what was written last", () => {
    for (const r of [7, 21, 22, 23, 24, 25, 31]) {
      write0(r, 0x13171a1en);
      expect(read0(r)).toBe("13171a1e");
      write0(11, 0x8badf00dn);
      expect(read0(r)).toBe("8badf00d");
    }
  });
});

describe("n64 CPU: TLB", () => {
  it("keeps only the upper bit of each pair of a page mask", () => {
    const pairs: [number, number][] = [
      [0, 0], [0b11, 0b11], [0b1111, 0b1111], [0b111111, 0b111111], [0x3ff, 0x3ff], [0b1, 0], [0b111, 0b11], [0b11111, 0b1111],
      [0b10, 0b11], [0b100, 0], [0b1000, 0b1100], [0b110001101001, 0b110000111100],
    ];
    for (const [written, kept] of pairs) {
      tlb(3, written << 13, 0, 0, 0n);
      write0(PAGEMASK, 0n);
      run(TLBR);
      expect(cpu.cop0[PAGEMASK]).toBe(kept << 13);
    }
  });

  it("forgets the address bits that a mask covers", () => {
    const cases: [number, number, number, bigint, number, number, string][] = [
      [0, 0x3fffffff, 0, 0n, 0x3fffffe, 0, "0"],
      [0, 0x3fffffff, 0x3fffffff, 0xc00000ffffffe0ffn, 0x3ffffff, 0x3ffffff, "c00000ffffffe0ff"],
      [0b11, 0x3fffffff, 0x3fffffff, 0xffffe0ffn, 0x3ffffff, 0x3ffffff, "ffff80ff"],
      [0x3ff, 0x3fffffff, 0x3fffffff, 0xc00000ffffffe0ffn, 0x3ffffff, 0x3ffffff, "c00000ffff8000ff"],
      [0b1111111001, 0x3fffffff, 0x3fffffff, 0xffffe0ffn, 0x3ffffff, 0x3ffffff, "ff8060ff"],
    ];
    for (const [mask, lo0, lo1, hi, lo0Back, lo1Back, hiBack] of cases) {
      tlb(0, mask << 13, lo0, lo1, hi);
      for (const c of [LO0, LO1, ENTRYHI]) write0(c, -1n);
      run(TLBR);
      expect([cpu.cop0[LO0], cpu.cop0[LO1], read0(ENTRYHI)]).toEqual([lo0Back, lo1Back, hiBack]);
    }
  });

  // address, page number and region of the entry
  // アドレス、エントリのページ番号とリージョン
  it.each(hex<[bigint, bigint, bigint]>([
    [0x000000000dea0000n, 0xdea0n, 0n],
    [0x00000000dea00000n, 0xdea00n, 0n],
    [0x00000003f0000000n, 0x3f0000n, 0n],
    [0x000000fff0000000n, 0xfff0000n, 0n],
    [0x400000ff10000000n, 0xff10000n, 1n],
    [0x400000ffff200000n, 0xffff200n, 1n],
    [0xc000000000000000n, 0n, 3n],
    [0xc00000ff70000000n, 0xff70000n, 3n],
  ]))("maps 64-bit address, page, region: %s", (_, address, page, region) => {
    const hi = (page << 12n) | (region << 62n);
    tlb(10, 0b11 << 13, (0x8000 >> 6) | 6, 0, hi); // physical 0x8000 / 物理アドレス 0x8000
    mem.u32[0x8000 >> 2] = 0x12345678;
    mem.u32[0xbffc >> 2] = 0x9abcdef0;
    write0(STATUS, BigInt(KERNEL | KX));
    set(a0, address);
    set(a1, address + 0x3ffcn);
    run(itype(0x23, a0, a2, 0), itype(0x27, a1, a3, 0)); // lw, lwu
    expect([exception(), reg(a2), reg(a3)]).toEqual(["", "12345678", "9abcdef0"]);
    // The same page in other regions is a different one.
    // 同じページ番号でも、リージョンが違えば別のページになる。
    for (const other of [0n, 1n, 3n]) {
      if (other === region || (other === 3n && (address & 0xffffffffffn) >= 0xff80000000n)) continue;
      write0(STATUS, BigInt(KERNEL | KX));
      set(a0, (address & 0xffffffffffn) | (other << 62n));
      run(itype(0x23, a0, a2, 0));
      expect(exception()).toBe("TLBL");
      expect(cpu.pc).toBe(0x80000080);
      expect(read0(ENTRYHI)).toBe(((address & 0xffffffe000n) | (other << 62n)).toString(16));
    }
  });
});

describe("n64 CPU: addresses", () => {
  // If it can be used, there is only the TLB in the way.
  // 使えるアドレスなら、起きる例外は TLB によるものだけ。
  it.each(hex<[boolean, bigint]>([
    [true, 0n], [false, 1n], [true, 0x0020fff4n], [true, 0x8020fff4n], [true, 0x800020fff4n], [true, 0xffff000004n],
    [false, 0xfffffffffbn], [true, 0xfffffffffcn], [false, 0x1000020fff4n], [false, 0x1000020fff5n],
    [true, 0x4000000000000000n], [false, 0x4000000000000001n], [true, 0x400000000020fff4n], [true, 0x400000008020fff4n],
    [true, 0x400000800020fff4n], [false, 0x400000fffffffffbn], [true, 0x400000fffffffffcn], [false, 0x400001000020fff4n],
    [true, 0xc000000000000000n], [false, 0xc000000000000001n], [true, 0xc00000008020fff4n], [true, 0xc00000ff00000004n],
    [false, 0xc00000ff7ffffffbn], [true, 0xc00000ff7ffffffcn], [false, 0xc00000ff80000000n], [false, 0xc00000fff0000004n],
    [false, 0xc00000fffffffff4n], [false, 0xc00001000020fff4n],
  ]))("64-bit, usable: %s", (_, usable, address) => {
    write0(STATUS, BigInt(KERNEL | KX));
    for (const c of [CONTEXT, XCONTEXT, ENTRYHI]) write0(c, 0n);
    set(a0, address);
    run(itype(0x23, a0, 0, 0));
    expect(exception()).toBe(usable ? "TLBL" : "AdEL");
    expect(cpu.pc).toBe(usable ? 0x80000080 : 0x80000180);
    const page = (address >> 13n) & 0x7ffffffn;
    const region = address >> 62n;
    expect([read0(BADVADDR), read0(CONTEXT), read0(XCONTEXT), read0(ENTRYHI), read0(EPC)]).toEqual([
      address.toString(16), ((page & 0x7ffffn) << 4n).toString(16), ((page << 4n) | (region << 31n)).toString(16),
      ((page << 13n) | (region << 62n)).toString(16), "ffffffff80002000",
    ]);
  });

  const K = 0, S = 1, U = 2;
  it.each(hex<[number, boolean, bigint, string]>([
    [K, false, 0x1000n, "TLBL"], [K, false, 0xffffffff80001000n, ""], [K, false, 0xffffffffa0001000n, ""],
    [K, false, 0xffffffffc0001000n, "TLBL"], [K, false, 0xffffffffe0001000n, "TLBL"],
    [S, false, 0x1000n, "TLBL"], [S, false, 0xffffffff90001000n, "AdEL"], [S, false, 0xffffffffc0001000n, "TLBL"],
    [S, false, 0xffffffffe0001000n, "AdEL"],
    [U, false, 0x1000n, "TLBL"], [U, false, 0xffffffff90001000n, "AdEL"],
    [K, true, 0x1000n, "TLBL"], [K, true, 0x10000000000n, "AdEL"],
    [K, true, 0x4000000000001000n, "TLBL"], [K, true, 0x4000010000000000n, "AdEL"],
    ...[0x80n, 0x88n, 0x90n, 0x98n, 0xa0n, 0xa8n, 0xb0n, 0xb8n].flatMap((top): [number, boolean, bigint, string][] => [
      [K, true, (top << 56n) | 0x1000n, ""], [K, true, (top << 56n) | 0x100000000n, "AdEL"]]),
    [K, true, 0xc000000000001000n, "TLBL"], [K, true, 0xc000010000000000n, "AdEL"],
    [K, true, 0xffffffff80001000n, ""], [K, true, 0xffffffffa0001000n, ""], [K, true, 0xffffffffc0001000n, "TLBL"],
    [K, true, 0xffffffffe0001000n, "TLBL"],
    [S, true, 0x1000n, "TLBL"], [S, true, 0x10000000000n, "AdEL"], [S, true, 0x4000000000001000n, "TLBL"],
    [S, true, 0x4000010000000000n, "AdEL"], [S, true, 0xffffffffc0001000n, "TLBL"], [S, true, 0xffffffffe0001000n, "AdEL"],
    [U, true, 0x1000n, "TLBL"], [U, true, 0x10000000000n, "AdEL"],
  ]))("mode, 64 bits, address, exception: %s", (_, mode, wide, address, expected) => {
    enter(mode, wide, [itype(0x20, a0, a2, 0)], () => set(a0, address)); // lb
    expect(exception()).toBe(expected);
    if (expected) expect(read0(BADVADDR)).toBe(address.toString(16));
  });

  /** ERET into a program in another mode, at the bottom of user memory.
   *  ERET で、ユーザーメモリの下端に置いた、別のモードのプログラムへ移る。 */
  function enter(mode: number, wide: boolean, program: number[], prepare: () => void = () => {}): void {
    const lo = (0xc000 >> 6) | 7; // both pages at physical 0xC000, global
                                  // 2 ページとも物理アドレス 0xC000、グローバル
    tlb(9, 0, lo, lo, 0x10000n);
    mem.u32.set(program, 0xc000 >> 2);
    write0(EPC, 0x10000n);
    write0(STATUS, BigInt(0x24000000 | EXL | (mode << 3) | (wide ? 0xe0 : 0)));
    run(ERET);
    expect(cpu.pc).toBe(0x10000);
    prepare();
    const step = (cpu as unknown as { step(): number }).step.bind(cpu);
    for (let i = 0; i < program.length && !exception(); i++) step();
  }

  it("has no COP0 for users, and 64-bit arithmetic only for 64-bit programs", () => {
    const double = [
      rtype(0x2c, 1, 1, 2), itype(0x18, 1, 2, 1), itype(0x19, 1, 2, 1), rtype(0x2d, 1, 1, 2), rtype(0x1e, 1, 1, 0),
      rtype(0x1f, 1, 1, 0), rtype(0x1c, 1, 1, 0), rtype(0x38, 0, 1, 2, 5), rtype(0x14, 1, 1, 2), rtype(0x3b, 0, 1, 2, 5),
      itype(0x37, 1, 2, 0), itype(0x1a, 1, 2, 0), itype(0x34, 1, 2, 0), itype(0x3c, 1, 2, 0),
      itype(0x3f, 1, 2, 0), itype(0x2c, 1, 2, 0), itype(0x2d, 1, 2, 0),
    ];
    const other = [rtype(0x1a, 1, 1, 0), rtype(0x19, 1, 1, 0), itype(0x23, 1, 2, 0), itype(0x2b, 1, 2, 0)];
    for (const mode of [K, S, U]) {
      enter(mode, false, [cop(0, 0, 2, STATUS)]); // mfc0
      expect(exception()).toBe(mode === K ? "" : "CpU");
      expect(cpu.cop0[CAUSE] >>> 28).toBe(0);
      expect(cpu.cop0[STATUS] & 0x18).toBe(mode << 3);
      for (const wide of [false, true]) {
        for (const op of [...double, ...other]) {
          enter(mode, wide, [op], () => set(1, 0x10800n));
          expect(exception()).toBe(double.includes(op) && mode !== K && !wide ? "RI" : "");
        }
      }
    }
  });

  it("finds bytes in the other order in user mode, if asked to", () => {
    mem.u32.set([0x08070605, 0x04030201], 0x8800 >> 2);
    const RE = 0x02000000;
    const load = (op: number, offset: number): string => {
      const lo = (0xc000 >> 6) | 7;
      const data = (0x8000 >> 6) | 7;
      tlb(9, 0, lo, data, 0x10000n);
      mem.u32.set([0, itype(op, 1, 2, offset)], 0xc000 >> 2); // the word at 0 is the second
                                                              // 0 にあるワードは 2 つ目のほう
      write0(EPC, 0x10000n);
      write0(STATUS, BigInt(0x24000000 | RE | EXL | (U << 3)));
      run(ERET);
      set(1, 0x11800n);
      set(2, 0n);
      (cpu as unknown as { step(): number }).step();
      expect(exception()).toBe("");
      return reg(2);
    };
    expect(load(0x20, 0)).toBe("1"); //        lb
    expect(load(0x20, 6)).toBe("7");
    expect(load(0x25, 2)).toBe("403"); //      lhu
    expect(load(0x23, 0)).toBe("4030201"); //  lw
    expect(load(0x23, 4)).toBe("8070605");
  });

  it("runs code at a 64-bit address, and returns", () => {
    const address = 0xff80008000n;
    tlb(4, 0b11 << 13, (0x8000 >> 6) | 6, (0x8000 >> 6) | 6, address);
    tlb(5, 0b11 << 13, (0xc000 >> 6) | 6, (0xc000 >> 6) | 6, address & 0xffffffffn);
    mem.u32.set([itype(9, 0, v0, 64), rtype(0x03, 0, 0, 0), rtype(0x09, a0, 0, a1), 0], 0x8000 >> 2);
    mem.u32.set([itype(9, 0, v0, 32)], 0xc000 >> 2); // for a 32-bit PC / PC が 32 ビットだった場合の行き先
    write0(STATUS, BigInt(KERNEL | KX));
    set(v0, address);
    run(rtype(0x09, v0, 0, a0), 0, 0, 0, 0, 0); // jalr a0, v0
    expect([reg(v0), reg(a0), reg(a1)]).toEqual(["40", "ffffffff80002008", "ff80008010"]);
    expect(cpu.pc).toBe(PC + 8);
    expect(exception()).toBe("");
  });

  // JR gets there, the page is missing, and the handler puts it in the TLB and
  // returns. That has to lead to the same page, with 32-bit addresses too.
  // JR でそこへ飛ぶとページがなく、ハンドラがそのページを TLB に入れて戻る。32
  // ビットアドレスの場合も、同じページに戻らなければならない。
  it("ERET goes back to an address with a wrong upper half", () => {
    const address = 0x1200008000n;
    const there = (0x8000 >> 6) | 6;
    const wrong = (0xc000 >> 6) | 6; // what the lower half alone leads to / 下位半分だけで決まる行き先
    tlb(5, 0b11 << 13, wrong, wrong, address & 0xffffffffn);
    mem.u32.set([itype(9, 0, v0, 32), rtype(0x08, a0, 0, 0), 0], 0xc000 >> 2);
    mem.u32.set([itype(9, 0, v0, 64), rtype(0x08, a0, 0, 0), 0], 0x8000 >> 2);
    mem.u32.set([TLBWI, ERET], 0); // the handler; EntryHi has the address already
                                   // ハンドラ。EntryHi にはもうアドレスが入っている
    write0(INDEX, 4n);
    write0(LO0, BigInt(there));
    write0(LO1, BigInt(there));
    set(a0, 0xffffffff00000000n | BigInt(PC));
    set(v0, address);
    run(rtype(0x08, v0, 0, 0), 0, 0); // jr v0, its slot, and the miss / jr v0、その遅延スロット、TLB ミス
    expect(cpu.pc).toBe(0x80000000);
    // Whole blocks, as only between them the CPU notices that it is back.
    // ブロック単位で実行する。CPU が戻ったことに気づくのは、ブロックとブロック
    // の間だけ。
    cpu.runBlock(); // TLBWI ends one / TLBWI でブロックが 1 つ終わる
    cpu.runBlock();
    expect(cpu.pc).toBe(0x8000);
    expect(cpu.special).toBe(true);
    cpu.runBlock();
    expect([reg(v0), cpu.pc]).toEqual(["40", PC]);
    mem.u32.fill(0, CODE >> 2, (CODE >> 2) + 3);
    cpu.runBlock();
    expect(cpu.special).toBe(false); // compiled code may run again / コンパイル済みコードを再び使ってよい
  });

  it("says where a misaligned access was", () => {
    write0(CONTEXT, -1n);
    write0(XCONTEXT, -1n);
    set(a0, 0xffffffff80012345n);
    run(itype(0x23, a0, 0, 0));
    expect(exception()).toBe("AdEL");
    expect(cpu.cop0[CAUSE]).toBe(0x10);
    expect([read0(BADVADDR), read0(CONTEXT), read0(XCONTEXT)]).toEqual([
      "ffffffff80012345", (0xffffffffff800000n | (0x40009n << 4n)).toString(16), (0xfffffffe00000000n | (3n << 31n) | (0x7fc0009n << 4n)).toString(16)]);
  });
});

describe("n64 CPU: instructions", () => {
  it("loads and stores 8 bytes only at multiples of 8", () => {
    set(a0, 0xffffffff80008004n);
    // ld, lld, ldc1; sd, sdc1; scd after ll
    // ld、lld、ldc1。続いて sd、sdc1、ll の後の scd
    for (const op of [0x37, 0x34, 0x35]) {
      write0(STATUS, BigInt(KERNEL));
      run(itype(op, a0, a1, 0));
      expect(exception(), op.toString(16)).toBe("AdEL");
    }
    for (const op of [0x3f, 0x3d, 0x3c]) {
      write0(STATUS, BigInt(KERNEL));
      run(itype(0x30, a0, a2, 0), itype(op, a0, a1, 0));
      expect(exception(), op.toString(16)).toBe("AdES");
    }
  });

  it("shifts all 64 bits in SRA and SRAV", () => {
    for (const [value, by, result] of [
      [0x12345678n, 4, "1234567"], [0x82345678n, 0, "ffffffff82345678"],
      [0x0123456789abcdefn, 4, "789abcde"], [0x8789abcden, 4, "ffffffff8789abcd"],
    ] as const) {
      set(a0, value);
      set(a1, BigInt(by));
      run(rtype(0x03, 0, a0, a2, by), rtype(0x07, a1, a0, a3));
      expect([reg(a2), reg(a3)]).toEqual([result, result]);
    }
  });

  it("knows which don't exist", () => {
    const reserved = [
      ...[0x13, 0x1c, 0x1d, 0x1e, 0x1f, 0x33, 0x3b].map((op) => itype(op, 0, 0, 0)),
      ...[0x01, 0x05, 0x0a, 0x0b, 0x0e, 0x15, 0x28, 0x29, 0x35, 0x37, 0x39, 0x3d],
      ...[4, 5, 6, 7, 0x0d, 0x0f, 0x14, 0x15, 0x16, 0x17, 0x18, 0x1f].map((rt) => itype(1, 0, rt, 0)),
      ...[3, 7, 9, 10, 11, 12, 13, 14, 15].map((rs) => cop(0, rs, 0, 0)),
      cop(0, 0x10, 0, 0, 0x10), cop(0, 0x1f, 31, 31, 0x7d0),
    ];
    const ignored = [cop(0, 2, 0, 0), cop(0, 6, 0, 0), cop(0, 8, 0, 0)];
    for (let fn = 0; fn < 64; fn++) if (![1, 2, 6, 8, 0x10, 0x18].includes(fn)) ignored.push(cop(0, 0x10, 0, 0, fn));
    for (const [ops, expected] of [[reserved, "RI"], [ignored, ""]] as const) {
      for (const op of ops) {
        write0(STATUS, BigInt(KERNEL));
        run(op);
        expect(exception(), op.toString(16)).toBe(expected);
      }
    }
  });

  it("has a coprocessor 2 with one register, if it is on", () => {
    const load = [0x32, 0x36, 0x3a, 0x3e].map((op) => itype(op, 0, 0, 0));
    for (const op of [cop(2, 0, a0, 5), cop(2, 5, a0, 5), ...load]) {
      write0(STATUS, BigInt(KERNEL));
      run(op);
      expect(exception()).toBe("CpU");
      expect(cpu.cop0[CAUSE] >>> 28).toBe(2);
    }
    write0(STATUS, BigInt(KERNEL | (1 << 30)));
    set(a0, 0x0123456789abcdefn);
    run(cop(2, 4, a0, 5), cop(2, 0, a1, 6), cop(2, 1, a2, 31)); // mtc2, mfc2, dmfc2
    expect([reg(a1), reg(a2)]).toEqual(["ffffffff89abcdef", "123456789abcdef"]);
  });

  it("ERET works in a delay slot, and makes SC fail", () => {
    const branch = [itype(4, 0, 0, 4), itype(5, 0, 0, 4), ((2 << 26) | ((CODE + 0x100) >> 2)) >>> 0];
    for (const op of branch) { // taken, not taken, a jump / 成立する分岐、成立しない分岐、ジャンプ
      write0(EPC, 0xffffffff80004000n);
      write0(STATUS, BigInt(KERNEL | EXL));
      run(op, ERET);
      expect(cpu.pc).toBe(0x80004000);
      expect(cpu.nextPc).toBe(0x80004004);
      expect(exception()).toBe("");
    }
    set(a0, 0xffffffff80008000n);
    set(a1, 0x1234n);
    write0(EPC, 0xffffffff00000000n | BigInt(PC + 8));
    run(itype(0x30, a0, a2, 0), itype(0x38, a0, a1, 0)); // ll, sc
    expect([reg(a1), mem.u32[0x8000 >> 2], cpu.cop0[LLADDR]]).toEqual(["1", 0x1234, 0x800]);
    run(itype(0x30, a0, a2, 0), ERET, itype(0x38, a0, a1, 0));
    expect(reg(a1)).toBe("0");
  });

  // The jump in the slot wins, after one instruction at the first one's target.
  // 1 つ目のジャンプ先で 1 命令を実行した後、遅延スロットのジャンプが優先さ
  // れる。
  it("jumps in the delay slot of a jump", () => {
    const at = (n: number) => (CODE + 4 * n) >> 2;
    const j = (n: number) => ((2 << 26) | at(n)) >>> 0;
    const jal = (n: number) => ((3 << 26) | at(n)) >>> 0;
    const mark = (bit: number) => itype(0x0d, 3, 3, bit);
    const program = (first: number, second: number) => {
      const ops = new Array<number>(24).fill(0);
      ops.splice(0, 4, first, second, mark(1), mark(2));
      ops.splice(8, 2, mark(4), mark(8));
      ops.splice(16, 2, mark(16), mark(32));
      set(3, 0n);
      set(31, 0n);
      mem.u32.set(ops, CODE >> 2);
      cpu.pc = PC;
      cpu.nextPc = PC + 4;
      const step = (cpu as unknown as { step(): number }).step.bind(cpu);
      for (let i = 0; i < 5; i++) step();
      return [Number(regs[3]), Number(BigInt.asUintN(32, regs[31]))];
    };
    // A branch there counts from where the first jump goes.
    // そこにある分岐は、1 つ目のジャンプの行き先から数える。
    expect(program(j(8), itype(4, 0, 0, 8))).toEqual([4 | 16 | 32, 0]);
    const taken = itype(4, 0, 0, 7);
    const not = itype(5, 0, 0, 7);
    expect(program(j(8), j(16))).toEqual([4 | 16 | 32, 0]);
    expect(program(j(8), jal(16))).toEqual([4 | 16 | 32, PC + 36]);
    expect(program(taken, j(16))).toEqual([4 | 16 | 32, 0]);
    expect(program(not, j(16))).toEqual([1 | 16 | 32, 0]);
    expect(program(not, jal(16))).toEqual([1 | 16 | 32, PC + 12]);
  });

  it("blames an exception in such a jump's own slot on that jump", () => {
    const j = (n: number): number => ((2 << 26) | ((CODE + 4 * n) >> 2)) >>> 0;
    write0(STATUS, BigInt(KERNEL));
    mem.u32.set([j(8), j(16), 0, 0, 0, 0, 0, 0, 0x0c], CODE >> 2); // syscall
    cpu.pc = PC;
    cpu.nextPc = PC + 4;
    const step = (cpu as unknown as { step(): number }).step.bind(cpu);
    for (let i = 0; i < 3; i++) step();
    expect(exception()).toBe("Sys");
    expect(cpu.cop0[CAUSE] >>> 31).toBe(1); // in a delay slot... / 遅延スロットで発生
    expect(cpu.cop0[EPC]).toBe(PC + 4); //     ...of the second jump / 2 つ目のジャンプの遅延スロット
  });

  it("tests r31 before it stores the return address there", () => {
    set(31, 1n);
    run(itype(1, 31, 0x11, 4)); // bgezal: the return address would be negative
                                // bgezal: 戻りアドレスなら負になる
    expect(cpu.nextPc).toBe(PC + 20);
    expect(reg(31)).toBe("ffffffff80002008");
  });

  it("multiplies 64 by 35 bits if the operands aren't sign-extended", () => {
    const mult = (a: bigint, b: bigint): string[] => {
      set(a0, a);
      set(a1, b);
      run(rtype(0x18, a0, a1, 0), rtype(0x10, 0, 0, v0), rtype(0x12, 0, 0, a2)); // mult, mfhi, mflo
      return [reg(v0), reg(a2)];
    };
    expect(mult(-3n, 7n)).toEqual(["ffffffffffffffff", "ffffffffffffffeb"]);
    expect(mult(0xffffffffn, 0x10n)).toEqual(["f", "fffffffffffffff0"]);
    expect(mult(0x10n, 0xeeffffffffn)).toEqual(["ffffffffffffffef", "fffffffffffffff0"]);
    expect(mult(0x4000000000n, 1n)).toEqual(["40", "0"]);
    expect(mult(1n, 0x4000000000n)).toEqual(["0", "0"]);
  });

  it("LWR leaves the upper half alone, except with a whole word", () => {
    mem.u32[0x9000 >> 2] = 0x89abcdef;
    const lwr = (offset: number): string => {
      set(a0, 0xffffffff80009000n);
      set(v0, 0xfedcba9876543210n);
      run(itype(0x26, a0, v0, offset));
      return reg(v0);
    };
    expect(lwr(0)).toBe("fedcba9876543289");
    expect(lwr(2)).toBe("fedcba987689abcd");
    expect(lwr(3)).toBe("ffffffff89abcdef");
  });
});

describe("n64 CPU: repeat mode", () => {
  const DATA = 0x9000;
  /** `sw count, MI_MODE`, then a store to 8 bytes full of ones or behind.
   *  `sw count, MI_MODE` の後、1 で埋めた 8 バイト、またはその後ろにストア
   *  する。 */
  function repeat(count: number, op: number, offset: number, base = 0xffffffffa0009000n): string {
    mem.u32.fill(0xffffffff, DATA >> 2, (DATA >> 2) + 8);
    set(a0, base);
    set(a1, 0xffffffffa4300000n);
    set(a2, BigInt(0x100 | (count - 1)));
    set(v0, 0x1122334455667788n);
    run(itype(0x2b, a1, a2, 0), itype(op, a0, v0, offset));
    return [...mem.u32.subarray(DATA >> 2, (DATA >> 2) + 5)].map((w) => w.toString(16).padStart(8, "0")).join(" ");
  }
  it.each<[string, number, number, number, string]>([
    // The length counts from the start of the 8 bytes.
    // 長さは 8 バイトの先頭から数える。
    ["SD", 12, 0x3f, 0, "11223344 55667788 11223344 ffffffff ffffffff"],
    ["SW", 16, 0x2b, 4, "ffffffff 55667788 55667788 55667788 ffffffff"],
    ["SW, less than a word", 1, 0x2b, 0, "55ffffff ffffffff ffffffff ffffffff ffffffff"],
    ["SH", 8, 0x29, 2, "ffff7788 55667788 ffffffff ffffffff ffffffff"],
    ["SB", 8, 0x28, 1, "ff880000 77880000 ffffffff ffffffff ffffffff"],
    ["SB, but the length ends before it", 4, 0x28, 5, "ffffffff ffffffff ffffffff ffffffff ffffffff"],
    ["SWL", 8, 0x2a, 1, "ff556677 44556677 ffffffff ffffffff ffffffff"],
    ["SWR", 8, 0x2e, 1, "77880000 77880000 ffffffff ffffffff ffffffff"],
    // Only the first of the two words it sends is repeated.
    // 送られる 2 つのワードのうち、繰り返されるのは 1 つ目だけ。
    ["SDR", 12, 0x2d, 5, "33445566 77885566 33445566 ffffffff ffffffff"],
  ])("%s, %i bytes", (_name, count, op, offset, expected) => {
    expect(repeat(count, op, offset)).toBe(expected);
    expect(machine.bus.repeating).toBe(false); // for one store only / 1 回のストアにだけ効く
    expect(machine.bus.read32(0x04300000)).toBe(count - 1);
  });

  it("stays in its 2KB row, and waits for an uncached store", () => {
    mem.u32.fill(0xffffffff, 0x9000 >> 2, 0xa000 >> 2);
    repeat(16, 0x3f, 0x7f8);
    expect(mem.u32[0x97f8 >> 2]).toBe(0x11223344);
    expect(mem.u32[0x9000 >> 2]).toBe(0x11223344);
    expect(mem.u32[0x9800 >> 2]).toBe(0xffffffff);
    expect(repeat(16, 0x2b, 0, 0xffffffff80009000n)).toBe("55667788 ffffffff ffffffff ffffffff ffffffff");
    expect(machine.bus.read32(0x04300000)).toBe(0x8f);
    machine.bus.write32(0x04300000, 0x180); // on and off: neither
                                            // オンとオフを同時に指定: どちらにもならない
    expect(machine.bus.repeating).toBe(true);
    machine.bus.write32(0x04300000, 0x80);
    expect(machine.bus.repeating).toBe(false);
  });
});
