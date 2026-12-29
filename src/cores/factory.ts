/**
 * Finds out which console a ROM is for and creates the right core. After that,
 * the frontend only needs the Machine interface and doesn't have to know what
 * it loaded.
 *
 * ROM がどのゲーム機のものかを調べ、対応するコアを作る。その後、フロントエンド
 * は Machine インターフェースだけを使い、何を読み込んだかを知る必要はない。
 */

import { looksLikeDisc } from "./gamecube/disc";
import type { Machine, SystemId } from "./machine";
import type { HardwareChoice } from "./n64/library";
import { N64 } from "./n64/n64";
import { sniffN64 } from "./n64/rom";
import { parseInes } from "./nes/cart/ines";
import { Nes } from "./nes/nes";
import { Snes } from "./snes/snes";

/** Which console a ROM is for, or null if it doesn't look like one. The first
 *  few dozen bytes are enough.
 *  ROM がどのゲーム機のものかを返す。どれにも見えなければ null。先頭の数十
 *  バイトがあれば足りる。 */
export function romSystem(bytes: Uint8Array, fileName: string): SystemId | null {
  // iNES magic: "NES<EOF>".
  // iNES のマジックナンバー: "NES<EOF>"。
  if (
    bytes.length >= 16 &&
    bytes[0] === 0x4e &&
    bytes[1] === 0x45 &&
    bytes[2] === 0x53 &&
    bytes[3] === 0x1a
  ) {
    return "nes";
  }

  if (looksLikeDisc(bytes)) return "gamecube";

  // N64 dumps start with a real magic number (the PI config word), in any of
  // three byte orders. We look at the bytes first, and at the file extension
  // only if they don't settle it.
  // N64 の ROM は、マジックナンバーになる値（PI の設定ワード）で始まる。バイト
  // 順は 3 通りある。まずバイトを調べ、それで決まらないときだけ拡張子を見る。
  if (sniffN64(bytes) !== null || /\.(z64|n64|v64)$/i.test(fileName)) {
    return "n64";
  }

  if (/\.(sfc|smc)$/i.test(fileName)) {
    return "snes";
  }
  return null;
}

/** `hardware` is for the N64, if the game should get something else than what
 *  it was sold with.
 *  `hardware` は N64 用。販売時とは違う構成で動かしたいときに渡す。 */
export function createMachine(bytes: Uint8Array, fileName: string, hardware?: HardwareChoice): Machine {
  switch (romSystem(bytes, fileName)) {
    case "nes":
      return new Nes(parseInes(bytes));
    case "snes":
      return new Snes(bytes);
    case "n64":
      return new N64(bytes, false, hardware);
    case "gamecube": // 1.4 GB: never in one piece (src/web/discs.ts)
                     // 1.4 GB あるので、一度に全部は読まない（src/web/discs.ts）
      throw new Error("a disc can't be opened like a ROM");
    default:
      throw new Error("unrecognized ROM format (expected .nes, .sfc/.smc, .z64/.n64/.v64, or a GameCube disc as .iso/.gcm/.ciso)");
  }
}
