/**
 * Mapper 4 — MMC3 (Super Mario Bros. 2/3, Mega Man 3-6, Kirby's
 * Adventure — the workhorse of the late library).
 *
 * Two ideas. First, fine-grained banking: eight bank registers (R0-R7)
 * selected via $8000, loaded via $8001 — 2x2 KiB + 4x1 KiB of CHR and
 * 2x8 KiB of PRG, with mode bits that flip which halves are fixed.
 *
 * Second — the famous part — a SCANLINE COUNTER that never sees the
 * scanline. The cart can only watch the PPU's address bus, so the MMC3
 * counts rising edges of address line A12, which (with the usual
 * "sprites at $1000, BG at $0000" setup) rises in a tight burst of
 * sprite-pattern fetches exactly once per rendered line. A low-pass
 * filter ignores the rapid toggling inside a single line (our PPU
 * implements that filter; see watchA12). Each filtered rise clocks the
 * IRQ counter: reload-on-zero from a latch, decrement otherwise, and
 * assert the IRQ line when it lands on zero with IRQs enabled. Games
 * use it for status bars and raster splits with zero CPU polling.
 *
 * Revisions disagree about latch=0: the common "new" MMC3 (Sharp; what
 * blargg's mmc3_test expects by default) asserts on EVERY clock while
 * the counter stays 0; the older rev only on the 1→0 transition. We
 * implement new behavior — blargg's "6-MMC3_alt" intentionally fails
 * (the two are mutually exclusive by design).
 */

import { Mapper, MirrorMode } from "../mapper";
import type { Clock } from "../mapper";
import type { RomImage } from "../ines";

export class Mmc3 extends Mapper {
  private bankSelect = 0;
  private banks = new Int32Array(8); // R0-R7
  private ramProtect = 0;

  private irqLatch = 0;
  private irqCounter = 0;
  private irqReload = false;
  private irqEnabled = false;
  private irqLine = false;

  /** Old-revision (MMC3A-ish) 1→0-only IRQ semantics. */
  constructor(rom: RomImage, clock: Clock, private altIrq = false) {
    super(rom, clock);
  }

  reset(): void {
    this.bankSelect = 0;
    this.banks.fill(0);
    this.banks[6] = 0;
    this.banks[7] = 1;
    this.irqLatch = 0;
    this.irqCounter = 0;
    this.irqReload = false;
    this.irqEnabled = false;
    this.irqLine = false;
    this.apply();
  }

  // Eight registers in four pairs. The chip only looks at address bits 14, 13
  // and 0, so every even or odd address within an 8 KiB range reaches the
  // same one.
  protected writeRegister(addr: number, value: number): void {
    const odd = (addr & 1) !== 0;
    switch (addr & 0xe000) {
      case 0x8000:
        if (!odd) this.bankSelect = value;
        else this.banks[this.bankSelect & 7] = value;
        this.apply();
        break;
      case 0xa000:
        if (!odd) {
          // Hard-wired four-screen boards ignore this.
          if (this.mirror !== MirrorMode.FourScreen) {
            this.mirror = value & 1 ? MirrorMode.Horizontal : MirrorMode.Vertical;
          }
        } else {
          this.ramProtect = value;
          this.prgRamEnabled = (value & 0x80) !== 0;
        }
        break;
      case 0xc000:
        if (!odd) this.irqLatch = value;
        else this.irqReload = true; // counter reloads on its next clock
        break;
      case 0xe000:
        if (!odd) {
          this.irqEnabled = false;
          this.irqLine = false; // acknowledge
        } else {
          this.irqEnabled = true;
        }
        break;
    }
  }

  override cpuWrite(addr: number, value: number): void {
    if (addr >= 0x6000 && addr < 0x8000) {
      // Write-protect bit on top of the base class's enable.
      if (this.prgRamEnabled && (this.ramProtect & 0x40) === 0) {
        this.prgRam[addr & 0x1fff] = value;
      }
      return;
    }
    super.cpuWrite(addr, value);
  }

  // Turn the bank registers into the actual memory map. Negative numbers
  // count from the end of the ROM: the last bank always stays in place
  // because it holds the reset and interrupt vectors.
  private apply(): void {
    const chrInvert = (this.bankSelect & 0x80) !== 0 ? 4 : 0;
    // R0/R1 are 2 KiB banks (low bit ignored); R2-R5 are 1 KiB.
    this.mapChr1k(0 ^ chrInvert, this.banks[0] & ~1);
    this.mapChr1k(1 ^ chrInvert, (this.banks[0] & ~1) | 1);
    this.mapChr1k(2 ^ chrInvert, this.banks[1] & ~1);
    this.mapChr1k(3 ^ chrInvert, (this.banks[1] & ~1) | 1);
    this.mapChr1k(4 ^ chrInvert, this.banks[2]);
    this.mapChr1k(5 ^ chrInvert, this.banks[3]);
    this.mapChr1k(6 ^ chrInvert, this.banks[4]);
    this.mapChr1k(7 ^ chrInvert, this.banks[5]);

    if ((this.bankSelect & 0x40) === 0) {
      this.mapPrg8k(0, this.banks[6]);
      this.mapPrg8k(1, this.banks[7]);
      this.mapPrg8k(2, -2);
      this.mapPrg8k(3, -1);
    } else {
      this.mapPrg8k(0, -2);
      this.mapPrg8k(1, this.banks[7]);
      this.mapPrg8k(2, this.banks[6]);
      this.mapPrg8k(3, -1);
    }
  }

  override notifyA12Rise(): void {
    const wasZero = this.irqCounter === 0;
    if (wasZero || this.irqReload) {
      this.irqCounter = this.irqLatch;
      this.irqReload = false;
    } else {
      this.irqCounter--;
    }

    const fire = this.altIrq
      ? this.irqCounter === 0 && !wasZero // old rev: 1→0 transitions only
      : this.irqCounter === 0; // new rev: every clock at zero
    if (fire && this.irqEnabled) this.irqLine = true;
  }

  // The IRQ line stays active until the game writes to $E000.
  override irqAsserted(): boolean {
    return this.irqLine;
  }

  override saveState(w: Parameters<Mapper["saveState"]>[0]): void {
    super.saveState(w);
    w.u8(this.bankSelect);
    w.i32s(this.banks);
    w.u8(this.ramProtect);
    w.u8(this.irqLatch);
    w.u8(this.irqCounter);
    w.bool(this.irqReload);
    w.bool(this.irqEnabled);
    w.bool(this.irqLine);
  }

  override loadState(r: Parameters<Mapper["loadState"]>[0]): void {
    super.loadState(r);
    this.bankSelect = r.u8();
    r.i32s(this.banks);
    this.ramProtect = r.u8();
    this.irqLatch = r.u8();
    this.irqCounter = r.u8();
    this.irqReload = r.bool();
    this.irqEnabled = r.bool();
    this.irqLine = r.bool();
  }
}
