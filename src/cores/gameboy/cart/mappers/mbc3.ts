/**
 * MBC3: up to 2 MB of ROM, 32 KB of RAM, and a clock that keeps going while
 * the console is off. Pokémon Gold and Silver use it for day and night.
 *
 *   $0000-$1FFF  RAM and clock on, if the lower half of the value is $A
 *   $2000-$3FFF  ROM bank at $4000, 7 bits, and 0 means 1
 *   $4000-$5FFF  what is at $A000: 0-3 a RAM bank, 8-12 a clock register
 *   $6000-$7FFF  0, then 1: copy the time into the clock registers
 *
 * == The clock ==
 *
 *   8   seconds, 0-59
 *   9   minutes, 0-59
 *   10  hours, 0-23
 *   11  days, lower 8 bits
 *   12  bit 0: days, bit 8
 *       bit 6: stopped
 *       bit 7: the days have gone past 511. Stays until the game clears it.
 *
 * A program doesn't read the running counters but a copy. Otherwise it could
 * read "10 hours" and then "0 minutes" just as 10:59 becomes 11:00.
 *
 * The counters have only as many bits as their biggest value needs, and each
 * moves on the next one only when it goes from its last value to 0. A game may
 * write nonsense: 62 seconds count on to 63, then to 0, without a minute
 * having passed (rtc3test, "range tests").
 *
 * The chip has a crystal of its own, 32,768 vibrations per second, and a
 * battery. Here it counts the console's time instead, because the core isn't
 * allowed to know the real one: a movie has to play back the same way
 * tomorrow. But the console's time stands still while the game is switched
 * off or paused. So whoever runs it says now and then what time it really is,
 * and the clock catches up, see setWallClock(). During a movie nobody does.
 *
 * Tests: rtc3test, Mealybug mbc3_rtc, MBC3 Tester.
 */

import type { StateReader, StateWriter } from "../../../shared/serialize";
import type { GameBoyRom } from "../header";
import { type Clock, Mapper } from "../mapper";

/** Clocks of the console in a second. */
const SECOND = 4194304;

/** Which bits of each clock register exist. */
const MASKS = [0x3f, 0x3f, 0x1f, 0xff, 0xc1];
const STOPPED = 0x40;
const DAY_OVERFLOW = 0x80;

/**
 * How a save with a clock looks in a file. Other emulators agreed on this:
 * after the RAM, the five registers, the five of the copy, each as four bytes,
 * and the time of saving in seconds since 1970, as eight.
 */
const FOOTER = 48;
/** An older form has only four bytes for the time. */
const OLD_FOOTER = 44;

export class Mbc3 extends Mapper {
  private romSelect = 1;
  /** What $4000-$5FFF selected. */
  private select = 0;
  private lastLatch = 0xff;

  private readonly running = new Uint8Array(5);
  private readonly latched = new Uint8Array(5);
  /** Clocks since the seconds last changed, as of `countedTo`. */
  private fraction = 0;
  private countedTo = 0;
  /** What the real time was when the console's clock stood at 0, in seconds
   *  since 1970. 0 if nobody has said. */
  private epoch = 0;

  /** The later MBC30 has one line more for ROM and RAM: 4 MB and 64 KB. Only
   *  the Japanese Pokémon Crystal needed it. */
  private readonly big: boolean;
  /** RAM and footer in one piece, for the page to store. */
  private readonly file: Uint8Array;

  constructor(
    rom: GameBoyRom,
    private readonly clock: Clock,
    private readonly hasClock: boolean,
  ) {
    super(rom);
    this.big = rom.bytes.length > 0x200000 || rom.ramSize > 0x8000;
    this.file = new Uint8Array(this.ram.length + FOOTER);
  }

  override writeRom(addr: number, value: number): void {
    switch (addr >> 13) {
      case 0: this.ramOn = (value & 0xf) === 0xa; break;
      case 1:
        this.romSelect = value & (this.big ? 0xff : 0x7f) || 1;
        this.high = this.romBank(this.romSelect);
        break;
      case 2:
        this.select = value & 0xf;
        if (this.select < 8) this.ramStart = this.ramBank(value & (this.big ? 7 : 3));
        break;
      default:
        if (this.lastLatch === 0 && value === 1) {
          this.count();
          this.latched.set(this.running);
        }
        this.lastLatch = value;
    }
  }

  override readRam(addr: number): number {
    if (this.select < 8) return super.readRam(addr);
    if (!this.ramOn || !this.hasClock || this.select > 12) return 0xff;
    return this.latched[this.select - 8];
  }

