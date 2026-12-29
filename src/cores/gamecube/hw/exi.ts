/**
 * EXI, the external interface: three serial channels, each for up to three
 * devices. Channel 0 has memory card slot A and a chip with the clock, the
 * settings ("SRAM") and the boot ROM; channel 1 has slot B. No cards here.
 *
 * A program selects a device, sends a command word, and then reads or writes
 * up to 4 bytes at a time, or any number by DMA.
 */

import { CLOCK, type Device, Event, Irq, type Machine } from "./machine";

const STATUS = 0;
const ADDRESS = 1;
const LENGTH = 2;
const CONTROL = 3;
const DATA = 4;

/** Status has "allowed" and "has happened" for three interrupts. */
const DONE = 0x8;
const HAPPENED = 0x80a;

/** Seconds from 2000 to the time this machine thinks it is: always the same,
 *  as games use the clock for their random numbers. */
const TIME = 0x2a000000;

export class ExternalInterface implements Device {
  readonly width = 4;
  private readonly regs = new Uint32Array(15);
  /** What the selected device was asked for, and how far that has come. */
  private command = -1;
  private position = 0;
  readonly sram = new Uint8Array(64);
  /** What the program printed. Developers' machines had a serial port. */
  onText: (text: string) => void = () => {};

  constructor(private readonly m: Machine) {
    m.events.handle(Event.Exi, () => this.finish());
    this.sram[0x13] = 0x2c; // stereo, and the first start is over
    let sum = 0;
    let inverse = 0;
    for (let i = 0x0c; i < 0x14; i += 2) {
      const v = (this.sram[i] << 8) | this.sram[i + 1];
      sum += v;
      inverse += v ^ 0xffff;
    }
    new DataView(this.sram.buffer).setUint16(0, sum);
    new DataView(this.sram.buffer).setUint16(2, inverse);
  }

  read(reg: number): number {
    return this.regs[reg >> 2] ?? 0;
  }

  write(reg: number, v: number): void {
    const { regs } = this;
    const i = reg >> 2;
    if (i >= 15) return;
    const channel = Math.floor(i / 5);
    if (i % 5 === STATUS) {
      const before = regs[i];
      regs[i] = (v & 0x27f5) | (before & HAPPENED & ~v);
      if ((before ^ v) & 0x380) this.command = -1; // another device, or none
      this.update();
    } else {
      regs[i] = v;
      if (i % 5 === CONTROL && v & 1) this.start(channel);
    }
  }

  private start(channel: number): void {
    const at = 5 * channel;
    const { regs } = this;
    const control = regs[at + CONTROL];
    const writing = (control >> 2) & 3;
    const dma = (control & 2) !== 0;
    const count = dma ? regs[at + LENGTH] : ((control >> 4) & 3) + 1;
    const chip = channel === 0 && ((regs[at + STATUS] >> 7) & 7) === 2;
    if (dma) {
      const { mem } = this.m;
      if (writing) for (const b of mem.load(regs[at + ADDRESS], count)) this.put(chip, b);
      else mem.store(regs[at + ADDRESS], Uint8Array.from({ length: count }, () => this.get(chip)));
    } else if (writing) {
      for (let i = 0; i < count; i++) this.put(chip, (regs[at + DATA] >>> (24 - 8 * i)) & 255);
    } else {
      let v = 0;
      for (let i = 0; i < count; i++) v |= this.get(chip) << (24 - 8 * i);
      regs[at + DATA] = v;
    }
    if (dma) this.m.events.at(Event.Exi, this.m.now + CLOCK * 1e-6 * (1 + count / 4));
    else this.end(channel);
  }

  /** The device gets a byte. The first four are the command. */
  private bytes = 0;
  private put(chip: boolean, b: number): void {
    if (this.command < 0) {
      this.command = 0;
      this.bytes = 0;
      this.position = 0;
    }
    if (this.bytes < 4) {
      this.command = ((this.command << 8) | b) >>> 0;
      this.bytes++;
      return;
    }
    if (!chip) return;
    const what = this.command & 0x7fffffff;
    if (what === 0x20010000) this.onText(String.fromCharCode(b));
    else if (what >= 0x20000100 && what < 0x20001100) this.sram[(((what - 0x20000100) >> 6) + this.position++) & 63] = b;
  }

  /** ... and gives one. */
  private get(chip: boolean): number {
    if (!chip) return 0xff;
    const what = this.command & 0x7fffffff;
    const i = this.position++;
    if (what === 0x20000000) return (TIME >>> (24 - 8 * (i & 3))) & 255;
    if (what >= 0x20000100 && what < 0x20001100) return this.sram[(((what - 0x20000100) >> 6) + i) & 63];
    return 0; // the serial port is always ready; there is no boot ROM
  }

  private finish(): void {
    for (let c = 0; c < 3; c++) if (this.regs[5 * c + CONTROL] & 1) this.end(c);
  }
  private end(channel: number): void {
    this.regs[5 * channel + CONTROL] &= ~1;
    this.regs[5 * channel + STATUS] |= DONE;
    this.update();
  }

  private update(): void {
    let on = false;
    for (let c = 0; c < 3; c++) {
      const s = this.regs[5 * c + STATUS];
      on ||= (s & (s << 1) & HAPPENED) !== 0;
    }
    this.m.irq(Irq.Exi, on);
  }
}
