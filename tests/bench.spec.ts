/**
 * Headless performance probe (BENCH=1 npx vitest run tests/bench.spec.ts).
 * Runs a rendering-heavy workload and reports emulated-fps headroom.
 */

import { it } from "vitest";
import { haveRom, loadNes } from "./helpers";
import { haveN64Rom, loadN64 } from "./n64_helpers";

const ROM = "nes-test-roms/mmc3_test/4-scanline_timing.nes";
const N64_ROM = "N64NICCC/N64NICCC.N64";

it.skipIf(!process.env.BENCH || !haveRom(ROM))("throughput", () => {
  const nes = loadNes(ROM);
  // Warm-up (JIT) then measured run.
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

it.skipIf(!process.env.BENCH || !haveN64Rom(N64_ROM))("n64 throughput", () => {
  // NICCC streams shaded RDP triangles every frame — a rendering-heavy
  // probe of the interpreter + rasterizer together.
  const m = loadN64(N64_ROM);
  for (let i = 0; i < 30; i++) m.runFrame();
  const frames = 180;
  const t0 = performance.now();
  for (let i = 0; i < frames; i++) m.runFrame();
  const dt = (performance.now() - t0) / 1000;
  const fps = frames / dt;
  console.log(
    `n64: ${frames} frames in ${dt.toFixed(2)}s = ${fps.toFixed(0)} fps (${(fps / 60).toFixed(2)}x realtime)`,
  );
});
