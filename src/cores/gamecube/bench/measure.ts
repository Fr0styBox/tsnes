/**
 * How long one PowerPC instruction takes, in nanoseconds. No DOM and no
 * clock of its own, so that the page and node can both use it.
 */

import { Gekko } from "../cpu/gekko";
import { CpuJit } from "../jit/cpu";
import type { Options } from "../jit/cpu-code";
import { GameCubeMemory, LEFT } from "../memory";
import type { Program } from "./programs";

/** Instructions to run between two looks at the clock. */
const SLICE = 400_000;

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
   * included: the average, and of all slices the median and the fastest
   * tenth. If those are far below the average, something else was going on:
   * compiling, or another program on this machine.
   */
  run(ms: number): { ns: number; median: number; best: number; instructions: number } {
    const { clock, jit } = this;
    const { i32 } = this.cpu.mem;
    let instructions = 0;
    const slices: number[] = [];
    const start = clock();
    let now = start;
    while (now - start < ms) {
      jit.flush(); // as at the start of each frame
      jit.run(SLICE);
      const done = SLICE - i32[LEFT >> 2];
      instructions += done;
      const then = clock();
      slices.push(((then - now) * 1e6) / done);
      now = then;
    }
    const ns = ((now - start) * 1e6) / instructions;
    slices.sort((p, q) => p - q);
    const at = (part: number): number => slices[Math.floor(slices.length * part)];
    return { ns, median: at(0.5), best: at(0.1), instructions };
  }
}
