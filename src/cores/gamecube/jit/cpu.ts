/**
 * Gekko recompiler, part 2: what to compile, finding it again, and noticing
 * when it is no longer true.
 *
 * Everything starts out interpreted while each place that jumps lead to
 * counts how often it was reached. At `hot` times it is compiled, together
 * with the function around it (cpu-code.ts), a batch at a time because every
 * WebAssembly module has a fixed cost.
 *
 * == Finding compiled code ==
 *
 * CODE has one word per instruction in RAM. The dispatcher, itself a small
 * piece of generated Wasm, looks up the next address there and calls what it
 * finds, over and over, until the time is up or there is nothing.
 *
 * == Code that changes ==
 *
 * The N64 core has to watch every store. Here a rule of the real machine
 * helps: Gekko fetches instructions from a cache that doesn't notice stores,
 * so a program that loads or changes code HAS to say so, with icbi.
 * Everything else that compiled code relies on also changes only through
 * instructions that are left to the interpreter. By the time it runs, no
 * compiled function is active any more, and removing some is safe.
 */

import { CODE, FPR, GQR0, LEFT, PC, RAM, RAM_BASE, RAM_MASK, RAM_SIZE, RAM_TEST, SPR, XER_SO, type GameCubeMemory } from "../memory";
import type { Gekko } from "../cpu/gekko";
import { fres, frsqrte } from "../cpu/estimate";
import { buildModule, type Func, I32, Mem, Op } from "../../n64/jit/wasm";
import { compileRegion, ENTRY_BITS, IMPORTS, INTERPRET, isNative, type Options, type Region, STOP } from "./cpu-code";
import { addHints, Code } from "./ops";

/** How far back to look for the start of a function, in instructions. */
const LOOK_BACK = 1024;
const BLR = 0x4e800020;
/** Side exits an instruction may take before it is compiled differently. */
const MOST_EXITS = 3;

interface Compiled {
  readonly slot: number;
  readonly links: { at: number; value: number }[];
  /** The instructions it was made from, by RAM word. */
  readonly words: Uint32Array;
  readonly gqrs: ReadonlySet<number>;
}

export class CpuJit {
  /** Times a place is reached before it gets compiled. */
  hot = 50;
  /** Regions per module. */
  batch = 16;
  options: Options = { nested: true, exactNaN: true, hints: true, sideExits: true, limit: 800 };
  readonly stats = {
    regions: 0, instructions: 0, modules: 0, bytes: 0, dropped: 0,
    /** Milliseconds spent compiling, in total and at most at a time. Only
     *  measured if there is a `clock`: the core itself must not look. */
    time: 0, longest: 0,
    /** Instructions that were interpreted. */
    interpreted: 0,
  };
  clock: (() => number) | null = null;

  private readonly table = new WebAssembly.Table({ initial: 1024, element: "anyfunc" });
  private readonly free: number[] = [];
  private slots = 1; // 0 stays empty
  private readonly imports: WebAssembly.ModuleImports;
  private readonly dispatch: (pc: number) => number;

  /** Per RAM word: times a jump led here. */
  private readonly heat = new Uint8Array(RAM_SIZE / 4);
  /** Per RAM word: 1 if some region contains it, 2 if a jump to it from
   *  outside got hot nevertheless. All parts of a function get hot at about
   *  the same time, and one region usually has them all inside. They can't
   *  be entered everywhere, but rarely need to be: only a place that gets
   *  hot all over again is given a region of its own. */
  private readonly inside = new Uint8Array(RAM_SIZE / 4);
  private readonly byPage = new Map<number, Set<Compiled>>();
  private queue: number[] = [];

