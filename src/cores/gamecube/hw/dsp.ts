/**
 * The registers of the DSP, a second processor that mixes the sound; of
 * ARAM, 16 MB of slow memory for samples; and of the DMA that plays sound.
 *
 * == The program is known ==
 *
 * The DSP's instructions are NOT emulated. Instead, what its programs do is
 * written anew: ../sound/ax.ts says why. Processor and DSP talk through two
 * mailboxes of 32 bits, and games wait for the answers. This is how a game
 * gets its sound going:
 *
 *   1. On power on, the operating system starts a tiny program, which says
 *      0x80544348 ("TCH").
 *   2. The boot ROM says 0x8071FEED: ready. It is then told where the game's
 *      program is, in pairs of mails that begin with 0x80F3.
 *   3. That program says 0xDCD10000: running. For most games it's Nintendo's
 *      AX: every 5 ms it gets a mail 0xBABExxxx and then the address of a
 *      list of things to do. When it's finished, it says 0xDCD10002.
 *
 * Programs are recognized by a checksum. One that isn't known gets the same
 * answers as if it were AX, but makes no sound. Games by Nintendo itself,
 * like Wind Waker, bring another program ("Zelda") that talks differently.
 *
 * == To the speakers ==
 *
 * What AX has mixed is in RAM. The game tells a DMA channel in here where it
 * is and how long, and that plays it; when it starts with one piece, it asks
 * for the next.
 *
 * == ARAM ==
 *
 * The sounds of a level don't fit into main memory next to everything else, so
 * games put them into ARAM. The processor can't read that. It can only have
 * pieces copied from and to main memory, by another DMA channel in here. The
 * DSP reads its samples from there directly (../sound/samples.ts).
 */

import { DMA_SLOW, type AudioInterface } from "./ai";
import { Ax } from "../sound/ax";
import { CLOCK, type Device, Event, Irq, type Machine } from "./machine";

// Registers have 16 bits. What needs more has two, the upper half first.
const TO_DSP = 0x00; //       the mailboxes
const FROM_DSP = 0x04;
const CONTROL = 0x0a;
const ARAM_MODE = 0x16;
const ARAM_RAM = 0x20; //     ARAM's DMA: address in main memory, address in
const ARAM_ADDRESS = 0x24; // ARAM, and how many bytes. Writing that starts it.
const ARAM_COUNT = 0x28;
const DMA_ADDRESS = 0x30; //  the speakers' DMA: where the sound is,
const DMA_CONTROL = 0x36; //  8000: play, and the number of blocks of 32 bytes,
const DMA_LEFT = 0x3a; //     and how many of them are still to come

/** Control. Three interrupts, "allowed" one bit above "has happened". */
const RESET = 0x001;
const HALT = 0x004; //      the DSP stands still
const AUDIO_IRQ = 0x008; // the speakers' DMA has begun a piece
const ARAM_IRQ = 0x020; //  ARAM's DMA is done
const DSP_IRQ = 0x080; //   the DSP's program wants something
const HAPPENED = AUDIO_IRQ | ARAM_IRQ | DSP_IRQ;
const ARAM_BUSY = 0x200;
const FROM_ROM = 0x800; //  after a reset, start with the boot ROM

const ARAM_SIZE = 16 * 1024 * 1024;

/** Versions of AX that work as sound/ax.ts says, by checksum. */
const KNOWN_AX = new Set([0x6a696ce7]); // Super Smash Bros. Melee

