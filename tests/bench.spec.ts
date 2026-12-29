/**
 * Headless performance probe (BENCH=1 npx vitest run tests/bench.spec.ts).
 * Runs a rendering-heavy workload and reports emulated-fps headroom.
 *
 * 画面なしで性能を測る（BENCH=1 npx vitest run tests/bench.spec.ts）。描画の
 * 重い処理を動かし、実機の速度に対してどれだけ余裕があるかを fps で示す。
 */

import { it } from "vitest";
import { describeSpeed, measureSpeed } from "../src/web/benchmark";
import { GameBoy } from "../src/cores/gameboy/gameboy";
import { haveSuite, loadGameBoy, makeRom } from "./gameboy_helpers";
import { haveRom, loadNes } from "./helpers";
import { haveN64Rom, loadN64 } from "./n64_helpers";

const ROM = "nes-test-roms/mmc3_test/4-scanline_timing.nes";
const N64_ROM = "N64NICCC/N64NICCC.N64";
/** Changes colours in the middle of every line.
 *  どのラインでも、途中で色を変える。 */
const GAME_BOY_ROM = "cgb-acid-hell/cgb-acid-hell.gbc";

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

it.skipIf(!process.env.BENCH || !haveSuite(GAME_BOY_ROM))("game boy throughput", async () => {
  // The most work for the CPU: double speed, and one memory access after the other.
  // CPU の負荷が最も大きい場合。倍速モードで、メモリへのアクセスが続く。
  const fast = new GameBoy(makeRom({
    color: 0xc0,
    program: [
      0x3e, 0x01, 0xe0, 0x4d, 0x10, 0x00, // LD A,1; LDH ($4D),A; STOP
      0x21, 0x00, 0xc0, //                   LD HL,$C000
      0x34, 0x2a, 0xe0, 0x43, //             loop: INC (HL); LD A,(HL+); LDH (SCX),A
      0xcb, 0xa4, 0x18, 0xf8, //             RES 4,H; JR loop
    ],
  }));
  for (const [name, gb] of [["acid-hell", loadGameBoy(GAME_BOY_ROM)], ["double speed", fast]] as const) {
    for (let i = 0; i < 120; i++) gb.runFrame();
    console.log(`game boy color, ${name}: ${describeSpeed(await measureSpeed(gb, 1200), gb.nominalFps())}`);
  }
});
