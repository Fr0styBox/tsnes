/**
 * The CPU acceptance test: execute nestest in automation mode and demand
 * a byte-for-byte match with the canonical Nintendulator golden log —
 * all ~9k instructions, including every unofficial opcode it exercises,
 * with cycle counts (CYC) and PPU dot positions checked on every line.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { traceLine } from "../src/cores/nes/cpu/trace";
import { haveRom, loadNes, romPath } from "./helpers";

const ROM = "nes-test-roms/other/nestest.nes";
const LOG = "nestest.log";

describe.skipIf(!haveRom(ROM) || !haveRom(LOG))("nestest golden log", () => {
  it("matches Nintendulator line for line", () => {
    const golden = readFileSync(romPath(LOG), "utf8")
      .split(/\r?\n/)
      .filter((l) => l.length > 0);
    expect(golden.length).toBeGreaterThan(8000);

    const nes = loadNes(ROM);
    // "Automation mode": start at $C000 instead of the reset vector and
    // nestest runs every test without needing a PPU or input.
    nes.cpu.pc = 0xc000;

    const recent: string[] = [];
    for (let i = 0; i < golden.length; i++) {
      const got = traceLine(nes);
      if (got !== golden[i]) {
        const context = recent.slice(-4).join("\n");
        expect.fail(
          `first divergence at log line ${i + 1}:\n` +
            `  expected: ${golden[i]}\n` +
            `  actual:   ${got}\n` +
            (context ? `  preceding:\n${context}` : ""),
        );
      }
      recent.push(got);
      if (recent.length > 4) recent.shift();
      nes.stepInstruction();
    }

    // nestest also reports through zero page: $02/$03 hold the code of
    // the last failed test bank; 0 means everything passed.
    expect(nes.bus.peek(0x02)).toBe(0);
    expect(nes.bus.peek(0x03)).toBe(0);
  });
});
