/**
 * ROM sniffing → the right core. The frontend never needs to know what
 * it loaded beyond the Machine interface.
 */

import { looksLikeGameBoy } from "./gameboy/cart/header";
import { GameBoy } from "./gameboy/gameboy";
import { parseGameBoyHardware } from "./gameboy/model";
import type { HardwareChoice, Machine, SystemId } from "./machine";
import { parseHardware as parseN64Hardware } from "./n64/library";
import { N64 } from "./n64/n64";
import { sniffN64 } from "./n64/rom";
import { parseInes } from "./nes/cart/ines";
import { Nes } from "./nes/nes";
import { Snes } from "./snes/snes";

/** How ROM files are named, for each console. */
const EXTENSIONS: Readonly<Record<SystemId, readonly string[]>> = {
  nes: ["nes"],
  snes: ["sfc", "smc"],
  n64: ["z64", "n64", "v64"],
  gameboy: ["gb", "gbc"],
};

/** All of them, as a file picker wants them: ".nes,.sfc,..." */
export const ROM_FILES = Object.values(EXTENSIONS)
  .flat()
  .map((extension) => `.${extension}`)
  .join(",");

function hasExtension(fileName: string, system: SystemId): boolean {
  return EXTENSIONS[system].some((extension) => fileName.toLowerCase().endsWith(`.${extension}`));
}

/** The file's name without the extension, if it has one of these. */
export function gameName(fileName: string): string {
  const known = Object.values(EXTENSIONS).flat().join("|");
  return fileName.replace(new RegExp(`\\.(${known})$`, "i"), "");
}

/** Which console a ROM is for, or null if it doesn't look like one. */
export function romSystem(bytes: Uint8Array, fileName: string): SystemId | null {
  // iNES magic: "NES<EOF>".
  if (
    bytes.length >= 16 &&
    bytes[0] === 0x4e &&
    bytes[1] === 0x45 &&
    bytes[2] === 0x53 &&
    bytes[3] === 0x1a
  ) {
    return "nes";
  }

  // N64 dumps carry a real magic (the PI config word) in any of three
  // byte orders — sniff bytes first, extension only as a tiebreaker.
  if (sniffN64(bytes) !== null || hasExtension(fileName, "n64")) return "n64";

  if (hasExtension(fileName, "snes")) return "snes";

  // A Game Boy header has only a checksum of one byte, which other files can
  // have by chance. So the name comes first, and this last.
  if (hasExtension(fileName, "gameboy") || looksLikeGameBoy(bytes)) return "gameboy";
  return null;
}

/** `hardware`: if the game should get something else than what it was sold
 *  with. */
export function createMachine(bytes: Uint8Array, fileName: string, hardware: HardwareChoice = {}): Machine {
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
    default:
      throw new Error(`unrecognized ROM format (expected ${ROM_FILES.replaceAll(",", ", ")})`);
  }
}

/** Reads back Machine.hardwareText. Each console has its own way to write it,
 *  so there is no need to say which one it is from. */
export function parseHardware(text: string): HardwareChoice | null {
  return parseN64Hardware(text) ?? parseGameBoyHardware(text);
}
