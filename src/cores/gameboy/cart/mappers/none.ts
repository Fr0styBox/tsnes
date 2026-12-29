/**
 * No mapper at all: 32 KB of ROM, wired straight to the console. Tetris fits,
 * and so do many of the first games.
 *
 * Two header types say that there is RAM as well. No published game used them,
 * but home-made ones do, and expect it to be there all the time.
 *
 * マッパーなし。32 KB の ROM が本体に直接つながっている。「テトリス」も、初期の
 * ゲームの多くも、この大きさに収まっている。
 *
 * ヘッダの種類のうち 2 つは、これに RAM が加わったもの。市販のゲームでは使われ
 * ていないが、自作のゲームでは使われていて、RAM がいつでも使えることを前提にし
 * ている。
 */

import type { GameBoyRom } from "../header";
import { Mapper } from "../mapper";

export class NoMapper extends Mapper {
  constructor(rom: GameBoyRom) {
    super(rom);
    this.ramOn = true;
  }
}
