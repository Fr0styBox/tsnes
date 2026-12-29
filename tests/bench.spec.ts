/**
 * Headless performance probe (BENCH=1 npx vitest run tests/bench.spec.ts).
 * Runs a rendering-heavy workload and reports emulated-fps headroom.
 *
 * 画面なしで性能を測る（BENCH=1 npx vitest run tests/bench.spec.ts）。描画の
 * 重い処理を動かし、実機の速度に対してどれだけ余裕があるかを fps で示す。
 */

import { it } from "vitest";
import { describeSpeed, measureSpeed } from "../src/web/benchmark";
import { haveRom, loadNes } from "./helpers";
import { haveN64Rom, loadN64 } from "./n64_helpers";

const ROM = "nes-test-roms/mmc3_test/4-scanline_timing.nes";
const N64_ROM = "N64NICCC/N64NICCC.N64";

it.skipIf(!process.env.BENCH || !haveRom(ROM))("throughput", () => {
  const nes = loadNes(ROM);
  // Warm-up (JIT) then measured run.
  // JIT を温めてから測る。
  for (let i = 0; i < 120; i++) nes.runFrame();
  const frames = 1200;
  const t0 = performance.now();
  for (let i = 0; i < frames; i++) nes.runFrame();
  const dt = (performance.now() - t0) / 1000;
  const fps = frames / dt;
  console.log(
    `${frames} frames in ${dt.toFixed(2)}s = ${fps.toFixed(0)} fps (${(fps / 60.1).toFixed(1)}x realtime)`,
  );
});

it.skipIf(!process.env.BENCH || !haveN64Rom(N64_ROM))("n64 throughput", async () => {
  // NICCC draws shaded RDP triangles every frame, so it measures the
  // interpreter and the rasterizer together under a heavy rendering load.
  // NICCC は毎フレーム、シェーディングされた RDP の三角形を描く。そのため、描画
  // の重い状態でインタプリタとラスタライザをまとめて測れる。
  const m = loadN64(N64_ROM);
  console.log(`n64 NICCC: ${describeSpeed(await measureSpeed(m, 180), m.nominalFps())}`);
});
