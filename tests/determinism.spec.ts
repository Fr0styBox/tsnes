/**
 * Determinism & savestate integrity.
 *
 * Two invariants the whole feature set leans on:
 *
 *  1. Same ROM + same per-frame inputs ⇒ bit-identical execution.
 *     (TAS replay is just this invariant plus a recorded input list.)
 *
 *  2. saveState() captures EVERYTHING mutable: restoring a snapshot and
 *     re-running must produce the exact same future as the first run.
 *     A single forgotten field in any component's saveState shows up
 *     here as a hash divergence — this test is the tripwire that keeps
 *     serialization honest as the core evolves.
 *
 * The workload ROM is MMC3-based on purpose: it exercises mapper
 * banking, its IRQ counter, rendering, and APU state all at once.
 */

import { describe, expect, it } from "vitest";
import { Button } from "../src/cores/nes/controller";
import type { Nes } from "../src/cores/nes/nes";
import { haveRom, loadNes } from "./helpers";

const ROM = "nes-test-roms/mmc3_test/4-scanline_timing.nes";

/** FNV-1a over the framebuffer — cheap, order-sensitive. */
function hashFrame(nes: Nes): number {
  const fb = nes.framebuffer;
  let h = 0x811c9dc5;
  for (let i = 0; i < fb.length; i++) {
    h ^= fb[i];
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Deterministic scripted input: mash around with a varying pattern. */
function scriptedButtons(frame: number): number {
  if (frame % 7 === 0) return Button.A | Button.Right;
  if (frame % 11 === 0) return Button.B | Button.Left | Button.Down;
  if (frame % 3 === 0) return Button.Start;
  return 0;
}

function runFrames(nes: Nes, fromFrame: number, count: number): number[] {
  const hashes: number[] = [];
  for (let i = 0; i < count; i++) {
    nes.setButtons(0, scriptedButtons(fromFrame + i));
    nes.runFrame();
    hashes.push(hashFrame(nes));
  }
  return hashes;
}

describe.skipIf(!haveRom(ROM))("determinism", () => {
  it("two fresh runs produce identical framebuffer streams", () => {
    const a = loadNes(ROM);
    const b = loadNes(ROM);
    expect(runFrames(a, 0, 120)).toEqual(runFrames(b, 0, 120));
  });

  it("savestate roundtrip reproduces the exact future", () => {
    const nes = loadNes(ROM);
    runFrames(nes, 0, 90); // get deep into the ROM's work

    const snapshot = nes.saveState();
    const future1 = runFrames(nes, 90, 90);
    const after1 = nes.saveState();

    nes.loadState(snapshot);
    const future2 = runFrames(nes, 90, 90);
    const after2 = nes.saveState();

    expect(future2).toEqual(future1);
    expect(Buffer.from(after2).equals(Buffer.from(after1))).toBe(true);
  });

  it("save → load → save is byte-identical", () => {
    const nes = loadNes(ROM);
    runFrames(nes, 0, 45);
    const s1 = nes.saveState();
    nes.loadState(s1);
    const s2 = nes.saveState();
    expect(Buffer.from(s2).equals(Buffer.from(s1))).toBe(true);
  });

  it("a state loads into a brand-new console instance", () => {
    const a = loadNes(ROM);
    runFrames(a, 0, 60);
    const snapshot = a.saveState();
    const future1 = runFrames(a, 60, 60);

    const b = loadNes(ROM);
    b.loadState(snapshot);
    const future2 = runFrames(b, 60, 60);
    expect(future2).toEqual(future1);
  });
});
