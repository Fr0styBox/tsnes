/**
 * CPU recompiler, part 2: what to compile, finding it again, and
 * noticing when it is no longer true.
 *
 * == Running ==
 *
 * All code starts out interpreted, while each block's first instruction
 * counts how often it was reached. At `hot` times it is queued, together
 * with the function around it; the queue is compiled a batch at a time
 * (cpu-code.ts), because every WebAssembly module has a fixed cost.
 *
 * Finding compiled code takes two steps, like the TLB of a real machine:
 * CPU_CODE_MAP leads from a virtual page to its code table, which has one
 * word per instruction, 0 or (function << 10 | entry). A small generated
 * loop, the dispatcher, goes from one compiled function to the next this
 * way without returning to JavaScript, until time is up or it gets
 * somewhere that isn't compiled.
 *
 * == Memory ==
 *
 * CPU_LOAD_MAP and CPU_STORE_MAP translate addresses for generated code.
 * RDRAM through KSEG0 and KSEG1 is always there; pages mapped by the TLB
 * are added when first used and all dropped when the TLB changes.
 *
 * == Code that changes ==
 *
 * The real CPU has an instruction cache, and programs must flush it when
 * they change code. The interpreter has none and sees every change at
 * once, so compiled code has to as well: a page with compiled code on it
 * is taken out of CPU_STORE_MAP, which sends all stores to it through
 * N64Bus, and that tells us (as it does about DMA). Pages often hold data
 * too, so what counts is whether an instruction really changed.
 *
 * == Repeat mode ==
 *
 * A write to MI_MODE can turn the next store into something else entirely
 * (N64Bus.repeat). Rather than have all stores check for that, compiled code
 * takes a break: write() makes it leave right away, and run() has everything
 * interpreted until that store is done.
 *
 * Not covered: the RDP drawing over code. That only happens to code that
 * is no longer in use, and whatever is loaded there next gets noticed.
 */

import type { N64Bus } from "../bus";
import type { VR4300 } from "../cpu/cpu";
import {
  CODE_TABLE_COUNT,
  CODE_TABLE_SIZE,
  CODE_TABLES,
  CPU_CODE_MAP,
  CPU_FR_HALF,
  CPU_LEFT,
  CPU_LOAD_MAP,
  CPU_NEXT_PC,
  CPU_PC,
  CPU_STORE_MAP,
  CPU_VALUE,
  type N64Memory,
  RDRAM_SIZE,
} from "../memory";
import { BAIL_SLOT, compileRegion, IDLE, IMPORTS, oddTest, type Region } from "./cpu-code";
import { buildModule, F32, F64, Func, I32, Mem, Op } from "./wasm";

const RDRAM_PAGES = RDRAM_SIZE >>> 12;
const ENTRY_BITS = 10;
/** Stop following jumps once a region has this many instructions. */
const REGION_LIMIT = 800;
/** Regions per module, and MIPS instructions compiled per frame, at most:
 *  a new scene should not cost a visible pause. */
const BATCH = 16;
const FRAME_BUDGET = 6000;
/** How far back to look for the start of a function. */
const LOOK_BACK = 1024;
const JR_RA = 0x03e00008;

/** A compiled region, with what it takes to remove it again. */
interface Compiled {
  readonly slot: number; // in the table
  /** Code table words that lead here, and what they hold. */
  readonly links: { at: number; value: number }[];
  /** The instructions it was made from, by RDRAM word. */
  readonly words: Uint32Array;
  readonly values: Uint32Array;
  readonly pages: readonly number[];
}

export class CpuJit {
  /** Times a block is interpreted before it gets compiled. */
  hot = 60;
  readonly stats = { regions: 0, instructions: 0, dropped: 0, modules: 0 };

