/**
 * The registers: where the program talks to the hardware.
 *
 * The GBA has no special instructions for its chips. Their registers have
 * addresses, like memory, from 04000000 on, and a program that stores a number
 * there is switching something on, starting a copy, or changing a color effect.
 *
 *   000-057  picture        ppu/ppu.ts
 *   060-0A7  sound          apu/apu.ts
 *   0B0-0DF  DMA            dma.ts
 *   100-10F  timers         timers.ts
 *   120-12B  link cable     serial.ts
 *   130-133  buttons        keypad.ts
 *   134-15B  link cable     serial.ts
 *   200-209  interrupts     irq.ts
 *   204      WAITCNT, speed of the cartridge        bus.ts
 *   300      POSTFLG and HALTCNT, below
 *   800      speed of the 256 KB of memory          bus.ts
 *
 * All of them are 16 bits wide. A program may also access single bytes, or two
 * registers at once. So a write comes with a mask of the bits it is about, and
 * the bus splits the large ones.
 *
 * レジスタ。プログラムがハードウェアとやり取りする場所。
 *
 * GBA には、各チップを操作するための特別な命令がない。チップのレジスタには、
 * メモリと同じように 04000000 からのアドレスが付いている。プログラムがそこに
 * 数を書くと、何かがオンになったり、コピーが始まったり、色の効果が
 * 変わったりする。
 *
 *   000-057  画面           ppu/ppu.ts
 *   060-0A7  音声           apu/apu.ts
 *   0B0-0DF  DMA            dma.ts
 *   100-10F  タイマー       timers.ts
 *   120-12B  通信ケーブル   serial.ts
 *   130-133  ボタン         keypad.ts
 *   134-15B  通信ケーブル   serial.ts
 *   200-209  割り込み       irq.ts
 *   204      WAITCNT。カートリッジの速さ            bus.ts
 *   300      POSTFLG と HALTCNT。この下
 *   800      256 KB のメモリの速さ                  bus.ts
 *
 * どれも 16 ビット幅。プログラムは 1 バイトだけに触れることも、2 つの
 * レジスタにまとめて触れることもできる。そのため、書き込みには対象のビットを
 * 示すマスクが付いている。大きいアクセスはバスが分割する。
 */

import type { StateReader, StateWriter } from "../shared/serialize";
import type { Apu } from "./apu/apu";
import type { Bus } from "./bus";
import type { Dma } from "./dma";
import type { Interrupts } from "./irq";
import type { Keypad } from "./keypad";
import type { Ppu } from "./ppu/ppu";
import type { Serial } from "./serial";
import type { Timers } from "./timers";

/** What `read` returns for registers that can only be written, or don't
 *  exist.
 *  書き込み専用のレジスタや、存在しないレジスタに対して `read` が返す値。 */
export const UNREADABLE = -1;

export class Io {
  private bus!: Bus;
  /** POSTFLG: 1 once the BIOS has started the console. If the program jumps to
   *  the start of the BIOS again, it can tell the difference.
   *  POSTFLG。BIOS が本体を起動し終えると 1 になる。プログラムがもう一度
   *  BIOS の先頭へジャンプしたとき、BIOS はこれで区別できる。 */
  started = 0;

  constructor(
    private readonly ppu: Ppu,
    private readonly apu: Apu,
    private readonly dma: Dma,
    private readonly timers: Timers,
    private readonly keypad: Keypad,
    private readonly irq: Interrupts,
    private readonly serial: Serial,
  ) {}

  connect(bus: Bus): void {
    this.bus = bus;
  }

  read(address: number): number {
    if (address < 0x60) return this.ppu.read(address);
    if (address < 0xb0) return this.apu.read(address);
    if (address < 0xe0) return this.dma.read(address);
    if (address >= 0x100 && address < 0x110) return this.timers.read(address);
    switch (address) {
      case 0x130:
      case 0x132: return this.keypad.read(address);
      case 0x200:
      case 0x202:
      case 0x208: return this.irq.read(address);
      case 0x204: return this.bus.waitControl;
      case 0x300: return this.started;
      default: return address >= 0x120 && address < 0x15c ? this.serial.read(address) : UNREADABLE;
    }
  }

  write(address: number, value: number, mask: number): void {
    if (address < 0x60) this.ppu.write(address, value, mask);
    else if (address < 0xb0) this.apu.write(address, value, mask);
    else if (address < 0xe0) this.dma.write(address, value, mask);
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
          // この 2 つは BIOS からの書き込みしか受け付けない。眠りたい
          // プログラムは BIOS を呼ぶ必要がある。（テスト ROM: hw-test の
          // haltcnt）
          if (!this.bus.inBios) break;
          if (mask & 0xff) this.started |= value & 1; // can't be undone / 元には戻せない
          // The upper byte is HALTCNT. Any write puts the CPU to sleep.
          // 上位バイトは HALTCNT。何を書いても CPU は眠る。
          if (mask & 0xff00) this.irq.halt();
          break;
        default: if (address >= 0x120 && address < 0x15c) this.serial.write(address, value, mask);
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
