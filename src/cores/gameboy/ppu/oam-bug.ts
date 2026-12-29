/**
 * The "OAM bug" of the first Game Boy: it damages the sprites when the CPU
 * only counts.
 *
 * == Why ==
 *
 * OAM is a small memory inside the PPU, 20 rows of 8 bytes. In mode 2 the PPU
 * goes through it, one row per M-cycle. Whenever the CPU puts an address
 * between $FE00 and $FEFF on its lines in that time, OAM believes that it is
 * meant, and a second access gets in the way of the PPU's. The row the PPU is
 * at gets mixed with the one before, which is still on the wires.
 *
 * What makes it nasty is that the CPU shows addresses that it doesn't mean. It
 * has one unit to add 1 to a 16-bit number or subtract it, which sits on the
 * address lines. INC DE with DE = $FE20 is enough to break sprites, although
 * it has nothing to do with memory. POP, PUSH, CALL, RET and LD A,(HL+) count
 * that way, too.
 *
 * Nintendo's manual tells programmers to keep away. The Color doesn't have the
 * bug.
 *
 * == What happens ==
 *
 * In terms of 16-bit words, four to a row. If a bit from one row meets one
 * from another, they fight, and the formulas below say who wins. People found
 * them by comparing OAM before and after. They are from the Pan Docs.
 *
 * Tests: blargg's oam_bug, AGE's oam-write.
 */

/** Words in a row. */
const ROW = 4;
const ROWS = 20;

export const enum OamAccess {
  /** Also the cycles in which the CPU only counts. */
  Write,
  Read,
  /** The CPU reads and counts in the same cycle. */
  ReadAndCount,
}

/** The CPU gets in the way while the PPU reads `row`. */
export function corruptOam(oam: Uint8Array, row: number, access: OamAccess): void {
  if (row < 1 || row >= ROWS) return; // the first row has none before it
  const at = row * ROW;
  const before = at - ROW;

  if (access === OamAccess.ReadAndCount && row >= 4 && row < ROWS - 1) {
    // Two accesses at once reach back as far as two rows.
    const a = word(oam, before - ROW);
    const b = word(oam, before);
    const c = word(oam, at);
    const d = word(oam, before + 2);
    setWord(oam, before, (b & (a | c | d)) | (a & c & d));
    copyRow(oam, before, at);
    copyRow(oam, before, before - ROW);
  }

  const a = word(oam, at);
  const b = word(oam, before);
  const c = word(oam, before + 2);
  copyRow(oam, before, at);
  setWord(oam, at, access === OamAccess.Write ? ((a ^ c) & (b ^ c)) ^ c : b | (a & c));
}

function word(oam: Uint8Array, at: number): number {
  return oam[at * 2] | (oam[at * 2 + 1] << 8);
}

function setWord(oam: Uint8Array, at: number, value: number): void {
  oam[at * 2] = value;
  oam[at * 2 + 1] = value >> 8;
}

function copyRow(oam: Uint8Array, from: number, to: number): void {
  oam.copyWithin(to * 2, from * 2, (from + ROW) * 2);
}
