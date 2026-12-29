/**
 * WebAssembly opcodes the N64's compilers had no use for. They belong in
 * ../../n64/jit/wasm.ts, which explains them, and will move there when the
 * assembler moves to a place that both consoles share.
 */

import { Func } from "../../n64/jit/wasm";

export const Op2 = {
  i32_extend8_s: 0xc0, i32_extend16_s: 0xc1,
  i64_lt_u: 0x54, i64_gt_u: 0x56,
  f64_gt: 0x64, f64_ge: 0x66, f64_min: 0xa4, f64_max: 0xa5,
  f32_gt: 0x5e, f32_ge: 0x60,
} as const;

/** Vectors of two doubles (f64x2) or four singles (f32x4). */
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

  /** The condition of the `if` or `br_if` that follows is hardly ever true. */
  unlikely(): this {
    this.rare.push(this["len"]);
    return this;
  }
}

/**
 * Add branch hints to a module.
 *
 * The browser's compiler puts code in memory in the order it was written,
 * and the processor reads it ahead in that order. Special cases in between
 * cost room in the instruction cache even if they never happen. With a hint,
 * the compiler moves them behind the end of the function.
 *
 * Hints are in a "custom section", which is how WebAssembly is extended:
 * whoever doesn't know its name skips it. It must come before the code
 * (section 10), and lists for each function the position of each jump, from
 * the start of the function's body, and 0 for unlikely or 1 for likely.
 *
 * `imported` is how many functions the module imports; they come first in
 * the numbering.
 */
export function addHints(module: Uint8Array, funcs: readonly Code[], imported: number): Uint8Array<ArrayBuffer> {
  const hinted = funcs.map((f, i) => ({ f, i })).filter(({ f }) => f.rare.length > 0);
  const body = new Code([], []);
  const name = new TextEncoder().encode("metadata.code.branch_hint");
  body.u(name.length).op(...name).u(hinted.length);
  for (const { f, i } of hinted) {
    // A body is: size, declarations of locals, code, end.
    const all = f.encode();
    let size = 1;
    while (all[size - 1] & 0x80) size++;
    const locals = all.length - size - f["len"] - 1;
    body.u(imported + i).u(f.rare.length);
    for (const at of f.rare) body.u(locals + at).u(1).byte(0);
  }
  const content = body["bytes"]();
  const head = new Code([], []).byte(0).u(content.length)["bytes"]();
  // Find the code section, from one section to the next.
  let at = 8;
  while (module[at] !== 10) {
    let size = 0;
    let shift = 0;
    let p = at + 1;
    for (; ; p++) {
      size |= (module[p] & 0x7f) << shift;
      shift += 7;
      if (!(module[p] & 0x80)) break;
    }
    at = p + 1 + size;
  }
  const out = new Uint8Array(module.length + head.length + content.length);
  out.set(module.subarray(0, at));
  out.set(head, at);
  out.set(content, at + head.length);
  out.set(module.subarray(at), at + head.length + content.length);
  return out;
}