  constructor(private readonly cpu: Gekko, private readonly mem: GameCubeMemory) {
    this.imports = {
      memory: mem.memory,
      table: this.table,
      read: (addr: number, size: number) =>
        size === 4 ? cpu.read32(addr) : size === 2 ? cpu.read16(addr) : cpu.read8(addr),
      write: (addr: number, size: number, v: number) => {
        if (size === 4) cpu.write32(addr, v);
        else if (size === 2) cpu.write16(addr, v);
        else cpu.write8(addr, v);
      },
      fres,
      frsqrte,
      tidy: (first: number, second: number) => this.tidy(first, second),
    };
    const { dispatch, callUntil } = this.makeRuntime();
    this.dispatch = dispatch;
    this.imports.callUntil = callUntil;
    cpu.onCodeChange = (addr, length) => this.changed(addr, length);
  }

  /** Compiled code found that it may have stored some wrong NaNs. For each
   *  half, a bit per register says that it was calculated (floats.ts). */
  private tidy(first: number, second: number): void {
    const { i32, f64 } = this.mem;
    for (let i = 0; i < 32; i++) {
      for (const [half, mask] of [[2 * i, first], [2 * i + 1, second]]) {
        const at = FPR / 8 + half;
        if (!((mask >>> i) & 1) || f64[at] === f64[at]) continue;
        i32[2 * at] = 0;
        i32[2 * at + 1] = 0x7ff80000;
      }
    }
  }

  /** Run until `cycles` have passed, and on to the next checkpoint. */
  run(cycles: number): void {
    const { cpu } = this;
    const { i32, u32 } = this.mem;
    const left = LEFT >> 2;
    const pc = PC >> 2;
    i32[left] = cycles;
    this.checkGqrs(); // a savestate may have been loaded
    for (;;) {
      // Compiled compares take it that "summary overflow" is off, as it is
      // unless a program uses the rare instructions that can set it.
      if (i32[XER_SO >> 2] === 0) {
        const next = this.dispatch(u32[pc]);
        u32[pc] = next & ~3;
        if (next & STOP) return;
        if (next & INTERPRET) {
          const before = i32[left];
          // Behind an instruction that can't be compiled, there is an entry
          // to go on at. A side exit has none, so go on to the next jump.
          const checkpoint = cpu.runBlock(this.sideExit(u32[pc]) ? undefined : 1);
          this.stats.interpreted += before - i32[left];
          this.checkGqrs();
          if (checkpoint && i32[left] <= 0) return;
          continue;
        }
        if (this.warm(u32[pc])) continue;
      }
      const before = i32[left];
      const checkpoint = cpu.runBlock();
      this.checkGqrs();
      this.stats.interpreted += before - i32[left];
      if (checkpoint && i32[left] <= 0) return;
    }
  }

  /** Side exits taken, by address; and instructions that took too many. */
  private readonly exits = new Map<number, number>();
  private readonly careful = new Set<number>();

  /**
   * Compiled code stopped at `pc`. If that is an instruction it can do, the
   * address it used wasn't in RAM. When that has happened a few times, the
   * instruction is probably there to talk to hardware, or works on data that
   * isn't aligned. The region is then compiled again, ready for it.
   */
  private sideExit(pc: number): boolean {
    if (!isNative(this.mem.u32[(RAM + (pc & RAM_MASK)) >> 2])) return false;
    const n = (this.exits.get(pc) ?? 0) + 1;
    this.exits.set(pc, n);
    if (n === MOST_EXITS) {
      this.careful.add(pc);
      const w = (pc & RAM_MASK) >> 2;
      for (const c of [...(this.byPage.get(w >> 10) ?? [])]) if (c.words.includes(w)) this.drop(c);
    }
    return true;
  }

  /** Compile what is waiting. Call it between frames. */
  flush(): void {
    while (this.queue.length) this.compileQueue();
  }

  /** Something jumped to `pc`, where there is no compiled code. True if
   *  there is now. */
  private warm(pc: number): boolean {
    if (((pc ^ RAM_BASE) & RAM_TEST) !== 0 || (pc & RAM_MASK) >= RAM_SIZE) return false;
    const w = (pc & RAM_MASK) >> 2;
    if (this.heat[w] >= this.hot) return false;
    if (++this.heat[w] < this.hot) return false;
    this.queue.push(pc);
    if (this.queue.length < this.batch) return false;
    this.compileQueue();
    return this.mem.u32[(CODE >> 2) + w] !== 0;
  }

