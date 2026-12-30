/** blargg's test ROMs for the Game Boy, on both consoles. They take the longest,
 *  so they are apart from the others (gameboy-roms.spec.ts).
 *  blargg のゲームボーイ用テスト ROM。両方の本体で動かす。最も時間がかかる
 *  ので、ほかのもの（gameboy-roms.spec.ts）と分けてある。 */

import { blargg } from "./gameboy_roms";
import { romSuite } from "./gameboy_suite";

romSuite("blargg", "blargg", blargg);
