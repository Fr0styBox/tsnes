/**
 * Measuring a real game: how long does each field (a 60th of a second) take
 * the processor, and what is the time spent on?
 *
 * The question of the feasibility study's second stage is about the slowest
 * 5% of fields in which there is something to see. Average speed doesn't
 * say much: one late picture in ten is what a player notices.
 */

import type { GameCube } from "../gamecube";
import type { CpuJit } from "../jit/cpu";
import { SKIPPED } from "../memory";

/** Draw calls per field that make it count as a busy scene. In Melee, menus
 *  have a few hundred and fights a few thousand. */
const BUSY = 1000;

/** Buttons to press, so that a game gets to where it's worth measuring:
 *  field number and what. Each is held for a few fields. */
export const PRESSES: Readonly<Record<string, readonly (readonly [field: number, buttons: number])[]>> = {
  // Two questions about the missing memory card, then skip the opening
  // movie. Left alone, the title screen shows demo fights and the movie.
  GALE01: [[150, 0x100], [220, 0x100], [300, 0x100]],
};
const HOLD = 4;

/** Results for a number of fields. Times are in milliseconds. */
export interface Summary {
  fields: number;
  median: number;
  /** 19 of 20 fields are faster than this. */
  slow: number;
  worst: number;
  /** Of the total time: graphics commands, and compiling. */
  graphics: number;
  compiling: number;
  /** Instructions per field, without waiting loops, and time for each. */
  instructions: number;
  most: number;
  ns: number;
  /** Share of instructions that were interpreted. */
  interpreted: number;
}

class Collector {
  private times: number[] = [];
  private graphics = 0;
  private compiling = 0;
  private instructions = 0;
  private most = 0;
  private interpreted = 0;

  add(ms: number, graphics: number, compiling: number, instructions: number, interpreted: number): void {
    this.times.push(ms);
    this.graphics += graphics;
    this.compiling += compiling;
    this.instructions += instructions;
    this.interpreted += interpreted;
    if (instructions > this.most) this.most = instructions;
  }

  get summary(): Summary | null {
    const n = this.times.length;
    if (!n) return null;
    const sorted = Float64Array.from(this.times).sort();
    const total = sorted.reduce((a, b) => a + b);
    return {
      fields: n,
      median: sorted[n >> 1],
      slow: sorted[Math.min(Math.floor(n * 0.95), n - 1)],
      worst: sorted[n - 1],
      graphics: this.graphics / total,
      compiling: this.compiling / total,
      instructions: this.instructions / n,
      most: this.most,
      ns: ((total - this.graphics - this.compiling) / this.instructions) * 1e6,
      interpreted: this.interpreted / this.instructions,
    };
  }
}

export class GameBench {
  field = 0;
  /** Of the last field. */
  ms = 0;
  busy = false;
  /** All busy fields, and those since the last call of lap(). */
  readonly all = new Collector();
  private recent = new Collector();
  private readonly presses: readonly (readonly [number, number])[];

  /** `waited` returns the time spent on reading the disc so far, which isn't
   *  counted: a console wouldn't wait for it. */
  constructor(
    private readonly gc: GameCube, private readonly jit: CpuJit, private readonly clock: () => number,
    private readonly waited: () => number = () => 0,
  ) {
    jit.clock = clock;
    gc.clock = clock;
    this.presses = PRESSES[gc.disc.id] ?? [];
  }

  run(): void {
    const { gc, jit } = this;
    const pad = gc.si.pads[0]!;
    pad.buttons = 0;
    for (const [at, buttons] of this.presses) if (this.field >= at && this.field < at + HOLD) pad.buttons |= buttons;
    const skipped = gc.mem.i32[SKIPPED >> 2];
    const [cycles, draws, graphics] = [gc.now, gc.parser.draws, gc.graphicsTime];
    const [compiling, interpreted, waited] = [jit.stats.time, jit.stats.interpreted, this.waited()];
    const start = this.clock();
    gc.runField();
    this.ms = this.clock() - start - (this.waited() - waited);
    this.field++;
    this.busy = gc.parser.draws - draws >= BUSY;
    if (!this.busy) return;
    const instructions = gc.now - cycles - ((gc.mem.i32[SKIPPED >> 2] - skipped) >>> 0);
    for (const c of [this.all, this.recent]) {
      c.add(this.ms, gc.graphicsTime - graphics, jit.stats.time - compiling, instructions, jit.stats.interpreted - interpreted);
    }
  }

  lap(): Summary | null {
    const { summary } = this.recent;
    this.recent = new Collector();
    return summary;
  }
}

/** One line of text. */
export function describe(s: Summary): string {
  const percent = (x: number): string => `${(100 * x).toFixed(0)}%`;
  return `median ${s.median.toFixed(1)}, slowest 5% from ${s.slow.toFixed(1)}, worst ${s.worst.toFixed(0)} ms; ` +
    `${(s.instructions / 1e6).toFixed(1)} M instructions (most ${(s.most / 1e6).toFixed(1)}) at ${s.ns.toFixed(2)} ns; ` +
    `graphics ${percent(s.graphics)}, compiling ${percent(s.compiling)}, interpreted ${percent(s.interpreted)}`;
}