  // ---- compiling -----------------------------------------------------------------

  private compileQueue(): void {
    const start = this.clock?.() ?? 0;
    const { u32 } = this.mem;
    const code = CODE >> 2;
    const regions: Region[] = [];
    const roots = new Set<number>();
    const fetch = (at: number): number =>
      ((at ^ RAM_BASE) & (RAM_TEST | 3)) === 0 && (at & RAM_MASK) < RAM_SIZE ? u32[(RAM + (at & RAM_MASK)) >> 2] : -1;
    const gqr = (n: number): number => u32[(SPR >> 2) + GQR0 + n];
    while (this.queue.length && regions.length < this.batch) {
      const pc = this.queue.shift()!;
      if (u32[code + ((pc & RAM_MASK) >> 2)] || roots.has(pc)) continue;
      const w = (pc & RAM_MASK) >> 2;
      if (this.inside[w] === 1) {
        this.inside[w] = 2;
        this.heat[w] = 0;
        continue;
      }
      const first = this.functionStart(pc, fetch);
      const from = first === pc ? [pc] : [first, pc];
      const region = compileRegion(from, fetch, gqr, this.options, (at) => this.careful.has(at));
      if (!region) continue;
      for (const r of from) roots.add(r);
      regions.push(region);
      for (const at of region.code.keys()) this.inside[(at & RAM_MASK) >> 2] ||= 1;
    }
    if (regions.length === 0) return;
    const funcs: Record<string, Func> = {};
    regions.forEach((r, i) => (funcs[`f${i}`] = r.func));
    let bytes = buildModule(IMPORTS, funcs, this.mem, true);
    if (this.options.hints) bytes = addHints(bytes, regions.map((r) => r.func), IMPORTS.length);
    const { exports } = new WebAssembly.Instance(new WebAssembly.Module(bytes), { env: this.imports });
    regions.forEach((r, i) => this.install(r, exports[`f${i}`] as () => number, roots));
    this.stats.modules++;
    this.stats.bytes += bytes.length;
    const time = (this.clock?.() ?? 0) - start;
    this.stats.time += time;
    this.stats.longest = Math.max(this.stats.longest, time);
  }

  /** A loop gets hot before the function it is in. Compile from the start
   *  of that, which comes after the previous one's return, usually. */
  private functionStart(pc: number, fetch: (at: number) => number): number {
    for (let at = pc - 4; at > pc - LOOK_BACK * 4; at -= 4) {
      const op = fetch(at);
      if (op < 0) break;
      if (op !== BLR) continue;
      let start = at + 4;
      while (start < pc && fetch(start) === 0) start += 4;
      const w = (start & RAM_MASK) >> 2;
      return this.heat[w] && !this.mem.u32[(CODE >> 2) + w] ? start : pc;
    }
    return pc;
  }

  private install(region: Region, run: () => number, roots: ReadonlySet<number>): void {
    const { u32 } = this.mem;
    const slot = this.free.pop() ?? this.slots++;
    if (slot >= this.table.length) this.table.grow(1024);
    this.table.set(slot, run);
    const links: Compiled["links"] = [];
    for (const { pc, entry } of region.entries) {
      const at = (CODE + (pc & RAM_MASK)) >> 2;
      if (entry >= 1 << ENTRY_BITS || (u32[at] && !roots.has(pc))) continue;
      const value = (slot << ENTRY_BITS) | entry;
      u32[at] = value;
      links.push({ at, value });
    }
    const words = Uint32Array.from(region.code.keys(), (pc) => (pc & RAM_MASK) >>> 2);
    const compiled: Compiled = { slot, links, words, gqrs: region.gqrs };
    for (const w of words) {
      const page = w >> 10;
      let here = this.byPage.get(page);
      if (!here) this.byPage.set(page, (here = new Set()));
      here.add(compiled);
    }
    this.stats.regions++;
    this.stats.instructions += words.length;
  }