  /**
   * A Table is an array of functions that Wasm code can call by number, with
   * call_indirect. It is how a module calls functions that didn't exist when
   * it was compiled: regions go in here as they are made, and the dispatcher
   * finds them. It can grow, and entries can be replaced at any time. This is
   * also what C++ function pointers become in Wasm.
   */
  private readonly table = new WebAssembly.Table({ initial: 1024, element: "anyfunc" });
  private readonly free: number[] = [];
  private slots = 1; // 0 stays empty
  private readonly dispatch: (pc: number) => number;
  private readonly imports: WebAssembly.ModuleImports;

  /** Per RDRAM word: times a block started here; compiled code using it. */
  private readonly heat = new Uint8Array(RDRAM_SIZE / 4);
  private readonly uses = new Uint8Array(RDRAM_SIZE / 4);
  /** Blocks that were hot when a region around them existed already. */
  private readonly covered = new Set<number>();
  private readonly byPage = new Map<number, Set<Compiled>>();
  /** Code tables by "virtual page, physical page". */
  private readonly tables = new Map<string, number>();
  /** Virtual pages in the maps because of the TLB, and where they lead. */
  private readonly mapped = new Map<number, number>();
  private queue: number[] = [];
  private budget = FRAME_BUDGET;
  /** Compiled code was dropped during the current store. */
  private codeChanged = false;

  constructor(
    private readonly cpu: VR4300,
    private readonly bus: N64Bus,
    private readonly mem: N64Memory,
  ) {
    // All modules get the same objects. The functions close over `this`, so
    // Wasm calls right into this class. i32 values arrive as signed numbers,
    // hence the >>> 0 on addresses.
    this.imports = {
      memory: mem.memory,
      table: this.table,
      read: (vaddr: number, op: number) => this.read(vaddr >>> 0, op),
      write: (vaddr: number, op: number) => this.write(vaddr >>> 0, op),
      mfc0: (reg: number) => cpu.readCop0(reg) | 0,
      finish: (info: number) => this.finish(info),
    };
    for (let p = 0; p < RDRAM_PAGES; p++) {
      for (const segment of [0x80000, 0xa0000]) this.map(CPU_LOAD_MAP, segment + p, p);
      this.allowStores(p, true);
    }
    this.dispatch = this.makeDispatcher();
    bus.onCodeWrite = (addr, length) => this.written(addr, length);
  }

  /** Go on until the next event is due. */
  run(): void {
    const { cpu } = this;
    const { i32 } = this.mem;
    const LEFT = CPU_LEFT >> 2;
    // Compiled code as far as it goes, then one block interpreted, and again.
    for (;;) {
      while (cpu.special || this.bus.repeating) { // see "Addressing" in cpu.ts, and above
        cpu.runBlock();
        if (i32[LEFT] <= 0) return;
      }
      cpu.pc = this.dispatch(cpu.pc) >>> 0;
      cpu.nextPc = (cpu.pc + 4) >>> 0;
      if (i32[LEFT] <= 0) return;
      if (this.warm(cpu.pc)) continue;
      cpu.runBlock();
      if (i32[LEFT] <= 0) return;
    }
  }

  /** Compile at the start of a frame what the last one found worth it. */
  beginFrame(): void {
    this.budget = FRAME_BUDGET;
    if (this.queue.length) this.compileQueue();
  }

  /** Nothing is compiled at `pc`: count, and see to it that it will be.
   *  True if there is something there after all. */
  private warm(pc: number): boolean {
    if (pc & 3) return false;
    const phys = this.cpu.translatePeek(pc);
    if (phys < 0 || phys >= RDRAM_SIZE) return false;
    const { u32 } = this.mem;
    if (this.queue.length >= BATCH && this.budget > 0) this.compileQueue();
    if (isMapped(pc)) {
      // The TLB changed since; the code may still be there.
      const table = this.tables.get(tableKey(pc, phys));
      if (table !== undefined) {
        this.map(CPU_LOAD_MAP, pc >>> 12, phys >>> 12);
        this.mapped.set(pc >>> 12, phys >>> 12);
        u32[(CPU_CODE_MAP >> 2) + (pc >>> 12)] = table;
      }
    }
    if (this.entryAt(pc)) return true;
    const w = phys >> 2;
    if (this.heat[w] < this.hot) {
      if (++this.heat[w] === this.hot) this.queue.push(pc);
    }
    return false;
  }

