/**
 * N2 system-bus verification: MI interrupt fabric, VI interrupts,
 * PI/SI DMA, the PIF joybus, AI audio path — unit-level against the
 * bus, plus krom's Interrupt/Input ROMs end-to-end.
 */

import { describe, expect, it } from "vitest";
import { MI_AI, MI_PI, MI_SI, MI_VI } from "../src/cores/n64/bus";
import { N64, N64Button, packPad } from "../src/cores/n64/n64";
import { haveN64Rom, loadN64 } from "./n64_helpers";

/** Synthetic ROM reused from n64.spec.ts's recipe. */
function makeZ64(): Uint8Array {
  const rom = new Uint8Array(0x2000);
  rom.set([0x80, 0x37, 0x12, 0x40], 0x00);
  rom.set([0x80, 0x00, 0x04, 0x00], 0x08);
  for (let i = 0x1000; i < 0x2000; i++) rom[i] = (i * 7) & 0xff;
  return rom;
}

const MI_INTR_REG = 0x04300008;
const MI_MASK_REG = 0x0430000c;

describe("n64 MI + VI interrupts", () => {
  it("VI interrupt raises MI_INTR each frame and acks via VI_CURRENT", () => {
    const m = new N64(makeZ64());
    const bus = m.bus;
    expect(bus.read32(MI_INTR_REG) & MI_VI).toBe(0);
    bus.tick(bus.cyclesPerFrame); // sweep one full frame
    expect(bus.read32(MI_INTR_REG) & MI_VI).toBe(MI_VI);
    bus.write32(0x04400010, 0); // VI_CURRENT write acks
    expect(bus.read32(MI_INTR_REG) & MI_VI).toBe(0);
    bus.tick(bus.cyclesPerFrame); // fires again next frame
    expect(bus.read32(MI_INTR_REG) & MI_VI).toBe(MI_VI);
  });

  it("MI_MASK gates the CPU IP2 line via set/clear bit pairs", () => {
    const m = new N64(makeZ64());
    const bus = m.bus;
    bus.tick(bus.cyclesPerFrame);
    expect(m.cpu.cop0[13] & (1 << 10)).toBe(0); // IP2 clear while masked
    bus.write32(MI_MASK_REG, 2 << 6); // set VI mask (bit pair 3)
    expect(m.cpu.cop0[13] & (1 << 10)).not.toBe(0); // pending intr now visible
    bus.write32(MI_MASK_REG, 1 << 6); // clear VI mask
    expect(m.cpu.cop0[13] & (1 << 10)).toBe(0);
  });
});

describe("n64 PI DMA", () => {
  it("copies cart ROM into RDRAM and raises MI_PI", () => {
    const m = new N64(makeZ64());
    const bus = m.bus;
    bus.write32(0x04600000, 0x2000); //   PI_DRAM_ADDR
    bus.write32(0x04600004, 0x10001000); // PI_CART_ADDR (ROM + 0x1000)
    bus.write32(0x0460000c, 0xff); //     PI_WR_LEN: 256 bytes
    for (let i = 0; i < 256; i++) {
      expect(m.rdram[0x2000 + i]).toBe(((0x1000 + i) * 7) & 0xff);
    }
    expect(bus.read32(MI_INTR_REG) & MI_PI).toBe(MI_PI);
    bus.write32(0x04600010, 2); // PI_STATUS: clear interrupt
    expect(bus.read32(MI_INTR_REG) & MI_PI).toBe(0);
  });
});

