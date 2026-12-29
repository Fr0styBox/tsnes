/**
 * The main CPU test: run nestest in automation mode and compare every line with
 * the golden log from Nintendulator. All ~9k instructions must match byte for
 * byte, including the unofficial opcodes that nestest uses. Each line also has
 * the cycle count (CYC) and the PPU's dot position.
 *
 * CPU の基本テスト。nestest をオートメーションモードで実行し、Nintendulator の
 * 基準ログと 1 行ずつ比べる。nestest が使う非公式命令も含め、約 9,000 命令の
 * すべてが 1 バイトも違わず一致しなければならない。各行では、サイクル数（CYC）
 * と PPU のドット位置も確かめる。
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
    // 「オートメーションモード」: リセットベクタではなく $C000 から始めると、
    // nestest は PPU も入力も使わずに全テストを実行する。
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
    // nestest はゼロページでも結果を知らせる。$02/$03 には、最後に失敗した
    // テストのコードが入る。0 ならすべて合格。
    expect(nes.bus.peek(0x02)).toBe(0);
    expect(nes.bus.peek(0x03)).toBe(0);
  });
});
