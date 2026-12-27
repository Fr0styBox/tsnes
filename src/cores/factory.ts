/**
 * ROM sniffing → the right core. The frontend never needs to know what
 * it loaded beyond the Machine interface.
 */

import type { Machine } from "./machine";
import { N64 } from "./n64/n64";
import { sniffN64 } from "./n64/rom";
import { parseInes } from "./nes/cart/ines";
import { Nes } from "./nes/nes";
import { Snes } from "./snes/snes";

export function createMachine(bytes: Uint8Array, fileName: string): Machine {
  // iNES magic: "NES<EOF>".
  if (
    bytes.length >= 16 &&
    bytes[0] === 0x4e &&
    bytes[1] === 0x45 &&
    bytes[2] === 0x53 &&
    bytes[3] === 0x1a
  ) {
    return new Nes(parseInes(bytes));
  }

  // N64 dumps carry a real magic (the PI config word) in any of three
  // byte orders — sniff bytes first, extension only as a tiebreaker.
  if (sniffN64(bytes) !== null || /\.(z64|n64|v64)$/i.test(fileName)) {
    return new N64(bytes);
  }

  if (/\.(sfc|smc)$/i.test(fileName)) {
    return new Snes(bytes);
  }

  throw new Error(
    "unrecognized ROM format (expected .nes, .sfc/.smc, or .z64/.n64/.v64)",
  );
}
