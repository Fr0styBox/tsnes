/**
 * The registers of the DSP, a second processor that mixes the sound; of
 * ARAM, 16 MB of slow memory for samples; and of the DMA that plays sound.
 *
 * == No DSP ==
 *
 * The DSP is NOT emulated. Processor and DSP talk through two mailboxes of
 * 32 bits, and games wait for the answers. What is here gives them:
 *
 *   1. On power on, the operating system starts a tiny program, which says
 *      0x80544348 ("TCH").
 *   2. The boot ROM says 0x8071FEED: ready. It is then told where the game's
 *      program is, in pairs of mails that begin with 0x80F3.
 *   3. That program says 0xDCD10000: running. For most games it's Nintendo's
 *      AX: every 5 ms it gets a mail 0xBABExxxx and then the address of a
 *      list of things to do. When it's finished, it says 0xDCD10002.
 *
 * So no sound, and voices never get to their end. Games by Nintendo itself,
 * like Wind Waker, bring another program ("Zelda") that talks differently.
 */

import { DMA_SLOW, type AudioInterface } from "./ai";
import { CLOCK, type Device, Event, Irq, type Machine } from "./machine";

const TO_DSP = 0x00;
const FROM_DSP = 0x04;
const CONTROL = 0x0a;
const ARAM_MODE = 0x16;
const ARAM_RAM = 0x20;
const ARAM_ADDRESS = 0x24;
const ARAM_COUNT = 0x28;
const DMA_ADDRESS = 0x30;
const DMA_CONTROL = 0x36;
const DMA_LEFT = 0x3a;

/** Control. Three interrupts, "allowed" one bit above "has happened". */
const RESET = 0x001;
const HALT = 0x004;
const AUDIO_IRQ = 0x008;
const ARAM_IRQ = 0x020;
const DSP_IRQ = 0x080;
const HAPPENED = AUDIO_IRQ | ARAM_IRQ | DSP_IRQ;
const ARAM_BUSY = 0x200;
const FROM_ROM = 0x800;

const ARAM_SIZE = 16 * 1024 * 1024;

export class Dsp implements Device {
  readonly width = 2;
  private readonly regs = new Uint16Array(0x20);
  private control = HALT | FROM_ROM;
  readonly aram = new Uint8Array(ARAM_SIZE);

  private readonly mails: number[] = [];
  private high = 0;
  /** The boot ROM's partner has said this, and its value comes next. */
  private booting = 0;
  private fresh = true; // hasn't run since the last reset
  private listNext = false;
  /** Sound lists that games have sent. */
  lists = 0;

  private playing = 0; //  blocks of 32 bytes in the current DMA
  private playingSince = 0;

  constructor(private readonly m: Machine, private readonly ai: AudioInterface) {
    m.events.handle(Event.Aram, () => {
      this.control = (this.control & ~ARAM_BUSY) | ARAM_IRQ;
      this.update();
    });
    m.events.handle(Event.AudioDma, () => this.nextBuffer());
    m.events.handle(Event.Dsp, () => this.say(0xdcd10002, true));
  }

  read(reg: number): number {
    switch (reg) {
      case TO_DSP: return this.high & 0x7fff; // it has always been read already
      case FROM_DSP: return this.mails.length ? this.mails[0] >>> 16 : 0;
      case FROM_DSP + 2: return this.mails.length ? this.mails.shift()! & 0xffff : 0;
      case CONTROL: return this.control;
      case ARAM_MODE: return this.regs[reg >> 1] | 1; // it has started up
      case DMA_LEFT: {
        if (!this.m.events.waiting(Event.AudioDma)) return 0;
        const played = Math.floor((this.m.now - this.playingSince) / this.cyclesPerBlock);
        return Math.max(this.playing - played - 1, 0);
      }
    }
    return this.regs[(reg & 0x3f) >> 1];
  }