/** CRC-32, the checksum that ZIP files use, too. */
export function checksum(bytes: Uint8Array): number {
  let crc = -1;
  for (const b of bytes) {
    crc ^= b;
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return ~crc >>> 0;
}

/** Gets the sound: left and right in turn, `count` of each. The array is
 *  used again for the next piece. */
export type Listener = (samples: Int16Array, count: number, rate: number) => void;

export class Dsp implements Device {
  readonly width = 2;
  private readonly regs = new Uint16Array(0x20);
  private control = HALT | FROM_ROM;
  readonly aram = new Uint8Array(ARAM_SIZE);

  /** Mails to the processor that it hasn't read yet, oldest first. */
  private readonly mails: number[] = [];
  /** The upper half of the mail that the processor is writing. */
  private high = 0;
  // How far the conversation with the DSP's programs has come:
  /** The boot ROM gets pairs of mails. This is the first of one, which says
   *  what the second is. 0: none. */
  private booting = 0;
  private fresh = true; // hasn't run since the last reset
  /** The next mail is the address of a list for AX. */
  private listNext = false;
  /** Sound lists that games have sent. */
  lists = 0;

  /** Where the program for the DSP is in RAM, and its length. */
  private program = 0;
  private programLength = 0;
  readonly ax: Ax;
  private axRuns = false;
  /** Told about sound programs, or parts of them, that aren't built. */
  onUnknown: (what: string) => void = () => {};

  /** Told what the speakers get, a piece of a few milliseconds at a time. */
  onSound: Listener | null = null;
  private heard = new Int16Array(0);

  private playing = 0; //  blocks of 32 bytes in the current DMA
  private playingSince = 0; // the time when it began

  constructor(private readonly m: Machine, private readonly ai: AudioInterface) {
    this.ax = new Ax(m.mem, this.aram);
    this.ax.onUnknown = (what) => this.onUnknown(what);
    m.events.handle(Event.Aram, () => {
      this.control = (this.control & ~ARAM_BUSY) | ARAM_IRQ;
      this.update();
    });
    m.events.handle(Event.AudioDma, () => this.nextBuffer());
    m.events.handle(Event.Dsp, () => this.say(0xdcd10002, true));
  }

  read(reg: number): number {
    switch (reg) {
      // Bit 31 of a mailbox: there is a mail that hasn't been read. (All mails
      // from the DSP have it anyway.) Reading the lower half takes the mail.
      case TO_DSP: return this.high & 0x7fff; // it has always been read already
      case FROM_DSP: return this.mails.length ? this.mails[0] >>> 16 : 0;
      case FROM_DSP + 2: return this.mails.length ? this.mails.shift()! & 0xffff : 0;
      case CONTROL: return this.control;
      case ARAM_MODE: return this.regs[reg >> 1] | 1; // it has started up
      case DMA_LEFT: {
        if (!this.m.events.waiting(Event.AudioDma)) return 0;
        // The block that is being played doesn't count any more.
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
        // From off to on it begins at once. If it's on already, this is about
        // the next piece, and is looked at when the current one is over.
        if (v & 0x8000 && !(before & 0x8000)) this.nextBuffer();
        else if (!(v & 0x8000)) this.m.events.cancel(Event.AudioDma);
        return;
    }
  }

  /** Two registers as one number. */
  private wide(reg: number): number {
    return ((this.regs[reg >> 1] << 16) | this.regs[(reg >> 1) + 1]) >>> 0;
  }

  private setControl(v: number): void {
    const before = this.control;
    // 0x150: the three "allowed" bits. "Has happened" is taken back by ones.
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

  /** A mail to the processor, with an interrupt or without. */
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
      // The other pairs say where in the DSP's memory the program goes, which
      // doesn't matter here.
      if (this.booting === 0x80f3a001) this.program = mail;
      else if (this.booting === 0x80f3a002) this.programLength = mail & 0xffff;
      else if (this.booting === 0x80f3d001) { // where to start: go
        const sum = checksum(this.m.mem.load(this.program, this.programLength));
        this.axRuns = KNOWN_AX.has(sum);
        if (!this.axRuns) this.onUnknown(`sound program ${sum.toString(16).padStart(8, "0")}, ${this.programLength} bytes`);
        this.say(0xdcd10000, true);
      }
      this.booting = 0;
    } else if (this.listNext) {
      this.listNext = false;
      this.lists++;
      // All is done right now, though the game only hears of it later, when
      // the DSP would be finished. It doesn't look before that.
      this.m.events.at(Event.Dsp, this.m.now + (this.axRuns ? this.ax.run(mail) : CLOCK * 0.001));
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

  /** How long the speakers play 32 bytes. */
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
    if (this.onSound) this.listen(this.onSound);
    this.control |= AUDIO_IRQ;
    this.update();
    events.at(Event.AudioDma, now + Math.max(this.playing, 1) * this.cyclesPerBlock);
  }
  /** Where the sound being played is. */
  get playingFrom(): number {
    return this.wide(DMA_ADDRESS);
  }
  /** Read the whole piece from RAM, and pass it on. The real DMA reads it bit
   *  by bit while it plays. */
  private listen(tell: Listener): void {
    const count = this.playing * 8; // 32 bytes: 8 times two samples
    if (this.heard.length < 2 * count) this.heard = new Int16Array(2 * count);
    const { heard, m } = this;
    const from = this.playingFrom;
    for (let i = 0; i < count; i++) {
      const v = m.mem.readPhysical(from + 4 * i);
      heard[2 * i] = v; // the lower half: left
      heard[2 * i + 1] = v >>> 16;
    }
    tell(heard, count, this.ai.control & DMA_SLOW ? 32000 : 48000);
  }

  /** Interrupt if something has happened that is allowed to. */
  private update(): void {
    this.m.irq(Irq.Dsp, (this.control & (this.control >> 1) & HAPPENED) !== 0);
  }
}
