/**
 * How long one PowerPC instruction takes, in nanoseconds. No DOM and no
 * clock of its own, so that the page and node can both use it.
 *
 * This is the processor alone, with the programs in programs.ts: no graphics,
 * no sound, no interrupts. game.ts measures a whole console.
 */

import { Gekko } from "../cpu/gekko";
import { CpuJit } from "../jit/cpu";
import type { Options } from "../jit/cpu-code";
import { GameCubeMemory, LEFT } from "../memory";
import type { Program } from "./programs";

/** Instructions to run between two looks at the clock. */
const SLICE = 400_000;
/** Milliseconds, at least, that one result is made from. Browsers round
 *  their clocks to 0.1 ms, against programs that spy on others by timing
 *  them, unless a page is specially isolated. A slice alone may take little
 *  more than that. */
const STRETCH = 5;

/** A processor with one of the programs in its memory. `options`: what to
 *  change in the compiler (jit/cpu-code.ts). */
export class Bench {
  readonly cpu: Gekko;
  readonly jit: CpuJit;

  constructor(program: Program, private readonly clock: () => number, options: Partial<Options> = {}) {
    const mem = new GameCubeMemory();
    this.cpu = new Gekko(mem);
    this.jit = new CpuJit(this.cpu, mem);
    this.jit.clock = clock;
    this.jit.options = { ...this.jit.options, ...options };
    program.load(this.cpu);
  }

  /**
   * Run for so many milliseconds. Results in ns per instruction, compiling
   * included: the average, and of all stretches the median and the fastest
   * tenth. If those are far below the average, something else was going on:
   * compiling, or another program on this machine.
   */
  run(ms: number): { ns: number; median: number; best: number; instructions: number } {
    const { clock, jit } = this;
    const { i32 } = this.cpu.mem;
    let instructions = 0;
    const results: number[] = [];
    let since = 0; // instructions since `now`
    const start = clock();
    let now = start;
    while (now - start < ms) {
      jit.flush(); // as at the start of each frame
      jit.run(SLICE);
      // LEFT counts down by one for each instruction. It may end up below 0:
      // running only stops at certain places.
      const done = SLICE - i32[LEFT >> 2];
      instructions += done;
      since += done;
      const then = clock();
      if (then - now < STRETCH) continue;
      results.push(((then - now) * 1e6) / since);
      now = then;
      since = 0;
    }
    const ns = ((clock() - start) * 1e6) / instructions;
    results.sort((p, q) => p - q);
    const at = (part: number): number => results[Math.floor(results.length * part)];
    return { ns, median: at(0.5), best: at(0.1), instructions };
  }
}