  override writeRam(addr: number, value: number): void {
    if (this.select < 8) {
      super.writeRam(addr, value);
      return;
    }
    if (!this.ramOn || !this.hasClock || this.select > 12) return;
    this.count();
    const register = this.select - 8;
    this.running[register] = this.latched[register] = value & MASKS[register];
    // Setting the seconds starts them anew. Setting anything else doesn't
    // disturb them (rtc3test, "sub-second writes").
    if (register === 0) this.fraction = 0;
  }

  // ---- counting ----------------------------------------------------------------

  /** Bring the counters up to date. Nobody can see them in between, so it's
   *  enough to do this when they are looked at. */
  private count(): void {
    const passed = this.clock.now - this.countedTo;
    this.countedTo = this.clock.now;
    this.add(passed);
  }

  private add(clocks: number): void {
    if (this.running[4] & STOPPED) return;
    this.fraction += clocks;
    this.advance(Math.floor(this.fraction / SECOND));
    this.fraction %= SECOND;
  }

  private advance(seconds: number): void {
    const t = this.running;
    // Years may have passed. As soon as the values are sensible ones, go in
    // steps of whole days.
    while (seconds > 0) {
      if (seconds >= 86400 && t[0] < 60 && t[1] < 60 && t[2] < 24) {
        this.addDays(Math.floor(seconds / 86400));
        seconds %= 86400;
        continue;
      }
      seconds--;
      t[0] = (t[0] + 1) & MASKS[0];
      if (t[0] !== 60) continue; // also after 63: no minute has passed then
      t[0] = 0;
      t[1] = (t[1] + 1) & MASKS[1];
      if (t[1] !== 60) continue;
      t[1] = 0;
      t[2] = (t[2] + 1) & MASKS[2];
      if (t[2] !== 24) continue;
      t[2] = 0;
      this.addDays(1);
    }
  }

  private addDays(n: number): void {
    const t = this.running;
    const days = (((t[4] & 1) << 8) | t[3]) + n;
    t[3] = days & 0xff;
    t[4] = (t[4] & ~1) | ((days >> 8) & 1);
    if (days > 511) t[4] |= DAY_OVERFLOW;
  }

  /** The real time that the counters stand for, or 0 if nobody has said. */
  private timeShown(): number {
    return this.epoch && this.epoch + this.clock.now / SECOND;
  }

  /**
   * The clock never goes back, just as the real one doesn't. In fast-forward
   * it gets ahead, and then waits until the real time has caught up.
   */
  override setWallClock(now: number): void {
    const behind = now - this.timeShown();
    // More than a day ahead: somebody has set their computer back.
    if (!this.epoch || behind < -86400) {
      this.epoch = now - this.clock.now / SECOND;
    } else if (behind > 0) {
      this.count();
      this.add(Math.round(behind * SECOND));
      this.epoch += behind;
    }
  }

  // ---- saves ---------------------------------------------------------------------

  override battery(): Uint8Array {
    if (!this.hasClock) return this.ram;
    this.count();
    this.file.set(this.ram);
    const footer = new DataView(this.file.buffer, this.ram.length);
    for (let i = 0; i < 5; i++) {
      footer.setUint32(i * 4, this.running[i], true);
      footer.setUint32(20 + i * 4, this.latched[i], true);
    }
    footer.setBigUint64(40, BigInt(Math.floor(this.timeShown())), true);
    return this.file;
  }

  /** The clock has gone on since then. The next setWallClock() makes up for
   *  it. */
  override loadBattery(saved: Uint8Array): void {
    super.loadBattery(saved);
    const size = saved.length - this.ram.length;
    if (!this.hasClock || (size !== FOOTER && size !== OLD_FOOTER)) return;
    const footer = new DataView(saved.buffer, saved.byteOffset + this.ram.length);
    for (let i = 0; i < 5; i++) {
      this.running[i] = footer.getUint32(i * 4, true) & MASKS[i];
      this.latched[i] = footer.getUint32(20 + i * 4, true) & MASKS[i];
    }
    this.fraction = 0;
    this.countedTo = this.clock.now;
    const savedAt = size === FOOTER ? Number(footer.getBigUint64(40, true)) : footer.getUint32(40, true);
    this.epoch = savedAt && savedAt - this.clock.now / SECOND;
  }

  // ---- savestate -------------------------------------------------------------------

  override saveState(w: StateWriter): void {
    super.saveState(w);
    w.u8(this.romSelect);
    w.u8(this.select);
    w.u8(this.lastLatch);
    w.bytes(this.running);
    w.bytes(this.latched);
    w.f64(this.fraction);
    w.f64(this.countedTo);
    w.f64(this.epoch);
  }

  override loadState(r: StateReader): void {
    super.loadState(r);
    this.romSelect = r.u8();
    this.select = r.u8();
    this.lastLatch = r.u8();
    r.bytes(this.running);
    r.bytes(this.latched);
    this.fraction = r.f64();
    this.countedTo = r.f64();
    this.epoch = r.f64();
  }
}
