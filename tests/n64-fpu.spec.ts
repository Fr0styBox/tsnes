/**
 * The FPU against results measured on consoles: chosen difficult inputs
 * (n64-fpu-cases.txt) and hashes over many random ones, both from
 * n64-systemtest.
 *
 *   STRESS=1 npx vitest run tests/n64-fpu.spec.ts     millions of random inputs
 *
 * FPU を、実機で測定された結果と比較する。難しい入力を選んだもの
 * （n64-fpu-cases.txt）と、多数のランダムな入力から求めたハッシュがあり、どちら
 * も n64-systemtest のもの。
 *
 *   STRESS=1 npx vitest run tests/n64-fpu.spec.ts     何百万ものランダムな入力
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { N64 } from "../src/cores/n64/n64";

const rom = new Uint8Array(0x2000);
rom.set([0x80, 0x37, 0x12, 0x40, 0, 0, 0, 0, 0x80, 0x00, 0x04, 0x00]);
const { cpu } = new N64(rom);
const { cop1, cop0 } = cpu;
const regs = new BigUint64Array(cop1.regsBytes().buffer, cop1.regsBytes().byteOffset, 32);

const STATUS = 12;
const CAUSE = 13;
const EPC = 14;
const NORMAL = 0x34000000; // Status: FPU on, 32 registers / Status: FPU は有効、レジスタは 32 個
const EXL = 2;
const PC = 0x80001000;
const FS = 1 << 24;
const CONDITION = 1 << 23;

/** Execute one COP1 instruction. True if it raised an exception.
 *  COP1 命令を 1 つ実行する。例外が起きれば true。 */
function run(op: number, fcr31: number): boolean {
  cop0[STATUS] = NORMAL;
  cop0[CAUSE] = 0x20000000; // left over from something else / 別の例外で残った値
  cop1.fcr31 = fcr31;
  cop1.execute(op, PC);
  const failed = (cop0[STATUS] & EXL) !== 0;
  if (failed) {
    expect((cop0[CAUSE] >> 2) & 31).toBe(15); // FPE
    expect(cop0[CAUSE] >>> 28).toBe(0);
    expect(cop0[EPC]).toBe(PC);
    expect(cpu.pc).toBe(0x80000180);
  }
  return failed;
}

const FORMATS: Record<string, number> = { f32: 0x10, f64: 0x11, i32: 0x14, i64: 0x15 };
/** f4 = f0 op f2 */
const encode = (fn: number, from: string) =>
  ((0x11 << 26) | (FORMATS[from] << 21) | (2 << 16) | (4 << 6) | fn) >>> 0;
/** "Convert" comes in all of these, by rounding mode.
 *  "Convert"には、丸めモードごとにこれらの命令がある。 */
const TO_INTEGER: Record<string, [number, number[]]> = {
  ConvertToW: [0x24, [0x0c, 0x0d, 0x0e, 0x0f]],
  ConvertToL: [0x25, [0x08, 0x09, 0x0a, 0x0b]],
};
const SIMPLE: Record<string, number> = {
  Add: 0, Sub: 1, Mul: 2, Div: 3, Sqrt: 4, Abs: 5, Neg: 7, CvtS: 0x20, CvtD: 0x21,
};
const OLD = 0x0123456789abcdefn;