  /** The code table word for an address, if it has a table. */
  private linkAt(pc: number): number {
    const { u32 } = this.mem;
    const table = u32[(CPU_CODE_MAP >> 2) + (pc >>> 12)];
    return table && (table + u32[CPU_FR_HALF >> 2] + (pc & 0xffc)) >> 2;
  }
  private entryAt(pc: number): number {
    const at = this.linkAt(pc);
    return at && this.mem.u32[at];
  }

  // ---- compiling -----------------------------------------------------------------

  private compileQueue(): void {
    if (this.tables.size === CODE_TABLE_COUNT) this.clear();
    const batch: Region[] = [];
    const roots: Set<number>[] = [];
    const fr = this.mem.u32[CPU_FR_HALF >> 2] !== 0;
    while (this.queue.length && batch.length < BATCH && this.budget > 0) {
      const pc = this.queue.shift()!;
      if (this.entryAt(pc) || roots.some((r) => r.has(pc))) continue;
      const fetch = this.fetcher(pc);
      if (fetch(pc) < 0) continue; // unmapped by now
      // The blocks of a loop all get hot at about the same time, and the
      // first one's region usually has the others inside. They can't be
      // entered directly, but will rarely need to be: only give this one
      // a region of its own if it gets hot all over again.
      const w = this.cpu.translatePeek(pc) >> 2;
      if (!this.covered.has(w) && (this.uses[w] || batch.some((r) => r.code.has(pc)))) {
        this.covered.add(w);
        this.heat[w] = 0;
        continue;
      }
      const start = this.functionStart(pc, fetch);
      const from = start === pc ? [pc] : [pc, start];
      const region = compileRegion(from, fetch, REGION_LIMIT, fr);
      if (!region) continue;
      batch.push(region);
      roots.push(new Set(from));
      this.budget -= region.code.size;
    }
    if (batch.length === 0) return;
    // Many regions in one module: a module has overhead of its own, for its
    // header, for connecting its imports and for memory pages with permission
    // to execute.
    const funcs: Record<string, Func> = { oddSingles: oddTest(F32), oddDoubles: oddTest(F64) };
    batch.forEach((r, i) => (funcs[`f${i}`] = r.func));
    const module = new WebAssembly.Module(buildModule(IMPORTS, funcs, this.mem));
    const { exports } = new WebAssembly.Instance(module, { env: this.imports });
    this.stats.modules++;
    batch.forEach((r, i) => this.install(r, exports[`f${i}`] as () => number, roots[i]));
  }

  /** How to read instructions at and around `pc`. Mapped code stays on
   *  its own page: what is behind it depends on the TLB. */
  private fetcher(pc: number): (at: number) => number {
    const { u32 } = this.mem;
    if (isMapped(pc)) {
      const phys = this.cpu.translatePeek((pc & ~0xfff) >>> 0);
      if (phys < 0 || phys >= RDRAM_SIZE) return () => -1;
      return (at) => (at >>> 12 === pc >>> 12 ? u32[(phys + (at & 0xffc)) >> 2] : -1);
    }
    const segment = (pc & 0xe0000000) >>> 0;
    return (at) => (at >= segment && at < segment + RDRAM_SIZE ? u32[(at - segment) >> 2] : -1);
  }

  /** Loops get hot before the function they are in. Compiling from the
   *  function's start avoids doing it all again when that gets hot too. A
   *  function starts behind the previous one's return, usually; if not,
   *  nothing breaks. */
  private functionStart(pc: number, fetch: (at: number) => number): number {
    for (let at = pc - 8; at > pc - LOOK_BACK * 4 && at >= 0; at -= 4) {
      const op = fetch(at);
      if (op < 0) break;
      if (op !== JR_RA) continue;
      let start = at + 8;
      while (start < pc && fetch(start) === 0) start += 4;
      const phys = this.cpu.translatePeek(start);
      return phys >= 0 && this.heat[phys >> 2] && !this.entryAt(start) ? start : pc;
    }
    return pc;
  }

