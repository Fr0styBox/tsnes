/**
 * S-bus behavior tests against a synthetic LoROM cartridge with tiny
 * hand-assembled 65816 programs. (The undisbeliever/PeterLemon ROM
 * suites need the PPU for output, so until S4 the bus earns its keep
 * through these focused checks.)
 */

import { beforeEach, describe, expect, it } from "vitest";
import { Snes, SnesButton } from "../src/cores/snes/snes";
import {
  LINES_PER_FRAME,
  MASTERS_PER_LINE,
} from "../src/cores/snes/bus";

/**
 * Build a minimal LoROM image: code at $00:8000, a plausible header,
 * NMI handler at $8100 (INC $10 / RTI), IRQ handler at $8200
 * (INC $11 / RTI), reset → $8000.
 */
function buildRom(code: number[], opts: { sram?: boolean } = {}): Uint8Array {
  const rom = new Uint8Array(0x8000); // one 32 KiB bank
  rom.set(code, 0);
  // NMI handler: INC $10; RTI
  rom.set([0xe6, 0x10, 0x40], 0x100);
  // IRQ handler: LDA $4211 (ack — the line is level-held until read);
  // INC $11; RTI
  rom.set([0xad, 0x11, 0x42, 0xe6, 0x11, 0x40], 0x200);

  const h = 0x7fb0;
  const title = "TSNES BUS TEST       ";
  for (let i = 0; i < 21; i++) rom[h + 0x10 + i] = title.charCodeAt(i);
  rom[h + 0x25] = 0x20; // mode: LoROM, slow
  rom[h + 0x26] = opts.sram ? 0x02 : 0x00; // chipset: ROM+RAM+battery / ROM only
  rom[h + 0x27] = 0x08; // size
  rom[h + 0x28] = opts.sram ? 0x03 : 0x00; // 1 KiB << 3 = 8 KiB (ALTTP-sized)
  rom[h + 0x2c] = 0xff; // checksum complement
  rom[h + 0x2d] = 0xff;
  rom[h + 0x2e] = 0x00; // checksum
  rom[h + 0x2f] = 0x00;
  // Emulation-mode vectors.
  const vec = (off: number, v: number) => {
    rom[h + off] = v & 0xff;
    rom[h + off + 1] = v >> 8;
  };
  vec(0x4a, 0x8100); // NMI ($FFFA)
  vec(0x4c, 0x8000); // RESET ($FFFC)
  vec(0x4e, 0x8200); // IRQ/BRK ($FFFE)
  return rom;
}

/** CLI then spin: 58, 80 FE (BRA -2). */
const SPIN = [0x58, 0x80, 0xfe];

function runMasters(snes: Snes, masters: number): void {
  const end = snes.bus.master + masters;
  while (snes.bus.master < end) {
    if (!snes.cpu.serviceInterrupts()) snes.cpu.step();
  }
}

