/**
 * EXI, the external interface: three serial channels, each for up to three
 * devices. Channel 0 has memory card slot A and a chip with the clock and the
 * settings (settings.ts); channel 1 has slot B. Of the other places, one had
 * the modem or network adapter, which don't exist here.
 *
 * A program selects a device, sends a command, and then reads or writes up to
 * 4 bytes at a time, or any number by DMA. The line has only one direction at
 * a time as far as programs are concerned, so a device knows by counting what
 * the next byte means.
 *
 * This file has the channels, which know nothing about what is said on them.
 * card.ts and settings.ts are the devices.
 */

import { MemoryCard } from "./card";
import { cardId } from "../card-files";
import { CLOCK, type Device, Event, Irq, type Machine } from "./machine";
import { SettingsChip } from "./settings";

/** Something at the end of a serial line. */
export interface SerialDevice {
  /** The program turns to it: a command follows. */
  select(): void;
  /** ... and away from it: the command is complete. */
  deselect(): void;
  put(b: number): void;
  get(): number;
}

/** Registers, 5 words for each channel. */
const STATUS = 0;
const ADDRESS = 1; // for DMA: where in RAM, and how many bytes
const LENGTH = 2;
const CONTROL = 3; // 1: start; 2: DMA; 4: write; bits 4 and 5: bytes - 1
const DATA = 4; //    without DMA: up to 4 bytes, the first one on top

/** Status has "allowed" and, one bit higher, "has happened" for three
 *  interrupts: the device wants something, a transfer is done, a card was
 *  taken out. */
const ASKED = 0x2;
const DONE = 0x8;
const HAPPENED = 0x80a;
/** Which device is selected: a bit each. */
const SELECT = 0x380;
/** There is a card in the slot. */
const PRESENT = 0x1000;

export class ExternalInterface implements Device {
  readonly width = 4;
  private readonly regs = new Uint32Array(15);
  readonly settings: SettingsChip;
  /** In slot A and B. */
  readonly cards: [MemoryCard | null, MemoryCard | null] = [null, null];
  /** When each channel's transfer and each card's work will be done. */
  private readonly transfers = [Infinity, Infinity, Infinity];
  private readonly works = [Infinity, Infinity];

  constructor(private readonly m: Machine) {
    this.settings = new SettingsChip(() => m.now / CLOCK);
    m.events.handle(Event.Exi, () => this.finish());
  }

  /** Put a card in, or take it out. Only while the console is off: there is
   *  no interrupt for it. `data` is used as it is, not copied. */
  insert(slot: 0 | 1, data: Uint8Array | null): void {
    this.cards[slot] = data && new MemoryCard(data, (cycles) => {
      this.works[slot] = this.m.now + cycles;
      this.schedule();
    });
    if (data) this.settings.setCardId(slot, cardId(data));
  }

  read(reg: number): number {
    const i = reg >> 2;
    const v = this.regs[i] ?? 0;
    return i % 5 === STATUS && this.cards[i / 5] ? v | PRESENT : v;
  }

  write(reg: number, v: number): void {
    const { regs } = this;
    const i = reg >> 2;
    if (i >= 15) return;
    const channel = Math.floor(i / 5);
    if (i % 5 === STATUS) {
      const before = regs[i];
      const last = this.selected(channel);
      // 27F5: all that can be written. "Has happened" is taken back by ones.
      regs[i] = (v & 0x27f5) | (before & HAPPENED & ~v);
      if ((before ^ v) & SELECT) {
        last?.deselect();
        this.selected(channel)?.select();
      }
      this.update();
    } else {
      regs[i] = v;
      if (i % 5 === CONTROL && v & 1) this.start(channel);
    }
  }

  /** Who is listening on this channel? */
  private selected(channel: number): SerialDevice | null {
    const which = (this.regs[5 * channel + STATUS] & SELECT) >> 7;
    if (which === 1 && channel < 2) return this.cards[channel];
    return which === 2 && channel === 0 ? this.settings : null;
  }

  /** Bytes go one way or the other. With DMA, that takes as long as on the real
   *  line. Without, it's up to 4 bytes, which are done right away. */
  private start(channel: number): void {
    const at = 5 * channel;
    const { regs } = this;
    const device = this.selected(channel);
    const control = regs[at + CONTROL];
    const writing = (control >> 2) & 3;
    const dma = (control & 2) !== 0;
    const count = dma ? regs[at + LENGTH] : ((control >> 4) & 3) + 1;
    // With nobody there, the line stays at 1.
    const get = (): number => (device ? device.get() : 0xff);
    if (dma) {
      const { mem } = this.m;
      if (writing) for (const b of mem.load(regs[at + ADDRESS], count)) device?.put(b);
      else mem.store(regs[at + ADDRESS], Uint8Array.from({ length: count }, get));
      // The line's speed is 27/32 MHz, doubled up to 5 times: 576 cycles for
      // a bit, halved as often.
      const speed = Math.min((regs[at + STATUS] >> 4) & 7, 5);
      this.transfers[channel] = this.m.now + ((8 * 576) >> speed) * count;
      this.schedule();
      return;
    }
    if (writing) {
      for (let i = 0; i < count; i++) device?.put((regs[at + DATA] >>> (24 - 8 * i)) & 255);
    } else {
      let v = 0;
      for (let i = 0; i < count; i++) v |= get() << (24 - 8 * i);
      regs[at + DATA] = v;
    }
    this.end(channel);
  }

  /** All channels and cards share one event: for whatever is done first. */
  private schedule(): void {
    this.m.events.at(Event.Exi, Math.min(...this.transfers, ...this.works));
  }

  /** Something is done, or several things at the same time. */
  private finish(): void {
    const { now } = this.m;
    this.transfers.forEach((time, channel) => {
      if (time > now) return;
      this.transfers[channel] = Infinity;
      this.end(channel);
    });
    this.works.forEach((time, slot) => {
      if (time > now) return;
      this.works[slot] = Infinity;
      if (this.cards[slot]?.done()) this.regs[5 * slot + STATUS] |= ASKED;
    });
    this.update();
    this.schedule();
  }

  /** A transfer is over. */
  private end(channel: number): void {
    this.regs[5 * channel + CONTROL] &= ~1;
    this.regs[5 * channel + STATUS] |= DONE;
    this.update();
  }

  /** All three channels share an interrupt. */
  private update(): void {
    let on = false;
    for (let c = 0; c < 3; c++) {
      const s = this.regs[5 * c + STATUS];
      on ||= (s & (s << 1) & HAPPENED) !== 0;
    }
    this.m.irq(Irq.Exi, on);
  }
}
