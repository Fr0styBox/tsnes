/**
 * Test ROMs that look at single clocks: what happens if a program changes
 * something while a line is being drawn, or while a voice plays? See
 * gameboy-roms.spec.ts.
 *
 * 1 クロック単位で調べるテスト ROM。ラインを描いている途中や、音が鳴っている
 * 途中でプログラムが何かを変えると、どうなるか。gameboy-roms.spec.ts も参照。
 */

import { age, gbMicrotest, mealybug, sameSuite } from "./gameboy_roms";
import { romSuite } from "./gameboy_suite";

const ONE_TILE = "one tile is wrong in a single line, not explained";

romSuite("Mealybug Tearoom", "mealybug-tearoom-tests", mealybug, {
  "ppu/m3_lcdc_tile_sel_change.gb, color": ONE_TILE,
  "ppu/m3_lcdc_tile_sel_win_change.gb, color": ONE_TILE,
});

romSuite("GBMicrotest", "gbmicrotest", gbMicrotest, {
  "halt_op_dupe_delay.gb, gameboy": "HALT's flaw, if the interrupt comes in the very cycle of the opcode",
  "stat_write_glitch_l154_d.gb, gameboy": "STAT written in the last cycle of a picture",
});

const SPEED_SWITCH = "how the clocks of CPU and PPU are aligned after a change of speed";

romSuite("AGE", "age-test-roms", age, {
  "lcd-align-ly/lcd-align-ly-cgbE.gb, color": SPEED_SWITCH,
  "speed-switch/caution/spsw-interrupts-cgbE.gb, color": SPEED_SWITCH,
  "speed-switch/spsw-ch2-lc-delay-cgbBCE.gb, color": SPEED_SWITCH,
  "speed-switch/spsw-tima-cgbE.gb, color": SPEED_SWITCH,
  "oam/oam-write-dmgC.gb, gameboy": "OAM in the cycle between modes 2 and 3, not explained",
});

romSuite("SameSuite", "same-suite", sameSuite, {
  "apu/channel_4/channel_4_freq_change.gb, color": "NR43 written while the noise plays: up to 16 clocks off",
});
