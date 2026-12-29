/**
 * Measuring a real game: how long does each field (a 60th of a second) take
 * the processor, and what is the time spent on?
 *
 * What counts are the slowest 5% of fields in which there is something to see.
 * Average speed doesn't say much: one late picture in ten is what a player
 * notices.
 *
 * GameBench runs a console field by field and takes the times. It can't look at
 * a clock by itself, as nothing in the core may, so it's given one. The test
 * page uses it in the browser (src/web/gamecube/game-worker.ts), scripts in
 * node.
 */

import type { GameCube } from "../gamecube";
import type { CpuJit } from "../jit/cpu";
import { GcButton } from "../pad";
import { RAM, SKIPPED } from "../memory";

/** Draw calls per field that make it count as a busy scene. In Melee, menus
 *  have a few hundred and fights a few thousand. */
const BUSY = 1000;

/**
 * A player who gets a game to where it's worth measuring. Returns the
 * buttons to press now; `field` counts from the start, and `memory` is a
 * byte of RAM.
 */
type Player = (field: number, memory: (at: number) => number) => number;

/** Pressed for a few fields, from `at` on. How long it takes to get anywhere
 *  depends on the disc drive, so count from something that the game shows. */
const press = (field: number, at: number): number => (field >= at && field < at + 4 ? GcButton.A : 0);

/** By game and version. All others are left alone, and show what they show
 *  when nobody plays. */
const PLAYERS: Readonly<Record<string, () => Player>> = {
  // Melee, USA, 1.02. Say yes to the questions about the missing memory card.
  // Then the title screen, left alone, shows two demo fights and then a
  // movie: the opening, or "How to Play". Skip those, as they are long.
  "GALE01-2": () => {
    let movie = 0; // fields since it began
    return (field, memory) => {
      // The game's own numbers for its scenes: 0x28 is the start; 0x18 is what
      // comes in between title screens, and of that, 0 and 4 are the movies.
      const [scene, part] = [memory(0x479d30), memory(0x479d33)];
      if (scene === 0x28) return press(field % 60, 0);
      movie = scene === 0x18 && (part === 0 || part === 4) ? movie + 1 : 0;
      return press(movie % 70, 66); // again and again: it may still be loading
    };
  },
};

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

/** Adds up fields, and makes a Summary of them. */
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
      // What is left is the processor, and the bit that sound takes.
      ns: ((total - this.graphics - this.compiling) / this.instructions) * 1e6,
      interpreted: this.interpreted / this.instructions,
    };
  }
}

export class GameBench {
  /** Fields so far. */
  field = 0;
  /** Of the last field: milliseconds, and whether it counts. */
  ms = 0;
  busy = false;
  /** All busy fields, and those since the last call of lap(). */
  readonly all = new Collector();
  private recent = new Collector();
  private readonly player: Player | undefined;

  /** `waited` returns the time spent on reading the disc so far, which isn't
   *  counted: a console wouldn't wait for it. */
  constructor(
    private readonly gc: GameCube, private readonly jit: CpuJit, private readonly clock: () => number,
    private readonly waited: () => number = () => 0,
  ) {
    jit.clock = clock;
    gc.clock = clock;
    this.player = PLAYERS[`${gc.disc.id}-${gc.disc.version}`]?.();
  }

  /** Run a field. The console has counters that only go up, so each is read
   *  before and after. */
  run(): void {
    const { gc, jit } = this;
    // (Memory is stored word by word in the order of the computer this runs on.
    // That's why a single byte needs the ^ 3: see memory.ts.)
    gc.si.setPad(0, this.player?.(this.field, (at) => gc.mem.u8[(RAM + at) ^ 3]) ?? 0, 0);
    const skipped = gc.mem.i32[SKIPPED >> 2];
    const [cycles, draws, graphics] = [gc.now, gc.parser.draws, gc.graphicsTime];
    const [compiling, interpreted, waited] = [jit.stats.time, jit.stats.interpreted, this.waited()];
    const start = this.clock();
    gc.runField();
    this.ms = this.clock() - start - (this.waited() - waited);
    this.field++;
    this.busy = gc.parser.draws - draws >= BUSY;
    if (!this.busy) return;
    // Every instruction takes one cycle here (cpu/gekko.ts). Cycles that were
    // skipped, since the game only waited, didn't cost anything.
    const instructions = gc.now - cycles - ((gc.mem.i32[SKIPPED >> 2] - skipped) >>> 0);
    for (const c of [this.all, this.recent]) {
      c.add(this.ms, gc.graphicsTime - graphics, jit.stats.time - compiling, instructions, jit.stats.interpreted - interpreted);
    }
  }

  /** The busy fields since the last call, for a result per minute. */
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
