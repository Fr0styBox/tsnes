/**
 * ROM sniffing → the right core. The frontend never needs to know what
 * it loaded beyond the Machine interface.
 */

import type { Machine } from "./machine";
import { parseInes } from "./nes/cart/ines";
import { Nes } from "./nes/nes";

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

  if (/\.(sfc|smc)$/i.test(fileName)) {
    // The SNES core arrives over milestones S1-S6; the loader routes
    // here already so nothing else changes when it does.
    throw new Error("SNES core not wired up yet (in progress)");
  }

  throw new Error("unrecognized ROM format (expected .nes or .sfc/.smc)");
}
