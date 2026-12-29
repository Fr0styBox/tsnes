/**
 * No mapper at all: 32 KB of ROM, wired straight to the console. Tetris fits,
 * and so do many of the first games.
 *
 * Two header types say that there is RAM as well. No published game used them,
 * but home-made ones do, and expect it to be there all the time.
 */

import type { GameBoyRom } from "../header";
import { Mapper } from "../mapper";

export class NoMapper extends Mapper {
  constructor(rom: GameBoyRom) {
    super(rom);
    this.ramOn = true;
  }
}