describe("n64 FPU", () => {
  const cases = readFileSync(join(__dirname, "n64-fpu-cases.txt"), "utf8").split("\n").filter((l) => l && l[0] !== "#");

  /** One instruction, one mode, with every combination of enabled exceptions
   *  that makes a difference.
   *  1 つの命令を 1 つのモードで調べる。例外の許可は、違いが出る組み合わせを
   *  すべて試す。 */
  function check(what: string, op: number, fcr31: number, a: bigint, b: bigint, cause: number, result: bigint): void {
    const start = (enables: number, causes = 0) => {
      regs[0] = a;
      regs[2] = b;
      regs[4] = OLD;
      return run(op, fcr31 | (enables << 7) | (causes << 12));
    };
    const see = (failed: boolean) => ({ failed, result: regs[4].toString(16), fcr31: cop1.fcr31.toString(16) });
    const unimplemented = cause === 32;
    if (!unimplemented) {
      for (const enables of [0, ~cause & 31]) {
        if (enables & 3 && cause & 2) continue; // below / 下で調べる
        for (const before of [0, ~enables & 31]) {
          expect(see(start(enables, before)), what).toEqual({
            failed: false,
            result: result.toString(16),
            fcr31: (fcr31 | (enables << 7) | (cause << 12) | (cause << 2)).toString(16),
          });
        }
      }
      if (cause === 0) return;
    }
    // Underflow can be reported but not raised: then it is "unimplemented".
    // アンダーフローは報告できるが、例外にはできない。その場合は「未実装」
    // （unimplemented）になる。
    const tiny = cause === 3;
    for (const enables of unimplemented ? [31, 0] : tiny ? [31, 3, 2, 1] : [31, cause]) {
      const raised = unimplemented || tiny ? 32 : cause;
      expect(see(start(enables)), what).toEqual({
        failed: true,
        result: OLD.toString(16),
        fcr31: (fcr31 | (enables << 7) | (raised << 12)).toString(16),
      });
    }
  }

  it("computes, rounds and reports like the chip", () => {
    let n = 0;
    for (const line of cases) {
      const [question, answer] = line.split(" = ");
      const [name, from, , fs, mode, ...operands] = question.split(" ");
      const [a, b = 0n] = operands.map((v) => BigInt(`0x${v}`));
      const cause = answer === "E" ? 32 : parseInt(answer.split(" ")[0], 16);
      const result = answer === "E" ? 0n : BigInt(`0x${answer.split(" ")[1]}`);
      for (const rm of mode === "-" ? [0, 1, 2, 3] : [Number(mode)]) {
        const fcr31 = (fs === "1" ? FS : 0) | rm;
        const integer = TO_INTEGER[name];
        if (!integer) {
          const fn = SIMPLE[name] ?? SIMPLE[name.slice(0, -1)];
          check(line, encode(fn, from), fcr31, a, b, cause, result);
        } else {
          check(line, encode(integer[0], from), fcr31, a, b, cause, result);
          // These have the mode built in, and ignore the other one.
          // これらは丸めモードが命令に含まれていて、設定されているモードは無視
          // する。
          for (const other of [2, 3]) check(line, encode(integer[1][rm], from), fcr31 ^ rm ^ other, a, b, cause, result);
        }
        n++;
      }
    }
    expect(n).toBe(1398);
  });

  it("compares", () => {
    const quiet = [0x7fc00000, 0x7fffffff, 0xffc00000, 0xffffffff];
    const signaling = [0x7f800001, 0x7fbfffff, 0xff800001, 0xffbfffff];
    const numbers = [0x3f800000, 0xbf800000, 0, 0x80000000, 0x7f800000, 0xff800000, 1, 0x7fffff, 0x80000001, 0x807fffff];
    const f32 = new Float32Array(1);
    const u32 = new Uint32Array(f32.buffer);
    const value = (bits: number) => {
      u32[0] = bits;
      return f32[0];
    };
    const wide = (bits: number, isNaN: boolean) =>
      // Sign, exponent, the bit that makes it quiet, and the rest.
      // 符号、指数、quiet NaN にするビット、残り。
      isNaN ? (BigInt((bits >>> 31) << 3 | 7) << 60n) | (BigInt((bits & 0x400000 ? 0xff8 : 0xff0)) << 48n) | BigInt(bits & 0x3fffff) : new BigUint64Array(new Float64Array([value(bits)]).buffer)[0];
    for (const a of [...quiet, ...signaling, ...numbers]) {
      for (const b of [...quiet, ...signaling, ...numbers]) {
        const aNaN = quiet.includes(a) || signaling.includes(a);
        const bNaN = quiet.includes(b) || signaling.includes(b);
        for (let cond = 0; cond < 16; cond++) {
          const [x, y] = [value(a), value(b)];
          const yes = (cond & 4 && x < y) || (cond & 2 && x === y) || (cond & 1 && (aNaN || bNaN)) ? CONDITION : 0;
          const invalid = quiet.includes(a) || quiet.includes(b) || (cond & 8 && (aNaN || bNaN)) ? 16 : 0;
          for (const [fmt, p, q] of [["f32", BigInt(a), BigInt(b)], ["f64", wide(a, aNaN), wide(b, bNaN)]] as const) {
            const op = encode(0x30 | cond, fmt);
            [regs[0], regs[2]] = [p, q];
            expect(run(op, yes ^ CONDITION)).toBe(false);
            expect(cop1.fcr31).toBe(yes | (invalid << 12) | (invalid << 2));
            [regs[0], regs[2]] = [p, q];
            expect(run(op, CONDITION | (31 << 7))).toBe(!!invalid);
            expect(cop1.fcr31).toBe((invalid ? CONDITION : yes) | (31 << 7) | (invalid << 12));
          }
        }
      }
    }
  });

  it("moves bits without looking at them", () => {
    for (const fmt of ["f32", "f64"]) {
      regs[0] = 0x012345677f800001n; // as a single, a NaN it would refuse
                                     // 単精度として見ると、受け付けられない NaN
      expect(run(encode(0x06, fmt), 0x1f << 12)).toBe(false);
      expect(regs[4]).toBe(regs[0]);
      expect(cop1.fcr31).toBe(0x1f << 12);
    }
  });

  it("refuses what isn't an instruction", () => {
    const defined = (fmt: number, fn: number) =>
      fmt >= 0x14 ? fn === 0x20 || fn === 0x21 : fn < 0x10 || fn >= 0x30 || fn === 0x24 || fn === 0x25 || fn === (fmt === 0x10 ? 0x21 : 0x20);
    const ops: number[] = [];
    for (let rs = 0; rs < 32; rs++) {
      if (![0, 1, 2, 4, 5, 6, 8, 0x10, 0x11, 0x14, 0x15].includes(rs)) ops.push(rs << 21);
    }
    for (let ft = 4; ft < 32; ft++) ops.push((8 << 21) | (ft << 16));
    for (const fmt of [0x10, 0x11, 0x14, 0x15]) {
      for (let fn = 0; fn < 64; fn++) if (!defined(fmt, fn)) ops.push((fmt << 21) | fn);
    }
    for (const op of ops) {
      expect(run(((0x11 << 26) | op) >>> 0, 0)).toBe(true);
      expect(cop1.fcr31).toBe(1 << 17);
    }
  });

  it("control registers", () => {
    const ctc1 = (n: number) => ((0x11 << 26) | (6 << 21) | (2 << 16) | (n << 11)) >>> 0;
    const cfc1 = (n: number) => ((0x11 << 26) | (2 << 21) | (3 << 16) | (n << 11)) >>> 0;
    const write = (v: number) => {
      cpu.gpr[4] = v;
      return run(ctc1(31), 0);
    };
    for (const v of [0, 0b11111111111110111110000011111 << 2 | 3, 0xfffff07f, 0]) {
      if ((v >>> 12) & (v >>> 7) & 31 || v & (1 << 17)) continue;
      expect(write(v)).toBe(false);
      expect(cop1.fcr31).toBe(v & 0x0183ffff);
    }
    cpu.gpr[4] = 0x123;
    run(ctc1(0), 0);
    run(cfc1(0), 0);
    expect(cpu.gpr[6]).toBe(0xa00);
    // Exceptions by hand: enabled ones, and "unimplemented" always.
    // 例外を手動で起こす。許可されているものだけが起き、「未実装」は必ず
    // 起きる。
    for (let bit = 0; bit < 5; bit++) {
      expect(write(1 << (12 + bit))).toBe(false);
      expect(write((1 << (12 + bit)) | (1 << (7 + bit)))).toBe(true);
      expect(cop1.fcr31).toBe((1 << (12 + bit)) | (1 << (7 + bit)));
    }
    expect(write(1 << 17)).toBe(true);
  });

  it("registers, 32 or 16 of them", () => {
    const half = (op: number): void => {
      cop1.fr = false;
      cop1.execute(op, PC);
      cop1.fr = true;
    };
    const bits = (v: number) => BigInt(new Uint32Array(new Float32Array([v]).buffer)[0]);
    const op3 = (fn: number, fd: number, fs: number, ft: number) =>
      ((0x11 << 26) | (0x10 << 21) | (ft << 16) | (fs << 11) | (fd << 6) | fn) >>> 0;
    cop0[STATUS] = NORMAL;
    cop1.fcr31 = 0;
    regs[28] = bits(-10) | (0x1234567n << 32n);
    regs[29] = bits(10) | (0x1234567n << 32n);
    regs[30] = bits(16) | (0x1234567n << 32n);
    regs[31] = bits(-16) | (0x1234567n << 32n);
    half(op3(0, 1, 29, 30)); // f1 = f28 + f30
    expect(regs[1]).toBe(bits(6));
    half(op3(0, 2, 28, 31)); // f2 = f28 + f31
    expect(regs[2]).toBe(bits(-26));
    half(op3(6, 19, 31, 0)); // mov.s copies everything / mov.s はすべてをコピーする
    expect(regs[19]).toBe(regs[30]);
    // Moves from and to the CPU: odd ones are the upper halves of even ones.
    // CPU との間の転送。奇数番目は、偶数番目のレジスタの上位半分になる。
    [regs[0], regs[1]] = [0x0000111122223333n, 0x4444555566667777n];
    cpu.gpr[4] = 0x77776666;
    half(((0x11 << 26) | (4 << 21) | (2 << 16) | (1 << 11)) >>> 0); // mtc1 v0, f1
    expect([regs[0], regs[1]]).toEqual([0x7777666622223333n, 0x4444555566667777n]);
    half(((0x11 << 26) | (1 << 21) | (3 << 16) | (1 << 11)) >>> 0); // dmfc1 v1, f1
    expect([cpu.gpr[7], cpu.gpr[6]]).toEqual([0x77776666, 0x22223333]);
  });
});

