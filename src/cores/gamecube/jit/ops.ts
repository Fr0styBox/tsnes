/**
 * WebAssembly opcodes that the N64's compilers have no use for, and an
 * assembler that knows a few more things than theirs. Both add to
 * ../../n64/jit/wasm.ts, which explains how the names are made up and what an
 * opcode is.
 */

import { Func } from "../../n64/jit/wasm";

/** For single numbers. `extend8_s` copies bit 7 of an i32 to all bits above it:
 *  a signed byte becomes a signed number. */
export const Op2 = {
  i32_extend8_s: 0xc0, i32_extend16_s: 0xc1,
  i64_lt_u: 0x54, i64_gt_u: 0x56,
  f64_gt: 0x64, f64_ge: 0x66, f64_min: 0xa4, f64_max: 0xa5,
  f32_gt: 0x5e, f32_ge: 0x60,
} as const;

/**
 * Vectors of two doubles (f64x2) or four singles (f32x4). They are written with
 * a prefix, 0xfd, in front.
 *
 * Two of them change between the two: `demote_f64x2_zero` rounds two doubles to
 * the first two singles and makes the others zero, and `promote_low_f32x4`
 * makes doubles of the first two. `load32_zero` loads the first single only.
 */
export const Simd2 = {
  f64x2_splat: 0x14, f64x2_extract_lane: 0x21, f64x2_replace_lane: 0x22, i64x2_splat: 0x12,
  f64x2_eq: 0x47, f64x2_ge: 0x4c,
  f32x4_demote_f64x2_zero: 0x5e, f64x2_promote_low_f32x4: 0x5f,
  f32x4_splat: 0x13, f32x4_extract_lane: 0x1f, f32x4_replace_lane: 0x20, i64x2_extract_lane: 0x1d,
  f32x4_eq: 0x41, f32x4_ge: 0x46, v128_load32_zero: 0x5c,
  f32x4_abs: 0xe0, f32x4_neg: 0xe1, f32x4_add: 0xe4, f32x4_sub: 0xe5, f32x4_mul: 0xe6, f32x4_div: 0xe7,
  f64x2_abs: 0xec, f64x2_neg: 0xed, f64x2_add: 0xf0, f64x2_sub: 0xf1, f64x2_mul: 0xf2, f64x2_div: 0xf3,
} as const;

/** The assembler, with a few additions. */
export class Code extends Func {
  /** Positions of the jumps marked with unlikely(). */
  readonly rare: number[] = [];

  // The bytes themselves are private in Func. Brackets get at them.

  get size(): number {
    return this["len"];
  }
  get content(): Uint8Array {
    return this["bytes"]();
  }
  append(bytes: Uint8Array): this {
    const size = this.size + bytes.length;
    if (size > this["buf"].length) {
      const larger = new Uint8Array(2 * size);
      larger.set(this.content);
      this["buf"] = larger;
    }
    this["buf"].set(bytes, this.size);
    this["len"] = size;
    return this;
  }

  /** Push an f64. Stored as it is: eight bytes, lowest first. */
  double(v: number): this {
    this.byte(0x44);
    for (const b of new Uint8Array(new Float64Array([v]).buffer)) this.byte(b);
    return this;
  }

  /** Push an f32. */
  float(v: number): this {
    this.byte(0x43);
    for (const b of new Uint8Array(new Float32Array([v]).buffer)) this.byte(b);
    return this;
  }

  /** The condition of the `if` or `br_if` that follows is hardly ever true.
   *  What that is good for: see branchHints() in module.ts. */
  unlikely(): this {
    this.rare.push(this.size);
    return this;
  }
}
