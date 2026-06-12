/**
 * Mapper 7 — AxROM (Battletoads, Marble Madness, Wizards & Warriors —
 * the Rare catalog).
 *
 * Switches the whole 32 KiB PRG window at once (no fixed bank — the
 * game must duplicate its vector/trampoline code in every bank), and
 * instead of H/V mirroring it page-flips between the two CIRAM KBs:
 * single-screen mirroring, selected by bit 4. That page flip is how
 * Battletoads does its fast full-screen scrolling.
 */

import { Mapper, MirrorMode } from "../mapper";

export class Axrom extends Mapper {
  reset(): void {
    this.mapPrg32k(0);
    this.mapChr8k(0);
    this.mirror = MirrorMode.SingleA;
  }

  protected writeRegister(_addr: number, value: number): void {
    this.mapPrg32k(value & 0x07);
    this.mirror = value & 0x10 ? MirrorMode.SingleB : MirrorMode.SingleA;
  }
}