  /**
   * Enter a region in the code tables, and remember which words of memory it
   * depends on.
   */
  private install(region: Region, run: () => number, roots: ReadonlySet<number>): void {
    const { u32 } = this.mem;
    const slot = this.free.pop() ?? this.slots++;
    if (slot >= this.table.length) this.table.grow(1024);
    this.table.set(slot, run);
    const words = new Uint32Array(region.code.size);
    const values = new Uint32Array(region.code.size);
    const pages = new Set<number>();
    let n = 0;
    for (const [pc, op] of region.code) {
      const phys = this.cpu.translatePeek(pc);
      words[n] = phys >> 2;
      values[n++] = op;
      if (this.uses[phys >> 2] < 255) this.uses[phys >> 2]++;
      pages.add(phys >>> 12);
    }
    const links: Compiled["links"] = [];
    for (const { pc, entry } of region.entries) {
      if (!this.addTable(pc)) continue;
      const at = this.linkAt(pc);
      if (u32[at] && !roots.has(pc)) continue; // other code covers it
      const value = (slot << ENTRY_BITS) | entry;
      u32[at] = value;
      links.push({ at, value });
    }
    const compiled: Compiled = { slot, links, words, values, pages: [...pages] };
    for (const p of pages) {
      let here = this.byPage.get(p);
      if (!here) {
        this.byPage.set(p, (here = new Set()));
        this.allowStores(p, false);
      }
      here.add(compiled);
    }
    this.stats.regions++;
    this.stats.instructions += region.code.size;
  }

  /** Make sure that there is a code table for an address. False if there
   *  is no room for another: compileQueue() then starts afresh. */
  private addTable(pc: number): boolean {
    const { u32 } = this.mem;
    const vpage = pc >>> 12;
    if (u32[(CPU_CODE_MAP >> 2) + vpage]) return true;
    const phys = this.cpu.translatePeek(pc);
    const key = tableKey(pc, phys);
    let table = this.tables.get(key);
    if (table === undefined) {
      if (this.tables.size === CODE_TABLE_COUNT) return false;
      table = CODE_TABLES + this.tables.size * CODE_TABLE_SIZE;
      this.tables.set(key, table);
    }
    u32[(CPU_CODE_MAP >> 2) + vpage] = table;
    if (isMapped(pc)) this.mapped.set(vpage, phys >>> 12);
    return true;
  }

  /** Forget everything. */
  private clear(): void {
    for (const here of [...this.byPage.values()]) for (const c of here) this.drop(c);
    this.tables.clear();
    this.covered.clear();
    this.mem.u32.fill(0, CPU_CODE_MAP >> 2, CODE_TABLES >> 2);
  }

  /**
   * The loop from one compiled function to the next. In TypeScript:
   *
   *   for (;;) {
   *     if (pc & 3) return pc;
   *     const table = u32[CODE_MAP / 4 + (pc >>> 12)];
   *     if (!table) return pc;
   *     const found = u32[(table + FR_HALF + (pc & 0xffc)) / 4];
   *     if (!found) return pc;
   *     pc = functions[found >>> 10](found & 1023);
   *     if (i32[LEFT / 4] <= 0) return pc;
   *   }
   *
   * It could be written that way, too. Being Wasm itself, it goes from one
   * function to the next without a trip through JavaScript each time.
   */
  private makeDispatcher(): (pc: number) => number {
    const f = new Func([I32], [I32]);
    const PC = 0;
    const found = f.local(I32);
    const exit = f.block();
    const next = f.loop();
    f.get(PC).i32(3).op(Op.i32_and).brIf(exit);
    f.get(PC).i32(12).op(Op.i32_shr_u).i32(2).op(Op.i32_shl).mem(Mem.i32_load, CPU_CODE_MAP).tee(found);
    f.op(Op.i32_eqz).brIf(exit);
    f.get(found).i32(0).mem(Mem.i32_load, CPU_FR_HALF).op(Op.i32_add);
    f.get(PC).i32(0xffc).op(Op.i32_and, Op.i32_add).mem(Mem.i32_load, 0).tee(found);
    f.op(Op.i32_eqz).brIf(exit);
    f.get(found).i32((1 << ENTRY_BITS) - 1).op(Op.i32_and);
    f.get(found).i32(ENTRY_BITS).op(Op.i32_shr_u).callIndirect(0).set(PC);
    f.i32(0).mem(Mem.i32_load, CPU_LEFT).i32(0).op(Op.i32_gt_s).brIf(next);
    f.end().end().get(PC);
    const module = new WebAssembly.Module(buildModule([], { run: f }, this.mem, true));
    const { exports } = new WebAssembly.Instance(module, { env: this.imports });
    return exports.run as (pc: number) => number;
  }

