/**
 * The Game Boy's test ROMs (`npm run download-gameboy-tests`): is it a Game Boy
 * in everything a game can notice? How each suite works is in gameboy_roms.ts.
 * Two more files have the rest, so that they can run at the same time:
 * gameboy-blargg.spec.ts and gameboy-timing.spec.ts.
 *
 * Next to each suite are the ROMs that don't pass, with the reason.
 *
 * ゲームボーイのテスト ROM（`npm run download-gameboy-tests`）。ゲームから
 * 見える範囲のすべてで、本物のゲームボーイと同じかを調べる。各テスト集の動かし
 * 方は gameboy_roms.ts にある。残りは、同時に実行できるように、
 * gameboy-blargg.spec.ts と gameboy-timing.spec.ts に分けてある。
 *
 * それぞれのテスト集の横に、通らない ROM とその理由を並べる。
 */

import { mooneye, others } from "./gameboy_roms";
import { romSuite } from "./gameboy_suite";

romSuite("Acid tests and others", "dmg-acid2", others);

romSuite("Mooneye", "mooneye-test-suite", () => mooneye("mooneye-test-suite"));

const LYC_WRITE = "LYC written in the cycle in which LY changes. Gambatte's tests want the opposite";

romSuite("Mooneye, Wilbert Pol's version", "mooneye-test-suite-wilbertpol", () => mooneye("mooneye-test-suite-wilbertpol"), {
  "acceptance/gpu/ly_lyc_write-C.gb, color": LYC_WRITE,
  "acceptance/gpu/ly_lyc_0_write-C.gb, color": LYC_WRITE,
  "acceptance/gpu/ly_lyc_153_write-C.gb, color": LYC_WRITE,
});
