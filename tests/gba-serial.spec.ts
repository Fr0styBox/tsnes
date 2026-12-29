/**
 * The GBA's serial port, with nothing plugged in. What games look for when they
 * start, and what would keep them from starting if it was wrong.
 *
 * GBA のシリアルポート。何もつながっていない状態。ゲームが起動時に確かめることで、
 * 間違っていれば起動できなくなる。
 */

import { beforeEach, describe, expect, it } from "vitest";
import { Gba } from "../src/cores/gba/gba";
import { Irq } from "../src/cores/gba/irq";

const LONG_LOW = 0x120, CONTROL = 0x128, DATA = 0x12a, LINES = 0x134;
const START = 0x80, INTERRUPT = 0x4000, LONG = 0x1000, MULTIPLAYER = 0x2000;

let gba: Gba;
const read = (register: number) => gba.io.read(register);
const write = (register: number, value: number) => gba.io.write(register, value, 0xffff);
const requested = () => (gba.irq.read(0x202) >>> Irq.Serial) & 1;

beforeEach(() => {
  const rom = new Uint8Array(0x1000);
  new Uint32Array(rom.buffer)[0] = 0xeafffffe; // b .
  gba = new Gba(rom);
  write(LINES, 0);
});

describe("normal mode", () => {
  it.each([
    ["8 bits, slow", 0x01, 8 * 64], ["8 bits, fast", 0x03, 8 * 8],
    ["32 bits, slow", LONG | 0x01, 32 * 64], ["32 bits, fast", LONG | 0x03, 32 * 8],
  ])("%s: takes its time, receives ones and requests an interrupt", (_, mode, bits) => {
    write(CONTROL, mode);
    write(DATA, 0x12);
    write(LONG_LOW, 0x1234);
    write(CONTROL, mode | START | INTERRUPT);
    gba.time.advance(bits + 5);
    expect([read(CONTROL) & START, requested()]).toEqual([START, 0]);
    gba.time.advance(2);
    expect([read(CONTROL) & START, requested()]).toEqual([0, 1]);
    if (mode & LONG) expect([read(LONG_LOW), read(LONG_LOW + 2)]).toEqual([0xffff, 0xffff]);
    else expect(read(DATA)).toBe(0xff);
  });

  it("requests nothing if the program doesn't want it", () => {
    write(CONTROL, 0x03 | START);
    gba.time.advance(1000);
    expect([read(CONTROL) & START, requested()]).toEqual([0, 0]);
  });

  it("waits forever for somebody else's clock", () => {
    write(CONTROL, START | INTERRUPT);
    gba.time.advance(1e6);
    expect([read(CONTROL) & START, requested()]).toEqual([START, 0]);
  });

  it("can be given up", () => {
    write(CONTROL, 0x01 | START | INTERRUPT);
    gba.time.advance(100);
    write(CONTROL, 0x01 | INTERRUPT);
    gba.time.advance(1000);
    expect(requested()).toBe(0);
    // Or by using the lines for something else. / または、線を別のことに使う。
    write(CONTROL, 0x01 | START | INTERRUPT);
    write(LINES, 0x8000);
    gba.time.advance(1000);
    expect(requested()).toBe(0);
  });

  it("goes with the savestate", () => {
    write(CONTROL, LONG | 0x01 | START | INTERRUPT);
    gba.time.advance(1000);
    const state = gba.saveState();
    gba.time.advance(5000);
    gba.loadState(state);
    expect([read(CONTROL) & START, requested(), read(LONG_LOW)]).toEqual([START, 0, 0]);
    gba.time.advance(32 * 64 + 6 - 1000);
    expect([read(CONTROL) & START, read(LONG_LOW)]).toEqual([0, 0xffff]);
  });
});

it("in multiplayer mode, the console isn't the first, and nothing ever comes", () => {
  write(CONTROL, MULTIPLAYER | START | INTERRUPT);
  gba.time.advance(1e6);
  expect(read(CONTROL) & 0x0c).toBe(0x0c);
  expect([read(CONTROL) & START, requested()]).toEqual([START, 0]);
});

it("as general lines, inputs are 1, and outputs what the program says", () => {
  write(LINES, 0x8000);
  expect(read(LINES)).toBe(0x800f);
  write(LINES, 0x80a2); // SD 1, SO 0
  expect(read(LINES)).toBe(0x80a7);
});

it("begins with general lines, as the BIOS leaves it", () => {
  expect(new Gba(new Uint8Array(0x1000)).io.read(LINES)).toBe(0x800f);
});