describe("SNES S-bus", () => {
  let snes: Snes;
  beforeEach(() => {
    snes = new Snes(buildRom(SPIN));
  });

  it("boots from the reset vector in emulation mode", () => {
    expect(snes.cpu.e).toBe(true);
    expect(snes.cpu.pbr).toBe(0);
    // After reset() the PC sits at the vector target.
    expect(snes.cpu.pc).toBe(0x8000);
  });

  it("fires NMI once per frame when enabled, none when disabled", () => {
    snes.bus.write(0x4200, 0x80); // NMI enable
    const frames = 10;
    runMasters(snes, MASTERS_PER_LINE * LINES_PER_FRAME * frames);
    const count = snes.peek(0x000010);
    expect(Math.abs(count - frames)).toBeLessThanOrEqual(1);

    snes.bus.write(0x4200, 0x00);
    const before = snes.peek(0x000010);
    runMasters(snes, MASTERS_PER_LINE * LINES_PER_FRAME * 5);
    expect(snes.peek(0x000010)).toBe(before);
  });

  it("$4210 reports and clears the NMI flag", () => {
    runMasters(snes, MASTERS_PER_LINE * 226); // into vblank
    const first = snes.bus.read(0x4210);
    expect(first & 0x80).toBe(0x80);
    const second = snes.bus.read(0x4210);
    expect(second & 0x80).toBe(0);
  });

  it("V-IRQ fires on the programmed line and acks via $4211", () => {
    snes.bus.write(0x4209, 100); // VTIME = 100
    snes.bus.write(0x420a, 0);
    snes.bus.write(0x4200, 0x20); // V-IRQ enable
    runMasters(snes, MASTERS_PER_LINE * LINES_PER_FRAME * 3);
    const irqs = snes.peek(0x000011);
    expect(Math.abs(irqs - 3)).toBeLessThanOrEqual(1);
  });

  it("multiplier and divider produce hardware results", () => {
    snes.bus.write(0x4202, 0xa7);
    snes.bus.write(0x4203, 0x3b);
    expect(snes.bus.read(0x4216) | (snes.bus.read(0x4217) << 8)).toBe(0xa7 * 0x3b);

    snes.bus.write(0x4204, 0x39); // dividend $E239
    snes.bus.write(0x4205, 0xe2);
    snes.bus.write(0x4206, 0x17); // ÷ $17
    const q = snes.bus.read(0x4214) | (snes.bus.read(0x4215) << 8);
    const rem = snes.bus.read(0x4216) | (snes.bus.read(0x4217) << 8);
    expect(q).toBe(Math.floor(0xe239 / 0x17));
    expect(rem).toBe(0xe239 % 0x17);

    snes.bus.write(0x4206, 0); // divide by zero: q=$FFFF, r=dividend
    expect(snes.bus.read(0x4214) | (snes.bus.read(0x4215) << 8)).toBe(0xffff);
    expect(snes.bus.read(0x4216) | (snes.bus.read(0x4217) << 8)).toBe(0xe239);
  });

  it("general DMA copies ROM into WRAM through the $2180 port", () => {
    // Target WRAM $7E1234 via the B-bus WRAM port.
    snes.bus.write(0x2181, 0x34);
    snes.bus.write(0x2182, 0x12);
    snes.bus.write(0x2183, 0x00);
    // Channel 0: A→B, mode 0, A-bus $00:8300 (ROM), B-bus $2180, 64 bytes.
    snes.bus.write(0x4300, 0x00);
    snes.bus.write(0x4301, 0x80);
    snes.bus.write(0x4302, 0x00);
    snes.bus.write(0x4303, 0x83);
    snes.bus.write(0x4304, 0x00);
    snes.bus.write(0x4305, 64);
    snes.bus.write(0x4306, 0);
    snes.bus.write(0x420b, 0x01);

    for (let i = 0; i < 64; i++) {
      // ROM $00:8300 = file offset $0300; buildRom left zeros there
      // except what we assert against — fill expectation from the cart.
      expect(snes.peek(0x7e1234 + i)).toBe(snes.peek(0x008300 + i));
    }
  });

  it("auto-joypad latches pad state into $4218/$4219 each vblank", () => {
    snes.setButtons(0, SnesButton.A | SnesButton.Start | SnesButton.Left);
    snes.bus.write(0x4200, 0x01); // auto-joypad on
    runMasters(snes, MASTERS_PER_LINE * LINES_PER_FRAME * 2);
    const word = snes.bus.read(0x4218) | (snes.bus.read(0x4219) << 8);
    expect(word).toBe(SnesButton.A | SnesButton.Start | SnesButton.Left);
  });

  it("WRAM data port wraps its 17-bit address", () => {
    snes.bus.write(0x2181, 0xff);
    snes.bus.write(0x2182, 0xff);
    snes.bus.write(0x2183, 0x01); // $1FFFF
    snes.bus.write(0x2180, 0xaa); // last byte
    snes.bus.write(0x2180, 0xbb); // wraps to $00000
    expect(snes.peek(0x7fffff)).toBe(0xaa);
    expect(snes.peek(0x7e0000)).toBe(0xbb);
  });

  it("savestate roundtrip is byte-identical", () => {
    snes.bus.write(0x4200, 0x81);
    runMasters(snes, MASTERS_PER_LINE * 300);
    const s1 = snes.saveState();
    snes.loadState(s1);
    const s2 = snes.saveState();
    expect(Buffer.from(s2).equals(Buffer.from(s1))).toBe(true);
  });
});

describe("LoROM SRAM mapping", () => {
  // Save-RAM round trips are how games decide a save file EXISTS: ALTTP
  // writes the new file to $70:0000+, reads it back, and silently
  // deletes it when the checksum doesn't verify. A bus that maps the
  // writes but lets reads fall through to the ROM mirror reproduces
  // exactly "file creation bounces back to the file select screen".
  it("reads back what was written through banks $70-$7D", () => {
    const snes = new Snes(buildRom(SPIN, { sram: true }));
    snes.bus.write(0x700000, 0x5a);
    snes.bus.write(0x700001, 0xa5);
    snes.bus.write(0x7012ff, 0x42);
    expect(snes.bus.read(0x700000)).toBe(0x5a);
    expect(snes.bus.read(0x700001)).toBe(0xa5);
    expect(snes.bus.read(0x7012ff)).toBe(0x42);
    // peek (debugger/plugin path) sees the same chip.
    expect(snes.peek(0x700000)).toBe(0x5a);
  });

  it("an 8 KiB chip mirrors through the 32 KiB window and bank $F0", () => {
    const snes = new Snes(buildRom(SPIN, { sram: true }));
    snes.bus.write(0x700123, 0x77);
    expect(snes.bus.read(0x702123)).toBe(0x77); // +0x2000: same cell
    expect(snes.bus.read(0xf00123)).toBe(0x77); // $F0 mirrors $70
  });

  it("upper halves of SRAM banks still map ROM", () => {
    const snes = new Snes(buildRom(SPIN, { sram: true }));
    // $70:8000 mirrors ROM (A15 page math), not the save chip.
    expect(snes.bus.read(0x708000)).toBe(SPIN[0]);
  });

  it("without a chip, the SRAM window is open bus — not ROM", () => {
    const snes = new Snes(buildRom(SPIN)); // no SRAM
    snes.bus.write(0x000010, 0x42); // park a value on the data bus
    // The broken decode returned ROM here (SPIN[0]); open bus holds
    // the last bus value instead.
    expect(snes.bus.read(0x700000)).toBe(0x42);
  });
});