  write(reg: number, v: number): void {
    const before = this.regs[(reg & 0x3f) >> 1];
    this.regs[(reg & 0x3f) >> 1] = v;
    switch (reg) {
      case TO_DSP: this.high = v; return;
      case TO_DSP + 2: this.hear(((this.high << 16) | v) >>> 0); return;
      case CONTROL: this.setControl(v); return;
      case ARAM_COUNT + 2: this.copyAram(); return;
      case DMA_CONTROL:
        if (v & 0x8000 && !(before & 0x8000)) this.nextBuffer();
        else if (!(v & 0x8000)) this.m.events.cancel(Event.AudioDma);
        return;
    }
  }

  private wide(reg: number): number {
    return ((this.regs[reg >> 1] << 16) | this.regs[(reg >> 1) + 1]) >>> 0;
  }

  private setControl(v: number): void {
    const before = this.control;
    this.control = (v & (0x150 | HALT | FROM_ROM)) | (before & (HAPPENED | ARAM_BUSY) & ~(v & HAPPENED));
    if (v & RESET) {
      this.mails.length = 0;
      this.fresh = true;
      this.booting = 0;
      this.listNext = false;
      this.m.events.cancel(Event.Dsp);
    }
    if (this.fresh && !(v & HALT)) { // it starts to run: the boot ROM, or what is in its memory
      this.fresh = false;
      this.say(v & FROM_ROM ? 0x8071feed : 0x80544348);
    }
    this.update();
  }

  private say(mail: number, interrupt = false): void {
    this.mails.push(mail);
    if (interrupt) {
      this.control |= DSP_IRQ;
      this.update();
    }
  }

  /** A mail from the processor. */
  private hear(mail: number): void {
    if (this.booting) {
      // Of the pairs, only the last matters here: where to start.
      if (this.booting === 0x80f3d001) {
        this.say(0xdcd10000, true);
      }
      this.booting = 0;
    } else if (this.listNext) {
      this.listNext = false;
      this.lists++;
      this.m.events.at(Event.Dsp, this.m.now + CLOCK * 0.001);
    } else if (mail >>> 16 === 0x80f3) this.booting = mail;
    else if (mail >>> 16 === 0xbabe) this.listNext = true;
  }

  /** Copy between RAM and ARAM. Bit 31 of the count: from ARAM. */
  private copyAram(): void {
    const { mem } = this.m;
    const count = this.wide(ARAM_COUNT);
    const length = count & 0x7fffffe0;
    const ram = this.wide(ARAM_RAM) & 0x1ffffe0;
    // There is a connector for more ARAM. Games look if there is any by
    // writing there and reading it back, so what is past the end must be
    // empty, and not the beginning again.
    const at = this.wide(ARAM_ADDRESS) & 0x3ffffff;
    const real = Math.max(Math.min(length, ARAM_SIZE - at), 0);
    if (count >>> 31) {
      const bytes = new Uint8Array(length);
      bytes.set(this.aram.subarray(at, at + real));
      mem.store(ram, bytes);
    } else if (real) this.aram.set(mem.load(ram, real), at);
    this.control |= ARAM_BUSY;
    this.m.events.at(Event.Aram, this.m.now + length * 6 + 100); // about 80 MB/s
  }

  private get cyclesPerBlock(): number {
    return (CLOCK / (this.ai.control & DMA_SLOW ? 32000 : 48000)) * 8; // 4 bytes per sample
  }

  /** The DMA takes the next address and length, and interrupts, so that the
   *  program can set the one after that. */
  private nextBuffer(): void {
    const { now, events } = this.m;
    const control = this.regs[DMA_CONTROL >> 1];
    if (!(control & 0x8000)) return;
    this.playing = control & 0x7fff;
    this.playingSince = now;
    this.control |= AUDIO_IRQ;
    this.update();
    events.at(Event.AudioDma, now + Math.max(this.playing, 1) * this.cyclesPerBlock);
  }
  /** Where the sound being played is. */
  get playingFrom(): number {
    return this.wide(DMA_ADDRESS);
  }

  private update(): void {
    this.m.irq(Irq.Dsp, (this.control & (this.control >> 1) & HAPPENED) !== 0);
  }
}
