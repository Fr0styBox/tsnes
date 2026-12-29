/**
 * VI, the video interface: sends the picture to the TV.
 *
 * It reads finished pictures from RAM (the "external frame buffer") and has
 * nothing to do with drawing them. What matters to games is its clock: NTSC
 * sends 59.94 fields per second of 262 1/2 lines each, first the odd lines
 * of the picture, then the even ones. Four comparators can interrupt the
 * processor when the beam gets to a certain place; games use one at the end
 * of a field, and that is what makes them run at the right speed.
 *
 * == Half lines ==
 *
 * The half line at the end of a field is what moves the next field's lines
 * between those of this one. So the hardware counts in half lines, and only
 * two fields together, a FRAME, are a whole number of lines:
 *
 *   0                     525                  1050   half lines (NTSC)
 *   |       field 1        |       field 2       |    and again
 *
 * Nothing happens from line to line here. The scheduler only calls when the
 * beam gets to a comparator's place or to the end of a field.
 */

import type { GameCubeMemory } from "../memory";
import { CLOCK, type Device, Event, Irq, type Machine } from "./machine";

/** The beam moves with 13.5 MHz: 36 processor cycles per position. */
const POSITION = 36;

const DISPLAY_CONTROL = 0x02; // DCR: which TV standard, and if it's interlaced
const HALF_LINE = 0x06; //       its length, in positions of the beam
const TOP_FIELD = 0x1c; //       TFBL, BFBL: addresses of the two fields' pictures
const BOTTOM_FIELD = 0x24;
const LINE = 0x2c; //            DPV, DPH: where the beam is now, counted from 1
const COLUMN = 0x2e;
/** DI0 to DI3, 4 bytes each: bit 31 "has happened", 28 "allowed", then the line
 *  and the column, also counted from 1. Unlike in other devices, "has
 *  happened" is taken back by writing a ZERO. */
const COMPARATORS = 0x30;

export class VideoInterface implements Device {
  readonly width = 2;
  private readonly regs = new Uint16Array(0x80);
  /** When the current frame (two fields) began. */
  private start = 0;
  /** The part of it that has been dealt with, in cycles. */
  private done = 0;
  /** Fields since power on. */
  fields = 0;
  /** A field has ended. */
  onField: () => void = () => {};

  constructor(private readonly m: Machine) {
    m.events.handle(Event.Video, () => this.step());
    this.schedule();
  }

  /** Cycles for half a line. Until the program has said something, NTSC's. */
  private get halfLine(): number {
    return ((this.regs[HALF_LINE >> 1] & 0x1ff) || 429) * POSITION;
  }
  /** Half lines per field: 525 for NTSC, 625 for PAL. */
  private get perField(): number {
    const control = this.regs[DISPLAY_CONTROL >> 1];
    const n = ((control >> 8) & 3) === 1 ? 625 : 525;
    return control & 4 ? n + 1 : n; // not interlaced: whole lines
  }

  /** 59.94, or 50 in most European games. */
  get fieldsPerSecond(): number {
    return CLOCK / (this.perField * this.halfLine);
  }

  /** When, since the start of the frame, comparator `i` strikes. -1: never. */
  private strike(i: number): number {
    const high = this.regs[(COMPARATORS + 4 * i) >> 1];
    if (!(high & 0x1000)) return -1;
    const line = (high & 0x7ff) - 1;
    const column = Math.max((this.regs[(COMPARATORS + 4 * i + 2) >> 1] & 0x7ff) - 1, 0);
    if (line < 0) return -1;
    // The very start of a frame is the end of the one before.
    return line * 2 * this.halfLine + column * POSITION || 2 * this.perField * this.halfLine;
  }

  /** The next moment of interest: a strike, or the end of a field. */
  private schedule(): void {
    const field = this.perField * this.halfLine;
    let next = this.done < field ? field : 2 * field;
    for (let i = 0; i < 4; i++) {
      const t = this.strike(i);
      if (t > this.done && t < next) next = t;
    }
    this.m.events.at(Event.Video, this.start + next);
  }

  /** The beam has come to such a moment: see which comparators it has passed
   *  since the last time, and if a field has ended. */
  private step(): void {
    const { regs } = this;
    const field = this.perField * this.halfLine;
    const now = this.m.now - this.start;
    for (let i = 0; i < 4; i++) {
      const t = this.strike(i);
      if (t > this.done && t <= now) regs[(COMPARATORS + 4 * i) >> 1] |= 0x8000;
    }
    const before = this.done;
    this.done = now;
    if ((before < field && now >= field) || now >= 2 * field) {
      this.fields++;
      if (now >= 2 * field) { // both have: the next frame begins
        this.start += 2 * field;
        this.done = Math.max(now - 2 * field, 0);
      }
      this.onField();
    }
    this.update();
    this.schedule();
  }

  /** Interrupt if a comparator has struck (0x8000) and is allowed to (0x1000). */
  private update(): void {
    let on = false;
    for (let i = 0; i < 4; i++) on ||= (this.regs[(COMPARATORS + 4 * i) >> 1] & 0x9000) === 0x9000;
    this.m.irq(Irq.Video, on);
  }

  read(reg: number): number {
    if (reg === LINE || reg === COLUMN) {
      const halves = (this.m.now - this.start) / this.halfLine;
      return reg === LINE ? 1 + (Math.floor(halves / 2) % this.perField) : 1 + Math.floor((halves % 2) * (this.halfLine / POSITION));
    }
    return this.regs[(reg & 0xff) >> 1];
  }

  write(reg: number, v: number): void {
    if (reg === LINE || reg === COLUMN) return;
    this.regs[(reg & 0xff) >> 1] = v;
    if (reg >= COMPARATORS && reg < COMPARATORS + 16) this.update();
    // The length of lines and fields, or a comparator's place, may be different
    // now. What is already behind the beam doesn't strike any more.
    if (reg < 0x0c || (reg >= COMPARATORS && reg < COMPARATORS + 16)) {
      this.done = Math.max(this.m.now - this.start, 0);
      this.schedule();
    }
  }

  /** Where the picture being shown is in RAM. */
  picture(bottom: boolean): number {
    const at = (bottom ? BOTTOM_FIELD : TOP_FIELD) >> 1;
    const v = ((this.regs[at] << 16) | this.regs[at + 1]) >>> 0;
    // Bit 28: the address is in units of 32 bytes.
    return ((v & 0xffffff) << (v & 0x10000000 ? 5 : 0)) >>> 0;
  }

  /**
   * The picture as RGBA, for looking at without a graphics chip. It's in YUV:
   * brightness for each pixel, colour for every two. That is how TVs want
   * it, and it saves a third of the memory.
   */
  screen(mem: GameCubeMemory, width: number, height: number): Uint8ClampedArray {
    const out = new Uint8ClampedArray(4 * width * height);
    const at = this.picture(false);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x += 2) {
        const v = mem.readPhysical(at + 2 * (y * width + x));
        // Two pixels in a word: brightness, U, brightness, V.
        const [y0, u, y1, w] = [v >>> 24, ((v >>> 16) & 255) - 128, (v >>> 8) & 255, (v & 255) - 128];
        for (const [i, luma] of [[0, y0], [1, y1]]) {
          const l = 1.164 * (luma - 16);
          out.set([l + 1.596 * w, l - 0.392 * u - 0.813 * w, l + 2.017 * u, 255], 4 * (y * width + x + i));
        }
      }
    }
    return out;
  }
}
