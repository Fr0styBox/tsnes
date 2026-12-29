/**
 * Compiled drawing (src/cores/n64/jit/rdp.ts) and video filters (jit/vi.ts)
 * against the reference versions (rdp/render.ts, vi.ts).
 *
 * The reference is what gets compared with other emulators and test ROMs;
 * compiled code has to agree with it bit for bit, hidden bits included.
 * Random command lists reach corners no single game would.
 *
 * コンパイルした描画（src/cores/n64/jit/rdp.ts）とビデオフィルタ（jit/vi.ts）
 * を、基準となる実装（rdp/render.ts、vi.ts）と比較する。
 *
 * ほかのエミュレーターやテスト ROM と比べるのは基準の実装のほうで、コンパイル
 * 済みコードは、隠しビットも含めて 1 ビットも違わず基準と一致しなければなら
 * ない。ランダムなコマンドリストを使うと、1 つのゲームだけでは現れない細かい
 * 条件まで試せる。
 */

import { describe, expect, it } from "vitest";
import { RdpJit } from "../src/cores/n64/jit/rdp";
import { ViJit } from "../src/cores/n64/jit/vi";
import type { N64Bus } from "../src/cores/n64/bus";
import { HIDDEN_BASE, N64Memory, SPMEM_BASE, TMEM_BASE } from "../src/cores/n64/memory";
import { Rdp } from "../src/cores/n64/rdp/rdp";
import { VideoOutput } from "../src/cores/n64/vi";
import { COLOR_IMAGE, DEPTH_IMAGE, makeCase, random, type RdpCase, TEXTURE } from "./n64_rdp_gen";

/** An RDP with memory and nothing else, fed over the XBUS.
 *  メモリだけを持つ RDP。コマンドは XBUS から渡す。 */
function rdpOn(mem: N64Memory): { rdp: Rdp; send: (words: number[]) => void } {
  mem.u8.fill(0, SPMEM_BASE, HIDDEN_BASE);
  const rdp = new Rdp({ mem, raise() {} } as unknown as N64Bus);
  rdp.xbus = true;
  const send = (words: number[]): void => {
    for (let i = 0; i < words.length; i += 1024) {
      const part = words.slice(i, i + 1024);
      mem.u32.set(part, SPMEM_BASE >> 2);
      rdp.regWrite(0, 0);
      rdp.regWrite(1, part.length * 4);
    }
  };
  return { rdp, send };
}

function draw(mem: N64Memory, c: RdpCase, compiled: boolean): RdpJit | null {
  const { rdp, send } = rdpOn(mem);
  if (compiled) {
    rdp.jit = new RdpJit(mem, rdp.modes);
    rdp.jit.hot = 0; // compile right away / すぐにコンパイルする
  }
  for (const [at, words] of [[COLOR_IMAGE, c.color], [DEPTH_IMAGE, c.depth], [TEXTURE, c.texture]] as const) {
    mem.u32.set(words, at >> 2);
    mem.u8.fill(0, HIDDEN_BASE + at / 2, HIDDEN_BASE + (at + words.byteLength) / 2);
  }
  send(c.commands);
  return rdp.jit;
}

const same = (a: Uint8Array, b: Uint8Array): boolean => Buffer.compare(a, b) === 0;

describe("n64 compiled drawing", () => {
  const reference = new N64Memory();
  const compiled = new N64Memory();
  const part = (m: N64Memory, at: number, bytes: number): Uint8Array => m.u8.subarray(at, at + bytes);

  // Besides the first few hundred cases, some that reach rare corners
  // (palettes with differing copies, textures wrapping past row 255). They
  // were found by breaking the compiler on purpose and seeing what noticed.
  // 最初の数百ケースのほかに、めったにない条件になるものを加えてある（コピー
  // ごとに内容が違うパレット、255 行を超えて折り返すテクスチャ）。コンパイラを
  // わざと壊し、どのケースで分かるかを見て探した。
  it.each([
    ["1-cycle", 0, 400, [1051, 1070, 1525]],
    ["2-cycle", 1, 400, [401, 449, 500, 1496]],
    ["copy", 2, 200, []],
    ["fill", 3, 200, []],
  ])("%s mode matches the reference renderer", (_, cycle, count, rare) => {
    let drawn = 0;
    for (const seed of [...Array.from({ length: count }, (_, i) => i + 1), ...rare]) {
      const c = makeCase(seed, { cycle });
      draw(reference, c, false);
      drawn += draw(compiled, c, true)!.stats.drawn;
      for (const [at, { byteLength }] of [[COLOR_IMAGE, c.color], [DEPTH_IMAGE, c.depth]] as const) {
        const equal = same(part(reference, at, byteLength), part(compiled, at, byteLength)) &&
          same(part(reference, HIDDEN_BASE + at / 2, byteLength / 2), part(compiled, HIDDEN_BASE + at / 2, byteLength / 2));
        expect(equal, `case ${seed}: ${c.about}`).toBe(true);
      }
    }
    // Most of the random settings are odd ones; make sure enough of them
    // really were compiled.
    // ランダムな設定のほとんどは変わったものになる。そのうち十分な数が、実際に
    // コンパイルされたことを確かめる。
    expect(drawn).toBeGreaterThan(count / 10);
  });
});

