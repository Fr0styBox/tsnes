/**
 * SI, the serial interface: four sockets for controllers.
 *
 * Programs can send any command and wait for the answer. But for reading the
 * buttons there is a faster way: the hardware asks all controllers by itself
 * a few times per picture, and the last answer is in two registers.
 */

import { CLOCK, type Device, Event, Irq, type Machine } from "./machine";

export interface Pad {
  /** Buttons, as below. */
  buttons: number;
  /** Sticks, from 0 to 255 with 128 in the middle: x and y, and the C stick's. */
  stick: [number, number];
  c: [number, number];
  /** How far the shoulder buttons are pressed. */
  shoulders: [number, number];
}
export const enum Button {
  Left = 1, Right = 2, Down = 4, Up = 8, Z = 0x10, R = 0x20, L = 0x40, A = 0x100, B = 0x200, X = 0x400, Y = 0x800, Start = 0x1000,
}
export const neutral = (): Pad => ({ buttons: 0, stick: [128, 128], c: [128, 128], shoulders: [0, 0] });

const POLL = 0x30;
const CONTROL = 0x34;
const STATUS = 0x38;
const BUFFER = 0x80;

/** Control: done, allowed to interrupt; new data, allowed to interrupt. */
const DONE = 0x80000000;
const DONE_IRQ = 0x40000000;
const ERROR = 0x20000000;
const DATA = 0x10000000;
const DATA_IRQ = 0x08000000;

export class SerialInterface implements Device {
  readonly width = 4;
  private readonly regs = new Uint32Array(64);
  /** `null`: nothing is plugged in. */
  readonly pads: (Pad | null)[] = [neutral(), null, null, null];

  constructor(private readonly m: Machine) {
    m.events.handle(Event.Serial, () => this.finish());
  }

  read(reg: number): number {
    const { regs } = this;
    const v = regs[(reg & 0xff) >> 2];
    if (reg < POLL && reg % 12 === 4) { // the first half of the answer: seen
      regs[STATUS >> 2] &= ~(0x20000000 >>> (8 * Math.floor(reg / 12)));
      this.update();
    }
    return v;
  }

  write(reg: number, v: number): void {
    const { regs } = this;
    const i = (reg & 0xff) >> 2;
    if (reg === CONTROL) {
      regs[i] = (v & ~(DONE | ERROR | DATA)) | (regs[i] & (DONE | ERROR | DATA) & ~(v & DONE));
      if (v & 1) this.m.events.at(Event.Serial, this.m.now + CLOCK * 0.0001);
      this.update();
    } else if (reg === STATUS) {
      regs[i] &= ~(v & 0x0f0f0f0f); // errors are cleared by writing ones
    } else regs[i] = v;
  }

  /** The hardware asks the controllers. */
  poll(): void {
    const { regs } = this;
    for (let i = 0; i < 4; i++) {
      if (!(regs[POLL >> 2] & (0x80 >> i))) continue;
      const pad = this.pads[i];
      const at = 3 * i + 1;
      if (pad) {
        const { stick, c, shoulders } = pad;
        regs[at] = ((pad.buttons | 0x80) << 16) | (stick[0] << 8) | stick[1]; // 0x80 is always on
        regs[at + 1] = (c[0] << 24) | (c[1] << 16) | (shoulders[0] << 8) | shoulders[1];
        regs[STATUS >> 2] |= 0x20000000 >>> (8 * i);
      } else {
        regs[at] = 0x80000000; // error: no answer
        regs[at + 1] = 0;
        regs[STATUS >> 2] |= 0x08000000 >>> (8 * i);
      }
    }
    this.update();
  }

  /** A command has been sent, and an answer has come. */
  private finish(): void {
    const { regs } = this;
    const channel = (regs[CONTROL >> 2] >>> 1) & 3;
    const pad = this.pads[channel];
    regs[CONTROL >> 2] = (regs[CONTROL >> 2] & ~(1 | ERROR)) | DONE;
    if (!pad) {
      regs[CONTROL >> 2] |= ERROR;
      regs[STATUS >> 2] |= 0x08000000 >>> (8 * channel);
    } else {
      const command = regs[BUFFER >> 2] >>> 24;
      if (command === 0x00 || command === 0xff) regs[BUFFER >> 2] = 0x09000000; // I'm a controller
      else { // 0x41, 0x42: what the sticks say when nobody touches them
        regs[BUFFER >> 2] = 0x00808080;
        regs[(BUFFER >> 2) + 1] = 0x80800000;
        regs[(BUFFER >> 2) + 2] = 0;
      }
    }
    this.update();
  }

  private update(): void {
    const { regs } = this;
    if (regs[STATUS >> 2] & 0x20202020) regs[CONTROL >> 2] |= DATA;
    else regs[CONTROL >> 2] &= ~DATA;
    const c = regs[CONTROL >> 2];
    this.m.irq(Irq.Serial, ((c & DONE) !== 0 && (c & DONE_IRQ) !== 0) || ((c & DATA) !== 0 && (c & DATA_IRQ) !== 0));
  }
}