describe("n64 PIF joybus", () => {
  /** Build a 1-channel controller-state command block in PIF RAM. */
  function padQuery(m: N64): void {
    const bus = m.bus;
    // tx=1 rx=4, command 0x01 (read state) on channel 0, then end.
    bus.write32(0x1fc007c0, 0x01040100);
    bus.write32(0x1fc007c4, 0x00000000);
    bus.write32(0x1fc007c8, 0xfe000000);
    bus.write32(0x1fc007fc, 1); // control byte: run joybus
  }

  it("reports pad buttons and stick through the wire format", () => {
    const m = new N64(makeZ64());
    m.setButtons(0, packPad(N64Button.A | N64Button.Z | N64Button.CLeft, 42, -17));
    padQuery(m);
    // Response follows [tx][rx][cmd] directly: bytes 3-6 of PIF RAM.
    const w0 = m.bus.read32(0x1fc007c0) >>> 0;
    const w1 = m.bus.read32(0x1fc007c4) >>> 0;
    expect(w0 & 0xff).toBe(0xa0); // buttons byte 0: A|Z
    expect(w1 >>> 24).toBe(0x02); // buttons byte 1: C-Left
    expect((w1 >>> 16) & 0xff).toBe(42); // stick X
    expect((w1 >>> 8) & 0xff).toBe(0xef); // stick Y: -17 as unsigned
  });

  it("SI DMA runs the joybus and raises MI_SI", () => {
    const m = new N64(makeZ64());
    m.setButtons(0, packPad(N64Button.Start, 0, 0));
    // Command block staged in RDRAM at 0x3000, DMA'd through the PIF.
    m.bus.write32(0x3000, 0x01040100);
    m.bus.write32(0x3004, 0x00000000);
    m.bus.write32(0x3008, 0xfe000000);
    m.bus.write32(0x04800000, 0x3000); // SI_DRAM_ADDR
    m.bus.write32(0x04800010, 0); //     WR64B: RDRAM → PIF
    m.bus.write32(0x04800004, 0); //     RD64B: joybus + PIF → RDRAM
    expect(m.bus.read32(MI_INTR_REG) & MI_SI).toBe(MI_SI);
    expect(m.rdram[0x3003]).toBe(0x10); // Start in buttons byte 0
  });

  it("EEPROM round-trips block writes (one transaction per block)", () => {
    const m = new N64(makeZ64());
    const bus = m.bus;
    const run = (cmd: number[]): void => {
      bus.pifRam.fill(0);
      bus.pifRam.set(cmd);
      bus.write32(0x1fc007fc, 1); // control byte: run joybus
    };
    // Channels 0-3 skipped, then ch4: write block 2.
    run([0, 0, 0, 0, 10, 1, 0x05, 2, 1, 2, 3, 4, 5, 6, 7, 8, 0, 0xfe]);
    expect(Array.from(bus.eeprom.slice(16, 24))).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    // Separate block: read block 2 back.
    run([0, 0, 0, 0, 2, 8, 0x04, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0xfe]);
    expect(Array.from(bus.pifRam.slice(8, 16))).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });
});

describe("n64 AI audio", () => {
  it("queues buffers, completes on schedule, and feeds drainSamples", () => {
    const m = new N64(makeZ64());
    const bus = m.bus;
    // 256 bytes of a square wave at 0x4000.
    for (let i = 0; i < 256; i += 4) {
      const v = i % 8 < 4 ? 0x4000 : 0xc000;
      bus.write16(0x4000 + i, v);
      bus.write16(0x4000 + i + 2, v);
    }
    bus.write32(0x04500010, 0x3fff & 1012); // AI_DACRATE ≈ 48 kHz
    bus.write32(0x04500000, 0x4000); //       AI_DRAM_ADDR
    bus.write32(0x04500004, 256); //          AI_LEN — starts the DMA
    expect(bus.read32(0x0450000c) >>> 30).toBe(1); // busy
    bus.tick(200000); // well past the 64-sample buffer duration
    expect(bus.read32(MI_INTR_REG) & MI_AI).toBe(MI_AI);
    m.setSampleRate(48000);
    const out = new Float32Array(256);
    expect(m.drainSamples(out)).toBeGreaterThan(30);
    expect(Math.max(...out)).toBeGreaterThan(0.2);
  });
});

describe.skipIf(!haveN64Rom("Interrupt/VI/InterruptVI.N64"))("krom InterruptVI", () => {
  it("counts 60 VI interrupts per counter tick", () => {
    const m = loadN64("Interrupt/VI/InterruptVI.N64");
    const region = () => {
      // The counter renders at (200,40) — hash that 8x64px strip.
      let h = 0;
      for (let y = 40; y < 48; y++) {
        for (let x = 200; x < 264; x++) h = (h * 31 + m.framebuffer[y * 320 + x]) >>> 0;
      }
      return h;
    };
    for (let i = 0; i < 5; i++) m.runFrame();
    const before = region();
    // 130 frames ≥ two 60-interrupt sleeps: counter must have redrawn.
    for (let i = 0; i < 125; i++) m.runFrame();
    expect(region()).not.toBe(before);
  });
});

describe.skipIf(!haveN64Rom("Input/CPU/InputCPU.N64"))("krom InputCPU", () => {
  it("reflects pad input polled over the joybus", () => {
    const m = loadN64("Input/CPU/InputCPU.N64");
    for (let i = 0; i < 10; i++) m.runFrame();
    const hash = () => {
      let h = 0;
      const fb = m.framebuffer;
      for (let i = 0; i < fb.length; i += 3) h = (h * 31 + fb[i]) >>> 0;
      return h;
    };
    const idle = hash();
    m.setButtons(0, packPad(N64Button.A | N64Button.Up, 80, -80));
    for (let i = 0; i < 10; i++) m.runFrame();
    const pressed = hash();
    expect(pressed).not.toBe(idle);
  });
});