describe("n64 texture loads", () => {
  // Whole words are copied directly, but only if the source is aligned to
  // them. The same texels from an odd halfword take the general route.
  // ワード全体は直接コピーするが、転送元の境界がワードに揃っているときに限る。
  // 同じテクセルでも、奇数番目のハーフワードから始まる場合は汎用の処理になる。
  it("give the same result with and without the shortcut", () => {
    const mem = new N64Memory();
    const { send } = rdpOn(mem);
    const r = random(7);
    const pick = (n: number): number => Math.floor(r() * n);
    for (let n = 0; n < 300; n++) {
      const size = 1 + pick(2);
      const data = Array.from({ length: 0x900 }, () => pick(0x10000));
      const tile = 0x35000000 | (pick(5) << 21) | (size << 19) | (pick(20) << 9) | pick(256);
      const [s, t] = [pick(4) * 4, pick(3)];
      const load = pick(2)
        ? [0x33000000 | (s << 12) | t, ((s + 1 + pick(1000)) << 12) | pick(4096)]
        : [0x34000000 | (s << 14) | (t << 2), ((s + 1 + pick(60)) << 14) | ((t + pick(16)) << 2)];
      const results = [0, 2].map((offset) => {
        data.forEach((v, i) => (mem.u16[((TEXTURE + offset) / 2 + i) ^ 1] = v));
        mem.u8.fill(0, TMEM_BASE, TMEM_BASE + 0x1000);
        send([0x3d000000 | (size << 19) | 63, TEXTURE + offset, tile, 0, ...load]);
        return mem.u8.slice(TMEM_BASE, TMEM_BASE + 0x1000);
      });
      expect(same(results[0], results[1]), `load ${n}: ${[tile, ...load].map((v) => (v >>> 0).toString(16)).join(" ")}`).toBe(true);
      expect(results[0].some((v) => v !== 0)).toBe(true);
    }
  });
});

describe("n64 compiled video filters", () => {
  it("match the reference on random images", () => {
    const mem = new N64Memory();
    const reference = new VideoOutput(mem);
    const compiled = new VideoOutput(mem);
    compiled.jit = new ViJit(mem);
    const vi = new Uint32Array(16);
    const base = 0x100000;
    for (let seed = 1; seed <= 48; seed++) {
      const r = random(seed);
      const pick = (n: number): number => Math.floor(r() * n);
      // Slowly varying colors, as dithering leaves them, or completely random
      // ones.
      // ディザリングの後のようにゆっくり変わる色か、完全にランダムな色。
      const smooth = r() < 0.6;
      const solid = r() < 0.5 ? 0.95 : 0.4;
      let color = pick(0x10000);
      for (let i = (base - 0x4000) >> 1; i < (base + 0x60000) >> 1; i++) {
        if (!smooth || r() < 0.05) color = pick(0x10000);
        mem.u16[i] = ((color + (pick(3) - 1) * 0x842) & 0xfffe) | (r() < solid ? 1 : pick(2));
        mem.u8[HIDDEN_BASE + i] = r() < solid ? 0 : pick(4);
      }
      const wide = pick(3) === 0;
      const width = [320, 319, 640, 33][pick(4)];
      vi[0] = (wide ? 3 : 2) | ((seed & 15) << 3 & 0x18) | (pick(4) << 8) | (pick(2) << 16); // gamma, divot; AA; dither filter
                                                                                             // ガンマ、divot、AA、ディザフィルタ
      vi[1] = base + pick(8) * (wide ? 4 : 2);
      vi[2] = width + pick(3);
      vi[6] = 525;
      vi[9] = ((108 + pick(2) * 21) << 16) | (748 - pick(2) * 33);
      vi[10] = (37 << 16) | (37 + 80);
      vi[12] = Math.round((width * 1024) / 640);
      vi[13] = 0x400;
      reference.scan(vi, 0);
      compiled.scan(vi, 0);
      expect(compiled.width).toBe(reference.width);
      expect(Buffer.compare(Buffer.from(compiled.pixels.buffer), Buffer.from(reference.pixels.buffer)), `picture ${seed}`).toBe(0);
    }
  });
});
