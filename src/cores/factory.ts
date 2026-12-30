/**
 * Finds out which console a ROM is for and creates the right core. After that,
 * the frontend only needs the Machine interface and doesn't have to know what
 * it loaded.
 *
 * ROM がどのゲーム機のものかを調べ、対応するコアを作る。その後、フロントエンド
 * は Machine インターフェースだけを使い、何を読み込んだかを知る必要はない。
 */

import { looksLikeGameBoy } from "./gameboy/cart/header";
import { GameBoy } from "./gameboy/gameboy";
import { parseGameBoyHardware } from "./gameboy/model";
import { looksLikeDisc } from "./gamecube/disc";
import { looksLikeGba } from "./gba/cart/cart";
import { Gba } from "./gba/gba";
import { parseGbaHardware } from "./gba/hardware";
import type { HardwareChoice, Machine, SystemId } from "./machine";
import { parseHardware as parseN64Hardware } from "./n64/library";
import { N64 } from "./n64/n64";
import { sniffN64 } from "./n64/rom";
import { parseInes } from "./nes/cart/ines";
import { Nes } from "./nes/nes";
import { Snes } from "./snes/snes";

/** How ROM files are named, for each console.
 *  ゲーム機ごとの、ROM ファイルの拡張子。 */
const EXTENSIONS: Readonly<Record<SystemId, readonly string[]>> = {
  nes: ["nes"],
  snes: ["sfc", "smc"],
  n64: ["z64", "n64", "v64"],
  gamecube: ["iso", "gcm", "ciso", "dol"],
  gameboy: ["gb", "gbc"],
  gba: ["gba", "agb"],
};

/** All of them, as a file picker wants them: ".nes,.sfc,..."
 *  すべての拡張子を、ファイル選択の画面に渡す形で並べたもの（".nes,.sfc,..."）。 */
export const ROM_FILES = Object.values(EXTENSIONS)
  .flat()
  .map((extension) => `.${extension}`)
  .join(",");

function hasExtension(fileName: string, system: SystemId): boolean {
  return EXTENSIONS[system].some((extension) => fileName.toLowerCase().endsWith(`.${extension}`));
}

/** The file's name without the extension, if it has one of these.
 *  ファイル名から、上の拡張子のどれかが付いていれば取り除いたもの。 */
export function gameName(fileName: string): string {
  const known = Object.values(EXTENSIONS).flat().join("|");
  return fileName.replace(new RegExp(`\\.(${known})$`, "i"), "");
}

/** Which console a ROM is for, or null if it doesn't look like one. The first
 *  few dozen bytes are enough, except for a Game Boy game with an unusual name.
 *  ROM がどのゲーム機のものかを返す。どれにも見えなければ null。先頭の数十
 *  バイトがあれば足りる。ただし、拡張子が違うゲームボーイのゲームを見分けるには
 *  全体が必要。 */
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
  if (sniffN64(bytes) !== null || hasExtension(fileName, "n64")) return "n64";

  if (hasExtension(fileName, "snes")) return "snes";
  // The names first: they are more certain than what follows.
  // 先に名前を調べる。このあとの方法より確実だからだ。
  if (hasExtension(fileName, "gba")) return "gba";
  if (hasExtension(fileName, "gameboy")) return "gameboy";

  if (looksLikeGba(bytes)) return "gba";
  // A Game Boy header has only a checksum of one byte, which other files can
  // have by chance. So this comes last.
  // ゲームボーイのヘッダにあるのは 1 バイトのチェックサムだけで、ほかのファイル
  // でも偶然一致することがある。そのため、これは最後にする。
  if (looksLikeGameBoy(bytes)) return "gameboy";
  return null;
}

/** What a console needs besides the game, and only the player can supply.
 *  ゲームのほかに必要で、プレイヤーにしか用意できないもの。 */
export interface SystemFiles {
  /** Nintendo's BIOS for the Game Boy Advance. We have our own, so it is
   *  optional.
   *  ゲームボーイアドバンス用の任天堂の BIOS。自作のものがあるので、なくても
   *  よい。 */
  gbaBios?: Uint8Array | null;
}

/** `hardware`: if the game should get something else than what it was sold
 *  with.
 *  `hardware`: 販売時とは違う構成で動かしたいときに渡す。 */
export function createMachine(
  bytes: Uint8Array, fileName: string, hardware: HardwareChoice = {}, files: SystemFiles = {},
): Machine {
  switch (romSystem(bytes, fileName)) {
    case "nes":
      return new Nes(parseInes(bytes));
    case "snes":
      return new Snes(bytes);
    case "n64":
      return new N64(bytes, false, hardware);
    case "gameboy": {
      const machine = new GameBoy(bytes, hardware.model);
      if (hardware.shades) machine.setShades(hardware.shades);
      return machine;
    }
    case "gba": {
      if (hardware.bios === "original" && !files.gbaBios) throw new Error("this needs Nintendo's BIOS (see Settings)");
      const bios = hardware.bios === "own" ? undefined : (files.gbaBios ?? undefined);
      return new Gba(bytes, { saveType: hardware.saveType, bios });
    }
    case "gamecube": // 1.4 GB: never in one piece (src/web/discs.ts)
                     // 1.4 GB あるので、一度に全部は読まない（src/web/discs.ts）
      throw new Error("a disc can't be opened like a ROM");
    default:
      throw new Error(`unrecognized ROM format (expected ${ROM_FILES.replaceAll(",", ", ")})`);
  }
}

/** Reads back Machine.hardwareText. Each console has its own way to write it,
 *  so there is no need to say which one it is from.
 *  Machine.hardwareText を読み戻す。書き方はゲーム機ごとに違うので、どのゲーム
 *  機のものかを指定する必要はない。 */
export function parseHardware(text: string): HardwareChoice | null {
  return parseN64Hardware(text) ?? parseGameBoyHardware(text) ?? parseGbaHardware(text);
}