  // ---- called by compiled code -----------------------------------------------------

  /** A load that isn't plain RDRAM. Leaves the register's new value in
   *  CPU_VALUE; returns 1 if the interpreter should see to it. */
  private read(vaddr: number, op: number): number {
    if (vaddr & (sizeOf(op) - 1)) return 1;
    const phys = this.cpu.translatePeek(vaddr);
    if (phys < 0) return 1;
    if (phys < RDRAM_SIZE) this.remember(CPU_LOAD_MAP, vaddr, phys);
    const { bus } = this;
    const { i32 } = this.mem;
    const V = CPU_VALUE >> 2;
    switch (op) {
      case 0x20: i32[V] = (bus.read8(phys) << 24) >> 24; break; // LB
      case 0x21: i32[V] = (bus.read16(phys) << 16) >> 16; break; // LH
      case 0x24: i32[V] = bus.read8(phys); break; // LBU
      case 0x25: i32[V] = bus.read16(phys); break; // LHU
      case 0x35: case 0x37: // LDC1, LD
        i32[V + 1] = bus.read32(phys);
        i32[V] = bus.read32(phys + 4);
        return 0;
      default: i32[V] = bus.read32(phys); // LW, LWU, LWC1
    }
    i32[V + 1] = op === 0x27 ? 0 : i32[V] >> 31;
    return 0;
  }

  /** The same for stores. 2: done, but go on without compiled code: some of
   *  it is now wrong, or repeat mode is on. */
  private write(vaddr: number, op: number): number {
    if (vaddr & (sizeOf(op) - 1)) return 1;
    const phys = this.cpu.translatePeek(vaddr, true);
    if (phys < 0) return 1;
    if (phys < RDRAM_SIZE && !this.byPage.has(phys >>> 12)) this.remember(CPU_STORE_MAP, vaddr, phys);
    const { bus } = this;
    const { u32 } = this.mem;
    const V = CPU_VALUE >> 2;
    this.codeChanged = false;
    switch (op) {
      case 0x28: bus.write8(phys, u32[V]); break; // SB
      case 0x29: bus.write16(phys, u32[V]); break; // SH
      case 0x3d: case 0x3f: // SDC1, SD
        bus.write64(phys, u32[V + 1], u32[V]);
        break;
      default: bus.write32(phys, u32[V]); // SW, SWC1
    }
    return this.codeChanged || bus.repeating ? 2 : 0;
  }

  /** See the constants in cpu-code.ts. */
  private finish(info: number): void {
    const { cpu } = this;
    const { u32 } = this.mem;
    const pc = u32[CPU_PC >> 2];
    if (info & IDLE) {
      cpu.skipIfIdle(pc, info & 0xff);
      return;
    }
    const slot = (info & BAIL_SLOT) !== 0;
    cpu.resumeBlock(pc, slot ? u32[CPU_NEXT_PC >> 2] : (pc + 4) >>> 0, slot);
    u32[CPU_PC >> 2] = cpu.pc;
  }

  // ---- the maps --------------------------------------------------------------------

