/**
 * ROM sniffing → the right core. The frontend never needs to know what
 * it loaded beyond the Machine interface.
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
 *  few dozen bytes are enough. */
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

  if (looksLikeDisc(bytes)) return "gamecube";

  // N64 dumps carry a real magic (the PI config word) in any of three
  // byte orders — sniff bytes first, extension only as a tiebreaker.
  if (sniffN64(bytes) !== null || /\.(z64|n64|v64)$/i.test(fileName)) {
    return "n64";
  }

  if (/\.(sfc|smc)$/i.test(fileName)) {
    return "snes";
  }
  return null;
}

/** `hardware` is for the N64, if the game should get something else than what
 *  it was sold with. */
export function createMachine(bytes: Uint8Array, fileName: string, hardware?: HardwareChoice): Machine {
  switch (romSystem(bytes, fileName)) {
    case "nes":
      return new Nes(parseInes(bytes));
    case "snes":
      return new Snes(bytes);
    case "n64":
      return new N64(bytes, false, hardware);
    case "gamecube": // 1.4 GB: never in one piece (src/web/discs.ts)
      throw new Error("a disc can't be opened like a ROM");
    default:
      throw new Error("unrecognized ROM format (expected .nes, .sfc/.smc, .z64/.n64/.v64, or a GameCube disc as .iso/.gcm/.ciso)");
  }
}
