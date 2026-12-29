/**
 * RSP behavior the krom ROMs don't reach. No ROM needed: ops are
 * assembled by hand and executed straight out of IMEM.
 *
 * krom の ROM では調べられない RSP の動作。命令を手で組み立て、IMEM から直接
 * 実行するので、ROM は必要ない。
 */

import { describe, expect, it } from "vitest";
import { N64 } from "../src/cores/n64/n64";

function makeMachine(): N64 {
  const rom = new Uint8Array(0x2000);
  rom.set([0x80, 0x37, 0x12, 0x40, 0, 0, 0, 0, 0x80, 0, 0x04, 0], 0);
  return new N64(rom);
}

/** COP2 compute op: fn, element, vt, vs, vd.
 *  COP2 の計算命令: fn、エレメント、vt、vs、vd。 */
const vop = (fn: number, e: number, vt: number, vs: number, vd: number): number =>
  ((0x12 << 26) | (1 << 25) | (e << 21) | (vt << 16) | (vs << 11) | (vd << 6) | fn) >>> 0;
const BREAK = 0x0000000d;

/** Small deterministic generator (no Math.random: failures must repeat).
 *  小さな決定的乱数生成器（失敗を再現できなければならないので、Math.random は使
 *  わない）。 */
function lcg(seed: number): () => number {
  let s = seed;
  return () => (s = (Math.imul(s, 1103515245) + 12345) >>> 0) >>> 16;
}

function runOp(op: number, seed: number): { regs: number[]; acc: number[]; flags: number[] } {
  const m = makeMachine();
  const { rsp } = m.bus;
  const rnd = lcg(seed);
  for (let i = 0; i < 256; i++) rsp.vpr[i] = rnd();
  for (let n = 0; n < 8; n++) {
    rsp.accHi[n] = rnd();
    rsp.accMd[n] = rnd();
    rsp.accLo[n] = rnd();
  }
  rsp.vcoLo = rnd() & 0xff;
  rsp.vcoHi = rnd() & 0xff;
  rsp.vccLo = rnd() & 0xff;
  rsp.vccHi = rnd() & 0xff;
  rsp.vce = rnd() & 0xff;
  m.bus.write32(0x04001000, op);
  m.bus.write32(0x04001004, BREAK);
  m.bus.write32(0x04080000, 0); // SP_PC
  m.bus.write32(0x04040010, 1); // SP_STATUS: clear halt / SP_STATUS: 停止を解除
  m.bus.tick(100); //              the RSP runs from the event loop / RSP はイベントループから動く
  expect(rsp.halted).toBe(true);
  return {
    regs: Array.from(rsp.vpr),
    acc: [...rsp.accHi, ...rsp.accMd, ...rsp.accLo],
    flags: [rsp.vcoLo, rsp.vcoHi, rsp.vccLo, rsp.vccHi, rsp.vce],
  };
}

describe("n64 RSP vector unit", () => {
  // The RSP latches both source registers before writing any lane, so
  // naming the destination as a source must not change the result.
  // F3D's clip test does exactly that with a broadcast element
  // (VMADH v21, v29, v21[0]); getting it wrong culled every triangle
  // left of the screen center in Super Mario 64.
  // RSP はどのレーンに書き込むよりも前に、両方のソースレジスタをラッチする。
  // そのため、書き込み先をソースにも指定しても結果は変わらない。F3D のクリップ
  // 判定は、エレメントを全レーンに配る形でこれを使っている（VMADH v21, v29,
  // v21[0]）。ここを間違えると、「スーパーマリオ 64」で画面の中央より左にある
  // 三角形がすべて除去された。
  it("results don't depend on vd aliasing a source register", () => {
    const [VS, VT, OTHER] = [2, 3, 1];
    for (let fn = 0; fn < 0x40; fn++) {
      for (let e = 0; e < 16; e++) {
        const seed = fn * 16 + e + 1;
        const lanes = (r: { regs: number[] }, reg: number) => r.regs.slice(reg * 8, reg * 8 + 8);
        const plain = runOp(vop(fn, e, VT, VS, OTHER), seed);
        const expected = lanes(plain, OTHER);
        const label = `fn 0x${fn.toString(16)} e${e}`;
        // VRCP/VRSQ/VMOV write a single lane, picked by the vs field:
        // the other lanes keep whatever the destination held before.
        // VRCP/VRSQ/VMOV は、vs フィールドで選ばれた 1 つのレーンだけに
        // 書き込む。ほかのレーンには、書き込み先に前からあった値が残る。
        const oneLane = fn >= 0x30 && fn <= 0x36;
        const noWrite = fn === 0x37 || fn === 0x3f;
        for (const alias of oneLane ? [VT] : [VT, VS]) {
          const got = runOp(vop(fn, e, VT, VS, alias), seed);
          if (oneLane) expect(lanes(got, alias)[VS & 7], label).toBe(expected[VS & 7]);
          else if (!noWrite) expect(lanes(got, alias), `${label} vd=v${alias}`).toEqual(expected);
          expect(got.acc, `${label} accumulator`).toEqual(plain.acc);
          expect(got.flags, `${label} flags`).toEqual(plain.flags);
        }
      }
    }
  });
});