  /** Enter a page. An entry of 0 would mean "none", so a virtual address
   *  equal to its physical one stays on the slow path. */
  private map(map: number, vpage: number, page: number): void {
    this.mem.u32[(map >> 2) + vpage] = ((page - vpage) << 12) >>> 0;
  }

  private remember(map: number, vaddr: number, phys: number): void {
    if (!isMapped(vaddr)) return;
    this.map(map, vaddr >>> 12, phys >>> 12);
    this.mapped.set(vaddr >>> 12, phys >>> 12);
  }

  /** Let stores to an RDRAM page go directly to memory, or not. */
  private allowStores(page: number, on: boolean): void {
    const { u32 } = this.mem;
    this.bus.codePages[page] = on ? 0 : 1;
    for (const segment of [0x80000, 0xa0000]) {
      if (on) this.map(CPU_STORE_MAP, segment + page, page);
      else u32[(CPU_STORE_MAP >> 2) + segment + page] = 0;
    }
    if (on) return; // mapped pages come back by themselves
    for (const [vpage, p] of this.mapped) if (p === page) u32[(CPU_STORE_MAP >> 2) + vpage] = 0;
  }

  /** The TLB or the current address space changed. */
  tlbChanged(): void {
    const { u32 } = this.mem;
    for (const vpage of this.mapped.keys()) {
      for (const map of [CPU_LOAD_MAP, CPU_STORE_MAP, CPU_CODE_MAP]) u32[(map >> 2) + vpage] = 0;
    }
    this.mapped.clear();
  }

  // ---- changing code -----------------------------------------------------------------

  /** RDRAM was written, on a page that has compiled code. */
  private written(addr: number, length: number): void {
    const first = addr >> 2;
    const last = (addr + length - 1) >> 2;
    let used = false;
    for (let w = first; w <= last && !used; w++) used = this.uses[w] !== 0;
    if (used) this.check(addr >>> 12, (addr + length - 1) >>> 12);
  }

  /** All of memory may have changed (savestate, reset). */
  revalidate(): void {
    this.tlbChanged();
    this.check(0, RDRAM_PAGES - 1);
  }

  /** Drop whatever no longer matches memory. */
  private check(firstPage: number, lastPage: number): void {
    const { u32 } = this.mem;
    for (let p = firstPage; p <= lastPage; p++) {
      const here = this.byPage.get(p);
      if (!here) continue;
      for (const c of here) {
        if (c.words.some((w, i) => u32[w] !== c.values[i])) this.drop(c);
      }
    }
  }

  /**
   * Remove compiled code: from the code tables, so that nobody finds it, and
   * from the function table, so that the browser can free it. If the code is
   * still running, because it has just overwritten itself, it leaves right
   * after (`codeChanged`, see write()).
   */
  private drop(c: Compiled): void {
    const { u32 } = this.mem;
    this.codeChanged = true;
    this.stats.dropped++;
    for (const { at, value } of c.links) if (u32[at] === value) u32[at] = 0;
    for (const w of c.words) {
      this.heat[w] = 0;
      this.covered.delete(w);
      if (this.uses[w] < 255) this.uses[w]--;
    }
    for (const p of c.pages) {
      const here = this.byPage.get(p)!;
      here.delete(c);
      if (here.size) continue;
      this.byPage.delete(p);
      this.allowStores(p, true);
    }
    this.table.set(c.slot, null);
    this.free.push(c.slot);
  }
}

const isMapped = (vaddr: number): boolean => vaddr < 0x80000000 || vaddr >= 0xc0000000;
const tableKey = (pc: number, phys: number): string => `${pc >>> 12},${phys >>> 12}`;

/** Bytes a load or store moves, by major opcode. */
function sizeOf(op: number): number {
  switch (op) {
    case 0x20: case 0x24: case 0x28: return 1;
    case 0x21: case 0x25: case 0x29: return 2;
    case 0x35: case 0x37: case 0x3d: case 0x3f: return 8;
  }
  return 4;
}
