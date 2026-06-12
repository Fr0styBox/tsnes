/**
 * SNES APU integration: drive the REAL IPL upload protocol from the
 * S-CPU side — the exact handshake every commercial game performs at
 * boot — then prove the uploaded SPC program runs. Plus a DSP smoke
 * test: a keyed-on BRR sample must produce sound.
 */

import { beforeEach, describe, expect, it } from "vitest";
import { SnesApu } from "../src/cores/snes/apu/apu";
import { Snes } from "../src/cores/snes/snes";

// Reuse the synthetic LoROM builder shape from the bus spec.
function buildRom(): Uint8Array {
  const rom = new Uint8Array(0x8000);
  rom.set([0x58, 0x80, 0xfe], 0); // CLI; BRA -2
  const h = 0x7fb0;
  const title = "TSNES APU TEST       ";
  for (let i = 0; i < 21; i++) rom[h + 0x10 + i] = title.charCodeAt(i);
  rom[h + 0x25] = 0x20;
  rom[h + 0x2c] = 0xff;
  rom[h + 0x2d] = 0xff;
  rom[h + 0x4c] = 0x00;
  rom[h + 0x4d] = 0x80;
  return rom;
}

describe("SNES APU", () => {
  let snes: Snes;
  beforeEach(() => {
    snes = new Snes(buildRom());
  });

  /** Let the console run a bit (the CPU spin loop advances all clocks). */
  function run(masters: number): void {
    const end = snes.bus.master + masters;
    while (snes.bus.master < end) {
      if (!snes.cpu.serviceInterrupts()) snes.cpu.step();
    }
  }

  function port(n: number): number {
    return snes.bus.read(0x2140 + n);
  }

  function waitPort(n: number, value: number, label: string): void {
    for (let tries = 0; tries < 10000; tries++) {
      if (port(n) === value) return;
      run(200);
    }
    expect.fail(`timeout waiting for port${n} == ${value.toString(16)} (${label})`);
  }

  it("boots the IPL, uploads a program through the handshake, runs it", () => {
    // 1. IPL announces readiness with $AA $BB.
    waitPort(0, 0xaa, "IPL ready signature");
    expect(port(1)).toBe(0xbb);

    // 2. Begin transfer to $0200.
    snes.bus.write(0x2142, 0x00);
    snes.bus.write(0x2143, 0x02);
    snes.bus.write(0x2141, 0x01); // non-zero = transfer
    snes.bus.write(0x2140, 0xcc);
    waitPort(0, 0xcc, "transfer accepted");

    // 3. Upload: MOV $F4,#$77 ; BRA -2  (writes 0x77 to port 0, spins)
    const program = [0x8f, 0x77, 0xf4, 0x2f, 0xfe];
    program.forEach((byte, i) => {
      snes.bus.write(0x2141, byte);
      snes.bus.write(0x2140, i & 0xff);
      waitPort(0, i & 0xff, `byte ${i} ack`);
    });

    // 4. Jump to $0200: new address, zero in port 1, index += 2.
    snes.bus.write(0x2142, 0x00);
    snes.bus.write(0x2143, 0x02);
    snes.bus.write(0x2141, 0x00);
    snes.bus.write(0x2140, (program.length + 2) & 0xff);

    // 5. The uploaded program announces itself.
    waitPort(0, 0x77, "uploaded program running");
    expect(snes.apu.ram[0x0200]).toBe(0x8f); // program landed in APU RAM
  });

  it("DSP produces sound from a keyed-on BRR sample", () => {
    const apu = new SnesApu();
    // BRR sample at $1000: shift 12, filter 0, loop+end on block 1 —
    // alternating +7/-8 nibbles = a crude square wave.
    const brr = [0xc3, 0x7d, 0x7d, 0x7d, 0x7d, 0x7d, 0x7d, 0x7d, 0x7d];
    apu.ram.set(brr, 0x1000);
    // Sample directory at $0200, source 0 → start=$1000 loop=$1000.
    apu.ram.set([0x00, 0x10, 0x00, 0x10], 0x0200);

    const w = (reg: number, v: number) => apu.dsp.write(reg, v);
    w(0x5d, 0x02); // DIR = $0200
    w(0x6c, 0x20); // FLG: echo write off, not muted/reset
    w(0x0c, 0x7f); // MVOL L
    w(0x1c, 0x7f); // MVOL R
    w(0x00, 0x7f); // V0 VOL L
    w(0x01, 0x7f); // V0 VOL R
    w(0x02, 0x00); // pitch = $1000 (native rate)
    w(0x03, 0x10);
    w(0x07, 0x7f); // GAIN: direct, max
    w(0x05, 0x00); // ADSR disabled → GAIN
    w(0x4c, 0x01); // KON voice 0

    // Run ~1/8 second of SPC time.
    apu.catchUp(21477272 / 8);
    const n = apu.dsp.outWrite;
    expect(n).toBeGreaterThan(1000);
    let energy = 0;
    for (let i = 0; i < n; i++) energy += Math.abs(apu.dsp.out[i]);
    expect(energy / n).toBeGreaterThan(0.01); // audibly nonzero
  });

  it("APU savestate roundtrip is byte-identical mid-handshake", () => {
    waitPort(0, 0xaa, "IPL ready");
    snes.bus.write(0x2140, 0xcc);
    run(40000);
    const s1 = snes.saveState();
    snes.loadState(s1);
    const s2 = snes.saveState();
    expect(Buffer.from(s2).equals(Buffer.from(s1))).toBe(true);
  });
});