  /**
   * The parts that are the same for all regions. In TypeScript:
   *
   *   dispatch(pc) {
   *     for (;;) {
   *       if (!isRam(pc) || !CODE[pc]) return pc;
   *       pc = functions[CODE[pc] >>> 10](CODE[pc] & 1023, 0);
   *       if (pc & 3) return pc;       // time is up, or needs interpreting
   *     }
   *   }
   *
   * and callUntil(pc, back, depth), which does the same but also returns when
   * it gets to `back`: the rest of a guest call, see RegionCompiler.call().
   */
  private makeRuntime(): Record<"dispatch" | "callUntil", (...a: number[]) => number> {
    const follow = (f: Code, depth: (() => void), back: number | null): Code => {
      const pc = 0;
      const found = f.local(I32);
      const done = f.block();
      const again = f.loop();
      f.get(pc).i32(RAM_BASE).op(Op.i32_xor).tee(found).i32(RAM_TEST | 3).op(Op.i32_and).brIf(done);
      f.get(found).mem(Mem.i32_load, CODE).tee(found).op(Op.i32_eqz).brIf(done);
      f.get(found).i32((1 << ENTRY_BITS) - 1).op(Op.i32_and);
      depth();
      f.get(found).i32(ENTRY_BITS).op(Op.i32_shr_u).callIndirect(0).set(pc);
      if (back !== null) f.get(pc).get(back).op(Op.i32_eq).brIf(done);
      f.br(again).end().end().get(pc);
      return f;
    };
    // The first function's type is what callIndirect(0) refers to.
    const type = new Code([I32, I32], [I32]);
    type.i32(0);
    const outer = new Code([I32], [I32]);
    const inner = new Code([I32, I32, I32], [I32]);
    const funcs = {
      type,
      dispatch: follow(outer, () => outer.i32(0), null),
      callUntil: follow(inner, () => inner.get(2).i32(1).op(Op.i32_add), 1),
    };
    const module = new WebAssembly.Module(buildModule([], funcs, this.mem, true));
    return new WebAssembly.Instance(module, { env: this.imports }).exports as never;
  }

  // ---- what compiled code depends on -----------------------------------------------

  /** The program says that code may have changed. */
  private changed(addr: number, length: number): void {
    if (((addr ^ RAM_BASE) & RAM_TEST & ~0x40000000) !== 0) return;
    const first = (addr & RAM_MASK) >> 2;
    const last = ((addr & RAM_MASK) + length - 1) >> 2;
    for (let page = first >> 10; page <= last >> 10; page++) {
      for (const c of this.byPage.get(page) ?? []) if (c.words.some((w) => w >= first && w <= last)) this.drop(c);
    }
    this.heat.fill(0, first, last + 1);
    // Different code, different habits.
    for (let w = first; w <= last && this.careful.size + this.exits.size > 0; w++) {
      this.careful.delete((RAM_BASE | (w << 2)) >>> 0);
      this.exits.delete((RAM_BASE | (w << 2)) >>> 0);
    }
  }

  /** The number formats that regions were made for. */
  private readonly formats = new Uint32Array(8);
  private checkGqrs(): void {
    const at = (SPR >> 2) + GQR0;
    for (let i = 0; i < 8; i++) {
      const now = this.mem.u32[at + i];
      if (now === this.formats[i]) continue;
      this.formats[i] = now;
      for (const here of [...this.byPage.values()]) for (const c of [...here]) if (c.gqrs.has(i)) this.drop(c);
    }
  }

  private drop(c: Compiled): void {
    if (this.table.get(c.slot) === null) return; // done already
    const { u32 } = this.mem;
    for (const { at, value } of c.links) {
      if (u32[at] === value) u32[at] = 0;
      this.heat[at - (CODE >> 2)] = 0;
    }
    for (const w of c.words) {
      this.heat[w] = 0;
      this.inside[w] = 0;
      this.byPage.get(w >> 10)?.delete(c);
    }
    this.table.set(c.slot, null);
    this.free.push(c.slot);
    this.stats.dropped++;
  }
}
