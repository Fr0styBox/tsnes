/**
 * The Game Boy's test ROMs (`npm run download-gameboy-tests`): is it a Game Boy
 * in everything a game can notice? How each suite works is in gameboy_roms.ts.
 * Two more files have the rest, so that they can run at the same time:
 * gameboy-blargg.spec.ts and gameboy-timing.spec.ts.
 *
 * Next to each suite are the ROMs that don't pass, with the reason.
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
