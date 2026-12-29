/**
 * The registers: where the program talks to the hardware.
 *
 * The GBA has no special instructions for its chips. Their registers have
 * addresses, like memory, from 04000000 on, and a program that stores a number
 * there is switching something on, starting a copy, or changing a color effect.
 *
 *   000-057  picture        ppu/ppu.ts
 *   060-0A7  sound
 *   0B0-0DF  DMA            dma.ts
 *   100-10F  timers         timers.ts
 *   120-15B  link cable, except
 *   130-133  buttons        keypad.ts
 *   200-209  interrupts     irq.ts
 *   204      WAITCNT, speed of the cartridge        bus.ts
 *   300      POSTFLG and HALTCNT, below
 *   800      speed of the 256 KB of memory          bus.ts
 *
 * All of them are 16 bits wide. A program may also access single bytes, or two
 * registers at once. So a write comes with a mask of the bits it is about, and
 * the bus splits the large ones.
 */

import type { StateReader, StateWriter } from "../shared/serialize";
import type { Bus } from "./bus";
import type { Dma } from "./dma";
import type { Interrupts } from "./irq";
import type { Keypad } from "./keypad";
import type { Ppu } from "./ppu/ppu";
import type { Timers } from "./timers";

/** What `read` returns for registers that can only be written, or don't
 *  exist. */
export const UNREADABLE = -1;

export class Io {
  private bus!: Bus;
  /** POSTFLG: 1 once the BIOS has started the console. If the program jumps to
   *  the start of the BIOS again, it can tell the difference. */
  started = 0;

  constructor(
    private readonly ppu: Ppu,
    private readonly dma: Dma,
    private readonly timers: Timers,
    private readonly keypad: Keypad,
    private readonly irq: Interrupts,
  ) {}

  connect(bus: Bus): void {
    this.bus = bus;
  }

  read(address: number): number {
    if (address < 0x60) return this.ppu.read(address);
    if (address >= 0xb0 && address < 0xe0) return this.dma.read(address);
    if (address >= 0x100 && address < 0x110) return this.timers.read(address);
    switch (address) {
      case 0x130:
      case 0x132: return this.keypad.read(address);
      case 0x200:
      case 0x202:
      case 0x208: return this.irq.read(address);
      case 0x204: return this.bus.waitControl;
      case 0x300: return this.started;
      default: return UNREADABLE;
    }
  }

  write(address: number, value: number, mask: number): void {
    if (address < 0x60) this.ppu.write(address, value, mask);
    else if (address >= 0xb0 && address < 0xe0) this.dma.write(address, value, mask);
    else if (address >= 0x100 && address < 0x110) this.timers.write(address, value, mask);
    else {
      switch (address) {
        case 0x132: this.keypad.write(address, value, mask); break;
        case 0x200:
        case 0x202:
        case 0x208: this.irq.write(address, value, mask); break;
        case 0x204: this.bus.setWaitControl((this.bus.waitControl & ~mask) | (value & mask)); break;
        case 0x300:
          // These two only listen to the BIOS. A program that wants to sleep
          // has to call it. (Test ROM: hw-test's haltcnt.)
          if (!this.bus.inBios) break;
          if (mask & 0xff) this.started |= value & 1; // can't be undone
          // The upper byte is HALTCNT. Any write puts the CPU to sleep.
          if (mask & 0xff00) this.irq.halt();
          break;
      }
    }
  }

  saveState(w: StateWriter): void {
    w.u8(this.started);
  }

  loadState(r: StateReader): void {
    this.started = r.u8();
  }
}