describe("n64 FPU, random inputs", () => {
  const MASK64 = (1n << 64n) - 1n;
  const MASK128 = (1n << 128n) - 1n;
  /** The generator of the original, "oorandom": PCG32 and PCG64.
   *  元のテストで使われている乱数生成器"oorandom"。PCG32 と PCG64。 */
  function pcg32(): () => bigint {
    const inc = (1442695040888963407n << 1n) | 1n;
    let state = 0n;
    const next = (): bigint => {
      const s = state;
      state = (s * 6364136223846793005n + inc) & MASK64;
      const x = Number((((s >> 18n) ^ s) >> 27n) & 0xffffffffn);
      const rot = Number(s >> 59n);
      return BigInt(((x >>> rot) | (x << (-rot & 31))) >>> 0);
    };
    next();
    next();
    return next;
  }
  function pcg64(): () => bigint {
    const inc = (0x2fe0e169ffbd06e35bc307bd4d2f814fn << 1n) | 1n;
    let state = 0n;
    const next = (): bigint => {
      const s = state;
      state = (s * 47026247687942121848144207491837523525n + inc) & MASK128;
      const x = (((s >> 29n) ^ s) >> 58n) & MASK64;
      const rot = s >> 122n;
      return ((x >> rot) | (x << (64n - rot))) & MASK64;
    };
    next();
    next();
    return next;
  }

  const stress = !!process.env.STRESS;
  it.each([
    ["ADD.S", "f32", 0, 3000, 0x341aa5e3310b4ab0n, 3000000, 0x464cfdae544a9be0n],
    ["ADD.D", "f64", 0, 3000, 0xe888e60dc53b5a03n, 3000000, 0x25d261c14617031en],
    ["SUB.S", "f32", 1, 3000, 0xa56dbeaf17cd7173n, 3000000, 0x5906d66d6ed35481n],
    ["SUB.D", "f64", 1, 3000, 0x79d3b74f1bc3ff24n, 3000000, 0xe6dee76e5196222fn],
    ["MUL.S", "f32", 2, 2000, 0x170788e9b03e2c0an, 2000000, 0xd6fcbec0926cc113n],
    ["MUL.D", "f64", 2, 2000, 0x15e6d76853f4df59n, 2000000, 0xe2c05aaec9cc1dc4n],
    ["DIV.S", "f32", 3, 2000, 0x55c6839600fd0fa2n, 2000000, 0x76efe398daa10453n],
    ["DIV.D", "f64", 3, 2000, 0xa2ae9ba9a3fec554n, 2000000, 0xf64eb203f41fe776n],
    ["SQRT.S", "f32", 4, 2000, 0x276c42a0e3a11a1n, 2000000, 0x4fde48202eec2625n],
    ["SQRT.D", "f64", 4, 2000, 0x6cb8986281efca80n, 2000000, 0x88edc4c0aec12da4n],
    ["CVT.S.W", "i32", 0x20, 2000, 0x8ac09585da537355n, 2000000, 0x1adc160325245c23n],
    ["CVT.W.S", "f32", 0x24, 2000, 0x41ca013057f72659n, 2000000, 0x1e1b3c375a34d773n],
  ] as const)("%s", { timeout: 120_000 }, (_, from, fn, few, fewHash, many, manyHash) => {
    const single = from !== "f64";
    const random = single ? pcg32() : pcg64();
    const op = encode(fn, from);
    let hash = 0n;
    regs[4] = 0n;
    for (let i = 0; i < (stress ? many : few); i++) {
      regs[0] = random();
      regs[2] = random();
      run(op, (i & 1 ? FS : 0) | ((i >> 1) & 3));
      // After an exception, that is the result from before.
      // 例外の後は、前の結果が残っている。
      hash = (hash * 397n) & MASK64 ^ regs[4];
      hash = (hash * 397n) & MASK64 ^ BigInt(cop1.fcr31);
    }
    expect(hash.toString(16)).toBe((stress ? manyHash : fewHash).toString(16));
  });
});
