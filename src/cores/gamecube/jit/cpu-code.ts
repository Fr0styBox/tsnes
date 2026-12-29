/**
 * Gekko recompiler, part 1: PowerPC code → one WebAssembly function.
 *
 * It takes a few addresses that execution arrives at and translates what can
 * be reached from them without leaving the guest's function: a "region". The
 * general idea is that of the N64's (../../n64/jit/cpu-code.ts, a better
 * place to start reading). What differs, and why it is faster:
 *
 *  - Registers have 32 bits, like Wasm's i32. No widening, no narrowing.
 *  - "Is it RAM?" takes a mask and a comparison, not a table (../memory.ts).
 *  - Loads and stores don't plan for anything but RAM (see below).
 *  - Guest calls are Wasm calls. A region that calls a function waits for
 *    it to come back, its own registers still loaded where possible.
 *
 * == The price of code that never runs ==
 *
 * An address could lead to a hardware register. The obvious thing is to test
 * for that and call a function if so. That was the first version, and most of
 * the machine code it became was those calls, although they hardly ever
 * happened: a call may change every register of the host processor, so each
 * was surrounded by instructions that saved all values in use and loaded them
 * again. That cost room in the instruction cache, the scarcest resource for
 * programs as large as games, and even the common path did some of the saving.
 *
 * Now the region is left if an address isn't in RAM, and the interpreter does
 * the instruction. Leaving needs no way back, so there is nothing to keep.
 * (Compilers call this a "side exit".) It is slow, but the few instructions
 * that do access hardware give themselves away: CpuJit counts, and has them
 * compiled with a call after all. They are called "careful" here.
 *
 * There is another advantage. Behind the test, the address IS in RAM, and so
 * are its neighbors: one test does for all fields of an object.
 *
 * == Which registers to load and store ==
 *
 * Between regions, registers live in memory; inside, in locals. The guest's
 * functions are short, so loading and storing all that a function mentions
 * would cost more than its actual work. Two questions are answered first,
 * for each segment of code (that is, code without jumps in or out):
 *
 *   dirty   which registers may have changed since they were last stored?
 *           Only those are stored when leaving. Goes forwards along jumps.
 *   live    which registers are read before they are written? Only those are
 *           loaded when entering. Goes backwards. Storing counts as reading:
 *           where one path changed a register and another didn't, and both
 *           lead to the same exit, the local must hold the right value.
 *
 * This is the "data-flow analysis" of compiler textbooks. What a segment
 * reads and writes is found by translating it twice: the first time into
 * the void, only taking notes.
 */

import { rotateMask } from "../cpu/gekko";
import { encodeHigh, encodeLow } from "../cpu/cr";
import { CODE, CR, CTR, FPR, GPR, LEFT, LR, RAM, RAM_BASE, RAM_MASK, RAM_TEST, XER_CA } from "../memory";
import { F32, F64, I32, I64, type ImportedFunc, Mem, Op, Simd, V128, type ValType } from "../../n64/jit/wasm";
import { Flow } from "./flow";
import { Code, Op2, Simd2 } from "./ops";

/** What generated code can call. */
export const IMPORTS: readonly ImportedFunc[] = [
  { name: "read", params: [I32, I32], results: [I32] }, // address, size
  { name: "write", params: [I32, I32, I32], results: [] }, // address, size, value
  { name: "fres", params: [F64], results: [F64] },
  { name: "frsqrte", params: [F64], results: [F64] },
  { name: "callUntil", params: [I32, I32, I32], results: [I32] }, // jit/cpu.ts
];
const READ = 0;
const WRITE = 1;
const FRES = 2;
const FRSQRTE = 3;
const CALL_UNTIL = 4;
/** Every module starts with a region, whose signature this is. */
const REGION_TYPE = IMPORTS.length;

/**
 * A region is a function (entry, depth) → where to go on. Instructions are at
 * multiples of 4, which leaves two bits to say how:
 */
export const STOP = 1; // at a checkpoint, and the time is up
export const INTERPRET = 2; // the instruction there can't be compiled

/** Number of a function in the table, and entry, in a word of CODE. */
export const ENTRY_BITS = 10;
/** Nested guest calls, at most: a browser's stack isn't endless. */
export const MAX_DEPTH = 100;

export interface Options {
  /** Compile guest calls to Wasm calls. Otherwise: leave, and be found. */
  nested: boolean;
  /** Make sure that NaNs are the same on all processors. */
  exactNaN: boolean;
  /** Tell the browser which paths are rare. */
  hints: boolean;
  /** Leave the region if an address isn't in RAM. Otherwise: be careful
   *  everywhere. */
  sideExits: boolean;
  /** Instructions per region, roughly at most. */
  limit: number;
}

export interface Region {
  readonly func: Code;
  readonly entries: readonly { pc: number; entry: number }[];
  /** Every instruction it was made from. */
  readonly code: ReadonlyMap<number, number>;
  /** GQRs whose contents it takes for granted. */
  readonly gqrs: ReadonlySet<number>;
}

// Everything held in locals gets a number: general registers 0-31, then
const CRS = 32; //  the 8 fields of CR
const CA = 40; //   carry
const LINK = 41;
const COUNT = 42;
const FPRS = 43; // floating point registers
const ALL = FPRS + 32;

const typeOf = (r: number): ValType => (r < CRS ? I32 : r < CA ? I64 : r < FPRS ? I32 : V128);
const placeOf = (r: number): number =>
  r < CRS ? GPR + 4 * r : r < CA ? CR + 8 * (r - CRS) : r === CA ? XER_CA : r === LINK ? LR : r === COUNT ? CTR
    : FPR + 16 * (r - FPRS);

/** A set of those numbers. */
class RegSet {
  readonly bits = new Int32Array(3);
  has(r: number): boolean {
    return ((this.bits[r >> 5] >>> (r & 31)) & 1) !== 0;
  }
  add(r: number): void {
    this.bits[r >> 5] |= 1 << (r & 31);
  }
  /** Add all of `other` that isn't in `except`. True if that changed it. */
  merge(other: RegSet, except?: RegSet): boolean {
    let changed = false;
    for (let i = 0; i < 3; i++) {
      const v = this.bits[i] | (except ? other.bits[i] & ~except.bits[i] : other.bits[i]);
      if (v !== this.bits[i]) changed = true;
      this.bits[i] = v;
    }
    return changed;
  }
  forEach(f: (r: number) => void): void {
    for (let r = 0; r < ALL; r++) if (this.has(r)) f(r);
  }
}

/** How a segment ends. */
const enum End {
  /** It runs into the next one. */
  Fall,
  Branch,
  Call,
  /** Through LR or CTR; and the same as a call. */
  Register,
  CallRegister,
  /** With an instruction for the interpreter. */
  Interpret,
}

interface Segment {
  readonly pc: number;
  readonly ops: number[];
  readonly end: End;
  /** Where a jump leads, and what comes behind this segment. */
  readonly target: number;
  readonly after: number;
  /** The jump is conditional. */
  readonly conditional: boolean;
}

function endOf(op: number): End {
  const x = (op >>> 1) & 0x3ff;
  switch (op >>> 26) {
    // Calls that are also conditional don't occur in practice.
    case 16: return op & 1 ? End.Interpret : End.Branch;
    case 18: return op & 1 ? End.Call : End.Branch;
    case 19:
      if (x !== 16 && x !== 528) break;
      if (op & 1) return isAlways(op) ? End.CallRegister : End.Interpret;
      return End.Register;
  }
  return isNative(op) ? End.Fall : End.Interpret;
}

/** BO says: neither a condition nor CTR. */
const isAlways = (op: number): boolean => op >>> 26 === 18 || (op & 0x02800000) === 0x02800000;

const NATIVE_31 = new Set([
  0, 32, 8, 10, 136, 138, 200, 202, 232, 234, 40, 266, 104, 75, 11, 235, 491, 459, // compare, arithmetic
  24, 536, 792, 824, 26, 28, 60, 124, 284, 316, 412, 444, 476, 922, 954, // logic
  54, 86, 246, 278, 470, 598, 854, // cache: nothing to do
]);
const NATIVE_4 = new Set([0, 32, 64, 96, 72, 40, 136, 264, 528, 560, 592, 624]);
const NATIVE_63 = new Set([0, 32, 12, 14, 15, 72, 40, 136, 264]);

export function isNative(op: number): boolean {
  const major = op >>> 26;
  const x = (op >>> 1) & 0x3ff;
  const low = x & 31;
  switch (major) {
    case 4:
      return NATIVE_4.has(x) || (low >= 10 && low <= 15) || low === 18 || low === 20 || low === 21 || low >= 23 ||
        low === 6 || low === 7;
    case 19: return (x >= 33 && x <= 449 && x !== 150) || x === 0;
    case 31:
      if (low === 23) return x >> 5 < 24;
      if (x === 339 || x === 467) { // mfspr, mtspr
        const n = (op >>> 16) & 31;
        return ((op >>> 11) & 31) === 0 && (n === 8 || n === 9);
      }
      return NATIVE_31.has(x);
    case 59: return low === 18 || low === 20 || low === 21 || low === 24 || low === 25 || low >= 28;
    case 63: return NATIVE_63.has(x) || low === 18 || low === 20 || low === 21 || low === 23 || low >= 25 && low !== 27;
  }
  return (major >= 7 && major <= 15 && major !== 9) || major === 20 || major === 21 || (major >= 23 && major <= 29) ||
    (major >= 32 && major <= 57) || major === 60 || major === 61;
}

const targetOf = (op: number, pc: number): number => {
  const offset = op >>> 26 === 18 ? ((op << 6) >> 6) & ~3 : ((op << 16) >> 16) & ~3;
  return (op & 2 ? offset : pc + offset) >>> 0;
};

/**
 * Compile what can be reached from `roots`. `fetch` returns the instruction
 * at an address, or -1 if there is none. `gqr` reads a quantization register.
 * `careful` says if the instruction at an address is known to use hardware.
 */
export function compileRegion(
  roots: readonly number[],
  fetch: (pc: number) => number,
  gqr: (n: number) => number,
  options: Options,
  careful: (pc: number) => boolean = () => false,
): Region | null {
  const code = new Map<number, number>();
  const labels = new Set<number>();
  const outside = new Set<number>(roots);
  const work = [...roots].reverse();
  while (work.length) {
    const start = work.pop()!;
    if (labels.has(start) || fetch(start) < 0 || (code.size >= options.limit && !roots.includes(start))) continue;
    labels.add(start);
    for (let pc = start; ; pc += 4) {
      const op = fetch(pc);
      if (op < 0 || (pc !== start && labels.has(pc))) break;
      code.set(pc, op);
      const end = endOf(op);
      if (end === End.Fall) continue;
      const after = pc + 4;
      if (end === End.Call || end === End.CallRegister || end === End.Interpret) {
        work.push(after);
        outside.add(after);
        break;
      }
      if (!isAlways(op)) work.push(after);
      if (end === End.Branch) {
        const target = targetOf(op, pc);
        work.push(target);
        // When time runs out in a loop, this is where it goes on later.
        if (target <= pc) outside.add(target);
      }
      break;
    }
  }
  if (labels.size === 0) return null;

  const segments = [...labels].sort((a, b) => a - b).map((start): Segment => {
    const ops: number[] = [];
    for (let pc = start; ; pc += 4) {
      const op = code.get(pc);
      if (op === undefined || (pc !== start && labels.has(pc))) {
        return { pc: start, ops, end: End.Fall, target: pc, after: pc, conditional: false };
      }
      ops.push(op);
      const end = endOf(op);
      if (end === End.Fall) continue;
      const target = end === End.Branch || end === End.Call ? targetOf(op, pc) : 0;
      return { pc: start, ops, end, target, after: pc + 4, conditional: end !== End.Interpret && !isAlways(op) };
    }
  });
  const compiler = new RegionCompiler(segments, roots[0], outside, gqr, options, careful);
  const func = compiler.compile();
  return { func, entries: compiler.entries(), code, gqrs: compiler.gqrs };
}

type Emit = () => void;

const encoded = (v: number): bigint => (BigInt(encodeHigh(v) >>> 0) << 32n) | BigInt(encodeLow(v));
const NAN_LANES = [0, 0, 0, 0x7ff8, 0, 0, 0, 0x7ff8];

/** A compare whose operands are still around: a branch can do it over, in
 *  one instruction, instead of looking at the condition register. */
interface Compare {
  readonly type: "signed" | "unsigned" | "float";
  readonly a: Emit;
  readonly b: Emit;
  /** General registers it depends on. */
  readonly regs: readonly number[];
}

class RegionCompiler {
  private f = new Code([I32, I32], [I32]);
  private readonly entry = 0;
  private readonly depth = 1;
  private readonly left = this.f.local(I32);
  private readonly addr = this.f.local(I32);
  private readonly place = this.f.local(I32); // the same, in RAM
  private readonly t = this.f.local(I32);
  private readonly u = this.f.local(I32);
  private readonly w = this.f.local(I64);
  private readonly d = this.f.local(F64);
  private readonly x = this.f.local(F64); // operands of the last fcmp
  private readonly y = this.f.local(F64);
  private readonly v = this.f.local(V128);
  private readonly nan = this.f.local(V128);
  private readonly main = this.f;

  private readonly locals = new Int32Array(ALL).fill(-1);
  private readonly index = new Map<number, number>();
  private flow!: Flow;
  readonly gqrs = new Set<number>();

  /** Per segment: read before written; written; and the results. */
  private readonly reads: RegSet[] = [];
  private readonly writes: RegSet[] = [];
  private readonly dirty: RegSet[] = []; // at the end
  private readonly live: RegSet[] = []; //  at the start
  private readonly dirtyIn: RegSet[] = []; // at the start
  /** What had been written before the first side exit, if there is one. */
  private readonly beforeExit: (RegSet | null)[] = [];
  /** The segment being noted down or written. */
  private noting: { reads: RegSet; writes: RegSet; beforeExit: RegSet | null } | null = null;
  private i = 0;

  /** Known while translating a segment: registers with constants, and what
   *  was last compared into each condition field. */
  private readonly known = new Map<number, number>();
  private readonly compares = new Map<number, Compare>();

  /** The instruction being translated: its address, how many came before it
   *  in this segment, and what those have written. */
  private at = 0;
  private spent = 0;
  private written = new RegSet();
  /** For a load or store: the register that has the base address, or -1, and
   *  the constant added to it. */
  private baseReg = -1;
  private baseOffset = 0;
  /** Registers known to point into RAM, and at a multiple of what. Where in
   *  linear memory that is, is in a local for each, `places`. */
  private bases = new Map<number, number>();
  private readonly places = new Map<number, number>();
  /** `bases` at the end of each segment, and which segment can take over
   *  those of which other. */
  private readonly basesAtEnd: Map<number, number>[] = [];
  private inherits: number[] = [];

  constructor(
    private readonly segments: readonly Segment[],
    private readonly root: number,
    private readonly outside: ReadonlySet<number>,
    private readonly gqr: (n: number) => number,
    private readonly options: Options,
    private readonly careful: (pc: number) => boolean,
  ) {
    segments.forEach((s, i) => this.index.set(s.pc, i));
  }

  entries(): { pc: number; entry: number }[] {
    return this.segments.flatMap(({ pc }, i) => (this.outside.has(pc) ? [{ pc, entry: this.flow.numbers.get(i)! }] : []));
  }

  // ---- the plan --------------------------------------------------------------------

  /** Jumps inside the region, without calls. */
  private jumps(s: Segment): number[] {
    const out: number[] = [];
    const add = (pc: number): void => {
      const j = this.index.get(pc);
      if (j !== undefined) out.push(j);
    };
    if (s.end === End.Fall || s.end === End.Branch) add(s.target);
    if (s.conditional) add(s.after);
    return out;
  }

  /** Where a call comes back to. */
  private returnsTo(s: Segment): number | undefined {
    const calls = s.end === End.Call || s.end === End.CallRegister;
    return calls && this.options.nested ? this.index.get(s.after) : undefined;
  }

  private analyse(jumps: number[][]): void {
    const { segments } = this;
    const n = segments.length;
    for (let i = 0; i < n; i++) {
      this.noting = { reads: new RegSet(), writes: new RegSet(), beforeExit: null };
      this.f = new Code([], []);
      this.segment(i);
      this.reads.push(this.noting.reads);
      this.writes.push(this.noting.writes);
      this.beforeExit.push(this.noting.beforeExit);
      this.dirtyIn.push(new RegSet());
      this.dirty.push(new RegSet());
      this.live.push(new RegSet());
      this.dirty[i].merge(this.writes[i]);
    }
    this.noting = null;
    this.f = this.main;
    for (let again = true; again; ) {
      again = false;
      for (let i = 0; i < n; i++) for (const j of jumps[i]) if (this.dirty[j].merge(this.dirty[i])) again = true;
    }
    // A segment stores what is dirty unless all its jumps stay inside, and
    // even then if one goes backwards, as the time may be up.
    jumps.forEach((to, i) => to.forEach((j) => this.dirtyIn[j].merge(this.dirty[i])));
    const stores = segments.map((s, i) => {
      const inside = (pc: number): boolean => this.index.has(pc);
      if (s.end === End.Fall) return !inside(s.target);
      if (s.end !== End.Branch) return true;
      return !inside(s.target) || s.target < s.after || (s.conditional && !inside(s.after)) || jumps[i].length === 0;
    });
    for (let i = 0; i < n; i++) {
      this.live[i].merge(this.reads[i]);
      // A side exit stores what is dirty at that point.
      const before = this.beforeExit[i];
      if (before) this.live[i].merge(this.dirtyIn[i], before);
    }
    for (let again = true; again; ) {
      again = false;
      for (let i = n - 1; i >= 0; i--) {
        if (stores[i] && this.live[i].merge(this.dirty[i], this.writes[i])) again = true;
        for (const j of jumps[i]) if (this.live[i].merge(this.live[j], this.writes[i])) again = true;
      }
    }
  }

  compile(): Code {
    const { segments } = this;
    const jumps = segments.map((s) => this.jumps(s));
    // If there is only one way to get to a segment, everything known about
    // addresses at the end of the one before is still true.
    const from = segments.map((): number[] => []);
    jumps.forEach((to, i) => to.forEach((j) => from[j].push(i)));
    this.inherits = segments.map((s, i) => (from[i].length === 1 && from[i][0] < i && !this.outside.has(s.pc) ? from[i][0] : -1));
    this.analyse(jumps);
    const all = segments.map((s, i) => {
      const back = this.returnsTo(s);
      return back === undefined ? jumps[i] : [...jumps[i], back];
    });
    const ways = new Set([...this.outside].map((pc) => this.index.get(pc)).filter((i) => i !== undefined));
    this.flow = new Flow(all, ways);
    const { f } = this;

    // Most of the time it is entered at the top. The other entrances are for
    // coming back after an interruption, and share one list of registers.
    const top = this.index.get(this.root)!;
    const rest = new RegSet();
    for (const i of ways) if (i !== top) rest.merge(this.live[i]);
    f.i32(0).mem(Mem.i32_load, LEFT).set(this.left);
    if (this.options.exactNaN) f.v128(NAN_LANES).set(this.nan);
    if (ways.size > 1) {
      f.get(this.entry).i32(this.flow.numbers.get(top)!).op(Op.i32_eq).if_();
      this.load(this.live[top]);
      f.else_();
      this.load(rest);
      f.end();
    } else this.load(this.live[top]);
    this.flow.write(f, this.entry, (i) => this.segment(i));
    f.op(Op.unreachable);
    return f;
  }

  // ---- registers -------------------------------------------------------------------

  private local(r: number): number {
    if (this.locals[r] < 0) this.locals[r] = this.main.local(typeOf(r));
    return this.locals[r];
  }

  private load(set: RegSet): void {
    const { f } = this;
    set.forEach((r) => {
      f.i32(0);
      const type = typeOf(r);
      if (type === V128) f.vmem(Simd.v128_load, 4, placeOf(r));
      else f.mem(type === I64 ? Mem.i64_load : Mem.i32_load, placeOf(r));
      f.set(this.local(r));
    });
  }

  private store(set: RegSet): void {
    const { f } = this;
    set.forEach((r) => {
      f.i32(0).get(this.local(r));
      const type = typeOf(r);
      if (type === V128) f.vmem(Simd.v128_store, 4, placeOf(r));
      else f.mem(type === I64 ? Mem.i64_store : Mem.i32_store, placeOf(r));
    });
  }

  /** Push what a register holds. */
  private get(r: number): void {
    if (this.noting && !this.noting.writes.has(r)) this.noting.reads.add(r);
    const constant = this.known.get(r);
    if (constant !== undefined) this.f.i32(constant);
    else this.f.get(this.local(r));
  }

  /** Pop into a register. */
  private set(r: number): void {
    this.noting?.writes.add(r);
    this.written.add(r);
    this.bases.delete(r);
    this.known.delete(r);
    if (r < CRS) {
      for (const [field, c] of this.compares) if (c.regs.includes(r)) this.compares.delete(field);
    } else if (r < CA) this.compares.delete(r - CRS);
    this.f.set(this.local(r));
  }

  private constant(r: number, v: number): void {
    this.f.i32(v);
    this.set(r);
    this.known.set(r, v | 0);
  }

  /** Push register A of an address or addi, where 0 means zero. */
  private base(a: number): void {
    if (a) this.get(a);
    else this.f.i32(0);
  }

  // ---- leaving, and going elsewhere ---------------------------------------------------

  /** Return from the region. `pc` pushes the address, with flags. */
  private leave(pc: Emit): void {
    const { f } = this;
    if (!this.noting) this.store(this.dirty[this.i]);
    f.i32(0).get(this.left).mem(Mem.i32_store, LEFT);
    pc();
    f.op(Op.return_);
  }

  /** Add the STOP flag if the time is up. */
  private orStop(): void {
    this.f.get(this.left).i32(0).op(Op.i32_le_s, Op.i32_or);
  }

  /** Go to an address, by a jump that is at the end of the segment. */
  private jump(target: number, behind: boolean): void {
    const { f } = this;
    const j = this.index.get(target);
    const s = this.segments[this.i];
    const back = s.end === End.Branch && target < s.after && target === s.target;
    if (j === undefined) {
      this.leave(() => {
        f.i32(target);
        if (back) this.orStop();
      });
      return;
    }
    if (back) {
      f.get(this.left).i32(0).op(Op.i32_le_s).unlikely().if_();
      this.leave(() => f.i32(target | STOP));
      f.end();
    }
    if (!this.noting) this.flow.goto(f, this.entry, j, behind && j === this.i + 1);
  }

  /**
   * A guest call. The dispatcher in jit/cpu.ts could take us there and back,
   * but this way the host processor sees a call and a return, and predicts
   * both. If the callee doesn't come straight back, because it isn't compiled
   * or the time is up, it doesn't matter: all state is in memory, so
   * we return too, and the region is entered again in the middle later.
   */
  private call(target: Emit, constant: number | null, after: number): void {
    const { f, t, u } = this;
    const back = this.returnsTo(this.segments[this.i]);
    if (back === undefined) {
      this.leave(() => {
        target();
        this.orStop();
      });
      return;
    }
    if (this.noting) return;
    target();
    f.set(t);
    this.store(this.dirty[this.i]);
    f.i32(0).get(this.left).mem(Mem.i32_store, LEFT);
    // Out of time, or too deep?
    f.get(this.left).i32(0).op(Op.i32_le_s).unlikely().if_();
    f.get(t).i32(STOP).op(Op.i32_or, Op.return_).end();
    f.get(this.depth).i32(MAX_DEPTH).op(Op.i32_ge_s).unlikely().if_();
    f.get(t).op(Op.return_).end();
    if (constant !== null) f.i32(constant & RAM_MASK);
    else f.get(t).i32(RAM_MASK).op(Op.i32_and);
    f.mem(Mem.i32_load, CODE).tee(u).op(Op.i32_eqz).unlikely().if_();
    f.get(t).op(Op.return_).end();
    f.get(u).i32((1 << ENTRY_BITS) - 1).op(Op.i32_and).get(this.depth).i32(1).op(Op.i32_add);
    f.get(u).i32(ENTRY_BITS).op(Op.i32_shr_u).callIndirect(REGION_TYPE).tee(t);
    f.i32(after | 0).op(Op.i32_ne).unlikely().if_();
    // Perhaps it went on to another function that will return here.
    f.get(t).i32(after | 0).get(this.depth).call(CALL_UNTIL).tee(t);
    f.i32(after | 0).op(Op.i32_ne).unlikely().if_();
    f.get(t).op(Op.return_).end();
    f.end();
    f.i32(0).mem(Mem.i32_load, LEFT).set(this.left);
    this.load(this.live[back]);
    this.flow.goto(f, this.entry, back, back === this.i + 1);
  }

  private segment(i: number): void {
    const { f } = this;
    const s = this.segments[i];
    this.i = i;
    this.known.clear();
    this.compares.clear();
    const n = s.ops.length;
    const plain = s.end === End.Fall ? n : n - 1;
    this.written = new RegSet();
    this.bases = new Map(this.inherits[i] >= 0 ? this.basesAtEnd[this.inherits[i]] : []);
    for (let k = 0; k < plain; k++) {
      this.at = s.pc + 4 * k;
      this.spent = k;
      this.instruction(s.ops[k]);
    }
    this.basesAtEnd[i] = this.bases;
    // The interpreter counts the instruction it does.
    const time = s.end === End.Interpret ? n - 1 : n;
    if (time) f.get(this.left).i32(time).op(Op.i32_sub).set(this.left);
    const op = s.ops[n - 1];
    switch (s.end) {
      case End.Interpret: this.leave(() => f.i32((s.after - 4) | INTERPRET)); return;
      case End.Fall: this.jump(s.target, true); return;
      case End.Call:
        this.constant(LINK, s.after);
        this.call(() => f.i32(s.target), s.target, s.after);
        return;
      case End.CallRegister: {
        const from = ((op >>> 1) & 0x3ff) === 16 ? LINK : COUNT;
        // Through the stack, as LR may be both the target and what we set.
        this.get(from);
        f.i32(~3).op(Op.i32_and).set(this.addr);
        this.constant(LINK, s.after);
        this.call(() => f.get(this.addr), null, s.after);
        return;
      }
      case End.Branch:
        if (s.conditional) {
          this.condition(op);
          f.if_();
          this.jump(s.target, false);
          f.end();
          this.jump(s.after, true);
        } else this.jump(s.target, true);
        return;
      case End.Register: {
        const from = ((op >>> 1) & 0x3ff) === 16 ? LINK : COUNT;
        const go = (): void => this.leave(() => {
          this.get(from);
          f.i32(~3).op(Op.i32_and);
          this.orStop();
        });
        if (s.conditional) {
          this.condition(op);
          f.if_();
          go();
          f.end();
          this.jump(s.after, true);
        } else go();
      }
    }
  }

  // ---- conditions ------------------------------------------------------------------

  /** Push the condition of a branch. See Gekko.condition(). */
  private condition(op: number): void {
    const { f } = this;
    const bo = (op >>> 21) & 31;
    if (!(bo & 4)) {
      this.get(COUNT);
      f.i32(1).op(Op.i32_sub).tee(this.t);
      this.set(COUNT);
      f.get(this.t).op(Op.i32_eqz);
      if (!(bo & 2)) f.op(Op.i32_eqz);
    }
    if (!(bo & 16)) {
      this.bit((op >>> 16) & 31);
      if (!(bo & 8)) f.op(Op.i32_eqz);
      if (!(bo & 4)) f.op(Op.i32_and);
    }
  }

  /** Push one bit of the condition register, as 0 or 1. */
  private bit(n: number): void {
    const { f } = this;
    const field = n >> 2;
    const which = n & 3;
    const c = this.compares.get(field);
    if (c) {
      if (which === 3) {
        if (c.type !== "float") f.i32(0); // see CpuJit.run() about XER.SO
        else {
          c.a();
          c.a();
          f.op(Op.f64_ne);
          c.b();
          c.b();
          f.op(Op.f64_ne, Op.i32_or);
        }
        return;
      }
      c.a();
      c.b();
      const ops = c.type === "signed" ? [Op.i32_lt_s, Op.i32_gt_s, Op.i32_eq]
        : c.type === "unsigned" ? [Op.i32_lt_u, Op.i32_gt_u, Op.i32_eq] : [Op.f64_lt, Op2.f64_gt, Op.f64_eq];
      f.op(ops[which]);
      return;
    }
    // From the 64-bit form: see ../cpu/cr.ts.
    this.get(CRS + field);
    switch (which) {
      case 0: f.i64(62).op(Op.i64_shr_u, Op.i32_wrap_i64).i32(1).op(Op.i32_and); return;
      case 1: f.i64(0).op(Op.i64_gt_s); return;
      case 2: f.op(Op.i32_wrap_i64, Op.i32_eqz); return;
      case 3:
        f.i64(61).op(Op.i64_shr_u, Op.i32_wrap_i64).tee(this.u).get(this.u).i32(1).op(Op.i32_shr_u, Op.i32_xor);
        f.i32(1).op(Op.i32_and);
    }
  }

  /** Replace a bit of the condition register by `value`. */
  private setBit(n: number, value: Emit): void {
    const { f, w } = this;
    const field = n >> 2;
    value();
    f.set(this.t);
    const now = (which: number): void => {
      if ((n & 3) === which) f.get(this.t);
      else this.bit(4 * field + which);
      f.op(Op.i64_extend_i32_u);
    };
    // Put together a number that has these four properties.
    now(2);
    f.i64(1).op(Op.i64_xor);
    now(1);
    f.op(Op.i64_eqz, Op.i64_extend_i32_u).i64(63).op(Op.i64_shl, Op.i64_or);
    now(0);
    f.tee(w).i64(62).op(Op.i64_shl, Op.i64_or);
    now(3);
    f.get(w).op(Op.i64_xor).i64(61).op(Op.i64_shl, Op.i64_or);
    f.i64(1n << 40n).op(Op.i64_or);
    this.set(CRS + field);
  }

  private compare(field: number, type: "signed" | "unsigned", a: Emit, b: Emit, regs: number[]): void {
    const { f } = this;
    // The branch won't need this, as a rule. If nobody else does, the
    // browser's compiler leaves it out.
    const widen = type === "signed" ? Op.i64_extend_i32_s : Op.i64_extend_i32_u;
    a();
    f.op(widen);
    b();
    f.op(widen, Op.i64_sub);
    this.set(CRS + field);
    this.compares.set(field, { type, a, b, regs });
  }

  /** What instructions with a dot do: compare the result with zero. */
  private record(r: number): void {
    this.get(r);
    this.f.op(Op.i64_extend_i32_s);
    this.set(CRS);
    this.compares.set(0, { type: "signed", a: () => this.get(r), b: () => this.f.i32(0), regs: [r] });
  }

  private compareFloat(field: number, a: Emit, b: Emit): void {
    const { f, x, y } = this;
    for (const [i, c] of this.compares) if (c.type === "float") this.compares.delete(i); // x and y are reused
    a();
    f.set(x);
    b();
    f.set(y);
    f.i64(encoded(8)).i64(encoded(4)).i64(encoded(2)).i64(encoded(1));
    f.get(x).get(y).op(Op.f64_eq, Op.select);
    f.get(x).get(y).op(Op2.f64_gt, Op.select);
    f.get(x).get(y).op(Op.f64_lt, Op.select);
    this.set(CRS + field);
    this.compares.set(field, { type: "float", a: () => f.get(x), b: () => f.get(y), regs: [] });
  }

  // ---- memory ----------------------------------------------------------------------

  /** Side exit: pops a condition, and if it's true, this instruction and
   *  what follows are the interpreter's. */
  private exitIf(): void {
    const { f } = this;
    if (this.noting) {
      if (!this.noting.beforeExit) {
        this.noting.beforeExit = new RegSet();
        this.noting.beforeExit.merge(this.noting.writes);
      }
      return;
    }
    f.unlikely().if_();
    const dirty = new RegSet();
    dirty.merge(this.dirtyIn[this.i]);
    dirty.merge(this.written);
    this.store(dirty);
    f.i32(0).get(this.left);
    if (this.spent) f.i32(this.spent).op(Op.i32_sub);
    f.mem(Mem.i32_store, LEFT);
    f.i32(this.at | INTERPRET).op(Op.return_).end();
  }

  /** Leave if this address isn't in RAM? Otherwise, be careful. */
  private sideExits(): boolean {
    return this.options.sideExits && !this.careful(this.at);
  }

  /** The local for where register `a` points to. */
  private placeOfBase(a: number): number {
    let p = this.places.get(a);
    if (p === undefined) this.places.set(a, (p = this.main.local(I32)));
    return p;
  }

  /**
   * Push an address in linear memory, having made sure that it is in RAM and
   * a multiple of `size`. Returns a constant to add to it: loads and stores
   * have room for one, so it costs nothing. `flip` finds the right part of a
   * word (../memory.ts, "Byte order"), and `extra` is added to the address.
   *
   * What is tested is the register, not the sum. The constant is less than
   * 32 KB, so from a pointer into RAM it can't lead anywhere but RAM, or
   * past the end of it, where the real machine has nothing at all. In front
   * of RAM is something else, so negative constants get a test of their own.
   */
  private inRam(size: number, flip: number, extra: number): number {
    const { f } = this;
    const { baseReg: a } = this;
    const o = this.baseOffset + extra;
    if (a > 0 && o >= 0 && o % size === 0) {
      const p = this.placeOfBase(a);
      const known = this.bases.get(a) ?? 0;
      if (known < size) {
        this.get(a);
        f.i32(RAM_BASE).op(Op.i32_xor).tee(p).i32(RAM_TEST | (size - 1)).op(Op.i32_and);
        this.exitIf();
        f.get(p).i32(RAM).op(Op.i32_add).set(p);
        this.bases.set(a, size);
      }
      f.get(p);
      // From an aligned base, which byte of its word it is is known now.
      if (!flip || known >= 4) {
        return o ^ flip;
      }
      if (o) f.i32(o).op(Op.i32_add);
      f.i32(flip).op(Op.i32_xor);
      return 0;
    }
    f.get(this.addr).i32(RAM_BASE).op(Op.i32_xor).tee(this.place).i32(RAM_TEST | (size - 1)).op(Op.i32_and);
    this.exitIf();
    f.get(this.place);
    if (extra) f.i32(extra).op(Op.i32_add);
    if (flip) f.i32(flip).op(Op.i32_xor);
    return RAM;
  }

  /**
   * A load or store at `addr`. `fast` is for RAM: it finds an address on the
   * stack and is given a constant to go with it. `slow` calls TypeScript, and
   * only careful instructions have it. Both leave a `type`, if given.
   */
  private access(
    size: number, type: ValType | undefined, fast: (offset: number) => void, slow: Emit, flip = 0, extra = 0,
  ): void {
    const { f, addr } = this;
    if (this.sideExits()) {
      fast(this.inRam(size, flip, extra));
      return;
    }
    f.get(addr).i32(RAM_BASE).op(Op.i32_xor).tee(this.place).i32(RAM_TEST | (size - 1)).op(Op.i32_and);
    f.unlikely().if_(type);
    slow();
    f.else_();
    f.get(this.place);
    if (extra) f.i32(extra).op(Op.i32_add);
    if (flip) f.i32(flip).op(Op.i32_xor);
    fast(RAM);
    f.end();
  }

  private slowRead(size: number, offset = 0): void {
    const { f } = this;
    f.get(this.addr);
    if (offset) f.i32(offset).op(Op.i32_add);
    f.i32(size).call(READ);
  }
  private slowWrite(size: number, value: Emit, offset = 0): void {
    const { f } = this;
    f.get(this.addr);
    if (offset) f.i32(offset).op(Op.i32_add);
    f.i32(size);
    value();
    f.call(WRITE);
  }

  /** Numbered like Gekko.loadStore(). The address is in `addr`. */
  private loadStore(kind: number, d: number): void {
    const { f } = this;
    const F = FPRS + d;
    switch (kind) {
      case 0: this.access(4, I32, (at) => f.mem(Mem.i32_load, at), () => this.slowRead(4)); this.set(d); return;
      case 1: this.access(1, I32, (at) => f.mem(Mem.i32_load8_u, at), () => this.slowRead(1), 3); this.set(d); return;
      case 2: this.access(4, undefined, (at) => { this.get(d); f.mem(Mem.i32_store, at); }, () => this.slowWrite(4, () => this.get(d))); return;
      case 3: this.access(1, undefined, (at) => { this.get(d); f.mem(Mem.i32_store8, at); }, () => this.slowWrite(1, () => this.get(d)), 3); return;
      case 4: this.access(2, I32, (at) => f.mem(Mem.i32_load16_u, at), () => this.slowRead(2), 2); this.set(d); return;
      case 5:
        this.access(2, I32, (at) => f.mem(Mem.i32_load16_s, at), () => { this.slowRead(2); f.op(Op2.i32_extend16_s); }, 2);
        this.set(d);
        return;
      case 6: this.access(2, undefined, (at) => { this.get(d); f.mem(Mem.i32_store16, at); }, () => this.slowWrite(2, () => this.get(d)), 2); return;
      case 8: // lfs
        this.access(4, F32, (at) => f.mem(Mem.f32_load, at), () => { this.slowRead(4); f.op(Op.f32_reinterpret_i32); });
        f.op(Op.f64_promote_f32);
        this.sane();
        f.simd(Simd2.f64x2_splat);
        this.set(F);
        return;
      case 9: // lfd: the first word is the upper half
        this.get(F);
        this.access(4, I64, (at) => f.mem(Mem.i64_load, at).i64(32).op(Op.i64_rotl), () => {
          this.slowRead(4);
          f.op(Op.i64_extend_i32_u).i64(32).op(Op.i64_shl);
          this.slowRead(4, 4);
          f.op(Op.i64_extend_i32_u, Op.i64_or);
        });
        f.op(Op.f64_reinterpret_i64).lane(Simd2.f64x2_replace_lane, 0);
        this.set(F);
        return;
      case 10: { // stfs
        this.half(F, 0);
        this.saneSingle();
        f.op(Op.i32_reinterpret_f32).set(this.t);
        this.access(4, undefined, (at) => f.get(this.t).mem(Mem.i32_store, at), () => this.slowWrite(4, () => f.get(this.t)));
        return;
      }
      case 11: // stfd
        this.half(F, 0);
        f.op(Op.i64_reinterpret_f64).set(this.w);
        this.access(4, undefined, (at) => f.get(this.w).i64(32).op(Op.i64_rotl).mem(Mem.i64_store, at), () => {
          this.slowWrite(4, () => f.get(this.w).i64(32).op(Op.i64_shr_u, Op.i32_wrap_i64));
          this.slowWrite(4, () => f.get(this.w).op(Op.i32_wrap_i64), 4);
        });
    }
  }

  /** lmw, stmw: all registers from D up. */
  private multiple(d: number, isStore: boolean): void {
    const { f } = this;
    const each = (body: (r: number, offset: number) => void): void => {
      for (let r = d; r < 32; r++) body(r, 4 * (r - d));
    };
    if (this.sideExits()) {
      const at = this.inRam(4, 0, 0);
      f.set(this.place);
      each((r, offset) => {
        f.get(this.place);
        if (isStore) {
          this.get(r);
          f.mem(Mem.i32_store, at + offset);
        } else {
          f.mem(Mem.i32_load, at + offset);
          this.set(r);
        }
      });
      return;
    }
    f.get(this.addr).i32(RAM_BASE).op(Op.i32_xor).tee(this.place).i32(RAM_TEST | 3).op(Op.i32_and);
    f.unlikely().if_();
    each((r, offset) => {
      if (isStore) this.slowWrite(4, () => this.get(r), offset);
      else {
        this.slowRead(4, offset);
        this.set(r);
      }
    });
    f.else_();
    each((r, offset) => {
      f.get(this.place);
      if (isStore) {
        this.get(r);
        f.mem(Mem.i32_store, RAM + offset);
      } else {
        f.mem(Mem.i32_load, RAM + offset);
        this.set(r);
      }
    });
    f.end();
  }

  /**
   * psq_l and psq_st. The number format is in a register, which programs set
   * up once and leave alone. So the code is made for what is in there now.
   * If it changes, CpuJit throws this region away.
   */
  private quantized(isStore: boolean, d: number, gqr: number, one: boolean): void {
    const { f } = this;
    this.gqrs.add(gqr);
    const format = isStore ? this.gqr(gqr) : this.gqr(gqr) >>> 16;
    const type = format & 7;
    const power = (((format >>> 8) & 0x3f) << 26) >> 26;
    const scale = 2 ** (isStore ? power : -power);
    const F = FPRS + d;
    if (type < 4) {
      if (isStore) {
        this.get(F);
        f.simd(Simd2.f32x4_demote_f64x2_zero);
        this.saneSingles();
        f.set(this.v);
        const word = (lane: number): void => {
          f.get(this.v).lane(Simd.i32x4_extract_lane, lane);
        };
        this.access(4, undefined, (at) => {
          if (one) {
            word(0);
            f.mem(Mem.i32_store, at);
          } else f.get(this.v).vmem(Simd.v128_store64_lane, 2, at).byte(0);
        }, () => {
          this.slowWrite(4, () => word(0));
          if (!one) this.slowWrite(4, () => word(1), 4);
        });
        return;
      }
      this.access(4, V128, (at) => f.vmem(one ? 0x5c : Simd.v128_load64_zero, 2, at), () => {
        this.slowRead(4);
        f.simd(Simd.i32x4_splat);
        if (!one) {
          this.slowRead(4, 4);
          f.lane(Simd.i32x4_replace_lane, 1);
        }
      });
      f.simd(Simd2.f64x2_promote_low_f32x4);
      this.saneVector();
      if (one) f.double(1).lane(Simd2.f64x2_replace_lane, 1);
      this.set(F);
      return;
    }
    // Integers of 8 or 16 bits, unsigned (4, 5) or signed (6, 7).
    const size = type & 1 ? 2 : 1;
    const flip = size === 1 ? 3 : 2;
    if (isStore) {
      const [low, high] = [[0, 255], [0, 65535], [-128, 127], [-32768, 32767]][type - 4];
      for (const lane of one ? [0] : [0, 1]) {
        this.half(F, lane);
        f.op(Op.f32_demote_f64, Op.f64_promote_f32).double(scale).op(Op.f64_mul);
        f.double(low).op(0xa5).double(high).op(0xa4).truncToI32(true).set(this.t); // f64.max, f64.min
        this.access(size, undefined, (at) => f.get(this.t).mem(size === 1 ? Mem.i32_store8 : Mem.i32_store16, at),
          () => this.slowWrite(size, () => f.get(this.t), lane * size), flip, lane * size);
      }
      return;
    }
    const code = [Mem.i32_load8_u, Mem.i32_load16_u, Mem.i32_load8_s, Mem.i32_load16_s][type - 4];
    const extend = [0, 0, Op2.i32_extend8_s, Op2.i32_extend16_s][type - 4];
    for (const lane of one ? [0] : [0, 1]) {
      if (lane) f.get(this.v);
      this.access(size, I32, (at) => f.mem(code, at), () => {
        this.slowRead(size, lane * size);
        if (extend) f.op(extend);
      }, flip, lane * size);
      f.op(Op.f64_convert_i32_s).double(scale).op(Op.f64_mul);
      if (lane) f.lane(Simd2.f64x2_replace_lane, 1);
      else f.simd(Simd2.f64x2_splat);
      f.set(this.v);
    }
    f.get(this.v);
    if (one) f.double(1).lane(Simd2.f64x2_replace_lane, 1);
    this.set(F);
  }

  // ---- instructions ----------------------------------------------------------------

  private instruction(op: number): void {
    const { f } = this;
    const major = op >>> 26;
    const d = (op >>> 21) & 31;
    const a = (op >>> 16) & 31;
    const b = (op >>> 11) & 31;
    const imm = (op << 16) >> 16;
    const immU = op & 0xffff;
    const add = (v: number): void => {
      const from = a ? this.known.get(a) : 0;
      if (from !== undefined) {
        this.constant(d, from + v);
        return;
      }
      this.get(a);
      if (v) f.i32(v).op(Op.i32_add);
      this.set(d);
    };
    /** A = D op constant. */
    const logic = (code: number, v: number, change: (x: number) => number): void => {
      const from = this.known.get(d);
      if (from !== undefined) this.constant(a, change(from));
      else {
        this.get(d);
        if (v || code === Op.i32_and) f.i32(v).op(code);
        this.set(a);
      }
    };
    switch (major) {
      case 4: this.paired(op); return;
      case 7: this.get(a); f.i32(imm).op(Op.i32_mul); this.set(d); return; // mulli
      case 8: // subfic
        this.get(a);
        f.set(this.t);
        f.i32(imm).get(this.t).op(Op.i32_ge_u);
        this.set(CA);
        f.i32(imm).get(this.t).op(Op.i32_sub);
        this.set(d);
        return;
      case 10: this.compare(d >> 2, "unsigned", () => this.get(a), () => f.i32(immU), [a]); return;
      case 11: this.compare(d >> 2, "signed", () => this.get(a), () => f.i32(imm), [a]); return;
      case 12: case 13: // addic
        this.get(a);
        f.tee(this.t).i32(imm).op(Op.i32_add).tee(this.u).get(this.t).op(Op.i32_lt_u);
        this.set(CA);
        f.get(this.u);
        this.set(d);
        if (major === 13) this.record(d);
        return;
      case 14: add(imm); return;
      case 15: add(imm << 16); return;
      case 19: this.conditionLogic(op); return;
      case 20: case 21: case 23: { // rlwimi, rlwinm, rlwnm
        const mask = rotateMask((op >>> 6) & 31, (op >>> 1) & 31) | 0;
        const n = b;
        this.get(d);
        if (major === 23) {
          this.get(b);
          f.op(Op.i32_rotl);
        } else if (n) {
          // Most are really shifts, with or without cutting something off.
          if (major === 21 && mask === -1 << n) {
            f.i32(n).op(Op.i32_shl);
            this.set(a);
            if (op & 1) this.record(a);
            return;
          }
          if (major === 21 && mask === -1 >>> (32 - n)) {
            f.i32(32 - n).op(Op.i32_shr_u);
            this.set(a);
            if (op & 1) this.record(a);
            return;
          }
          f.i32(n).op(Op.i32_rotl);
        }
        if (mask !== -1) f.i32(mask).op(Op.i32_and);
        if (major === 20) {
          this.get(a);
          f.i32(~mask).op(Op.i32_and, Op.i32_or);
        }
        this.set(a);
        if (op & 1) this.record(a);
        return;
      }
      case 24: if (op !== 0x60000000) logic(Op.i32_or, immU, (x) => x | immU); return;
      case 25: logic(Op.i32_or, imm << 16, (x) => x | (imm << 16)); return;
      case 26: logic(Op.i32_xor, immU, (x) => x ^ immU); return;
      case 27: logic(Op.i32_xor, imm << 16, (x) => x ^ (imm << 16)); return;
      case 28: logic(Op.i32_and, immU, (x) => x & immU); this.record(a); return;
      case 29: logic(Op.i32_and, imm << 16, (x) => x & (imm << 16)); this.record(a); return;
      case 31: this.group31(op); return;
      case 59: this.single(op); return;
      case 63: this.double(op); return;
    }
    // Loads and stores.
    const isPair = major >= 56;
    const offset = isPair ? (op << 20) >> 20 : imm;
    this.base(a);
    if (offset) f.i32(offset).op(Op.i32_add);
    f.set(this.addr);
    this.baseReg = a || -1;
    this.baseOffset = offset;
    if (isPair) this.quantized(major >= 60, d, (op >>> 12) & 7, (op & 0x8000) !== 0);
    else if (major >= 46 && major < 48) this.multiple(d, major === 47);
    else this.loadStore((major - 32) >> 1, d);
    if (major & 1 && major !== 47) this.update(a);
  }

  /** The "u" versions leave the address in A. */
  private update(a: number): void {
    this.f.get(this.addr);
    this.set(a);
  }

  private conditionLogic(op: number): void {
    const { f } = this;
    const d = (op >>> 21) & 31;
    const a = (op >>> 16) & 31;
    const b = (op >>> 11) & 31;
    const x = (op >>> 1) & 0x3ff;
    if (x === 0) { // mcrf
      this.get(CRS + (a >> 2));
      this.set(CRS + (d >> 2));
      return;
    }
    this.setBit(d, () => {
      this.bit(a);
      this.bit(b);
      const not = (): void => void f.i32(1).op(Op.i32_xor);
      switch (x) {
        case 33: f.op(Op.i32_or); not(); return;
        case 129: not(); f.op(Op.i32_and); return;
        case 193: f.op(Op.i32_xor); return;
        case 225: f.op(Op.i32_and); not(); return;
        case 257: f.op(Op.i32_and); return;
        case 289: f.op(Op.i32_xor); not(); return;
        case 417: not(); f.op(Op.i32_or); return;
        case 449: f.op(Op.i32_or); return;
      }
    });
  }

  private group31(op: number): void {
    const { f, t, u, w } = this;
    const d = (op >>> 21) & 31;
    const a = (op >>> 16) & 31;
    const b = (op >>> 11) & 31;
    const x = (op >>> 1) & 0x3ff;
    if ((x & 31) === 23) {
      this.base(a);
      this.get(b);
      f.op(Op.i32_add).set(this.addr);
      this.baseReg = -1;
      this.baseOffset = 0;
      this.loadStore(x >> 6, d);
      if (x & 32) this.update(a);
      return;
    }
    const A = (): void => this.get(a);
    const B = (): void => this.get(b);
    const notA = (): void => {
      this.get(a);
      f.i32(-1).op(Op.i32_xor);
    };
    /** p + q + carry, in 64 bits, where the carry is easy to see. */
    const carry = (p: Emit, q: Emit, c: Emit): void => {
      p();
      f.op(Op.i64_extend_i32_u);
      q();
      f.op(Op.i64_extend_i32_u, Op.i64_add);
      c();
      f.op(Op.i64_extend_i32_u, Op.i64_add).tee(w).i64(32).op(Op.i64_shr_u, Op.i32_wrap_i64);
      this.set(CA);
      f.get(w).op(Op.i32_wrap_i64);
      this.set(d);
    };
    const inCarry = (): void => this.get(CA);
    const number = (n: number) => (): void => void f.i32(n);
    switch (x) {
      case 0: this.compare(d >> 2, "signed", A, B, [a, b]); return;
      case 32: this.compare(d >> 2, "unsigned", A, B, [a, b]); return;
      case 339: this.get(a === 8 ? LINK : COUNT); this.set(d); return; // mflr, mfctr
      case 467: this.get(d); this.set(a === 8 ? LINK : COUNT); return; // mtlr, mtctr
      case 54: case 86: case 246: case 278: case 470: case 598: case 854: return;
      case 8: carry(notA, B, number(1)); break; // subfc
      case 10: carry(A, B, number(0)); break; // addc
      case 136: carry(notA, B, inCarry); break; // subfe
      case 138: carry(A, B, inCarry); break; // adde
      case 200: carry(notA, number(0), inCarry); break; // subfze
      case 202: carry(A, number(0), inCarry); break; // addze
      case 232: carry(notA, number(-1), inCarry); break; // subfme
      case 234: carry(A, number(-1), inCarry); break; // addme
      case 40: B(); A(); f.op(Op.i32_sub); this.set(d); break; // subf
      case 266: A(); B(); f.op(Op.i32_add); this.set(d); break; // add
      case 104: f.i32(0); A(); f.op(Op.i32_sub); this.set(d); break; // neg
      case 235: A(); B(); f.op(Op.i32_mul); this.set(d); break; // mullw
      case 75: case 11: { // mulhw, mulhwu
        const widen = x === 75 ? Op.i64_extend_i32_s : Op.i64_extend_i32_u;
        A();
        f.op(widen);
        B();
        f.op(widen, Op.i64_mul).i64(32).op(Op.i64_shr_u, Op.i32_wrap_i64);
        this.set(d);
        break;
      }
      case 491: // divw. Wasm traps where there is no result; here it's signs
        A();
        f.set(t);
        B();
        f.set(u);
        f.get(u).op(Op.i32_eqz).get(t).i32(-0x80000000).op(Op.i32_eq).get(u).i32(-1).op(Op.i32_eq, Op.i32_and, Op.i32_or);
        f.if_(I32);
        f.get(t).i32(31).op(Op.i32_shr_s).else_().get(t).get(u).op(Op.i32_div_s).end();
        this.set(d);
        break;
      case 459: // divwu
        A();
        f.set(t);
        B();
        f.tee(u).op(Op.i32_eqz).if_(I32);
        f.i32(0).else_().get(t).get(u).op(Op.i32_div_u).end();
        this.set(d);
        break;
      default: this.logic(x, d, a, b); if (op & 1) this.record(a); return;
    }
    if (op & 1) this.record(d);
  }

  /** The rest of group 31: A = S op B. */
  private logic(x: number, s: number, a: number, b: number): void {
    const { f, t, u } = this;
    const S = (): void => this.get(s);
    const B = (): void => this.get(b);
    const not = (): void => void f.i32(-1).op(Op.i32_xor);
    switch (x) {
      case 24: case 536: // slw, srw: Wasm uses 5 bits of the count, this 6
        S();
        B();
        f.tee(t).op(x === 24 ? Op.i32_shl : Op.i32_shr_u);
        f.i32(0).get(t).i32(32).op(Op.i32_and, Op.i32_eqz, Op.select);
        break;
      case 792: { // sraw
        S();
        f.set(t);
        B();
        f.i32(63).op(Op.i32_and).tee(u).i32(31).get(u).i32(31).op(Op.i32_lt_u, Op.select).set(u);
        // Shift back and see if it's the same. By 32 or more nothing but the
        // sign is left, which was lost bits if it is negative.
        f.get(t).get(u).op(Op.i32_shr_s).get(u).op(Op.i32_shl).get(t).op(Op.i32_ne);
        B();
        f.i32(32).op(Op.i32_and).i32(0).op(Op.i32_ne, Op.i32_or);
        f.get(t).i32(0).op(Op.i32_lt_s, Op.i32_and);
        this.set(CA);
        f.get(t).get(u).op(Op.i32_shr_s);
        break;
      }
      case 824: // srawi
        S();
        f.set(t);
        if (b) f.get(t).i32((1 << b) - 1).op(Op.i32_and).i32(0).op(Op.i32_ne).get(t).i32(0).op(Op.i32_lt_s, Op.i32_and);
        else f.i32(0);
        this.set(CA);
        f.get(t).i32(b).op(Op.i32_shr_s);
        break;
      case 26: S(); f.op(Op.i32_clz); break;
      case 28: S(); B(); f.op(Op.i32_and); break;
      case 60: S(); B(); not(); f.op(Op.i32_and); break;
      case 124: S(); B(); f.op(Op.i32_or); not(); break;
      case 284: S(); B(); f.op(Op.i32_xor); not(); break;
      case 316: S(); B(); f.op(Op.i32_xor); break;
      case 412: S(); B(); not(); f.op(Op.i32_or); break;
      case 444: S(); if (s !== b) { B(); f.op(Op.i32_or); } break;
      case 476: S(); B(); f.op(Op.i32_and); not(); break;
      case 922: S(); f.op(Op2.i32_extend16_s); break;
      case 954: S(); f.op(Op2.i32_extend8_s); break;
    }
    this.set(a);
    // A copy (mr) points to the same place.
    if (x === 444 && s === b && s !== a && this.bases.has(s)) {
      f.get(this.placeOfBase(s)).set(this.placeOfBase(a));
      this.bases.set(a, this.bases.get(s)!);
    }
  }

  // ---- floating point --------------------------------------------------------------
  //
  // A register is a vector of two doubles. The single precision pairs are
  // calculated as doubles too and then rounded: for one operation that gives
  // the same result as calculating with singles, and multiply-add needs the
  // room for an exact product.

  /** Push one half of a register, as f64. */
  private half(F: number, lane: number): void {
    this.get(F);
    this.f.lane(Simd2.f64x2_extract_lane, lane);
  }

  // Replace a NaN on the stack by the one we always use: x == x is false
  // only for NaN.
  private sane(): void {
    if (this.options.exactNaN) this.f.tee(this.d).double(NaN).get(this.d).get(this.d).op(Op.f64_eq, Op.select);
  }
  private saneVector(): void {
    const { f, v } = this;
    if (this.options.exactNaN) f.tee(v).get(this.nan).get(v).get(v).simd(Simd2.f64x2_eq).simd(Simd.v128_bitselect);
  }
  private saneSingle(): void { // and make it a single
    const { f } = this;
    f.op(Op.f32_demote_f64);
    if (!this.options.exactNaN) return;
    f.op(Op.i32_reinterpret_f32).tee(this.t).i32(0x7fc00000);
    f.get(this.t).i32(0x7fffffff).op(Op.i32_and).i32(0x7f800000).op(Op.i32_le_u, Op.select, Op.f32_reinterpret_i32);
  }
  private saneSingles(): void {
    const { f, v } = this;
    if (!this.options.exactNaN) return;
    f.tee(v).i32(0x7fc00000).simd(Simd.i32x4_splat).get(v).get(v).simd(Simd2.f32x4_eq).simd(Simd.v128_bitselect);
  }

  /** a * c ± b, or its negative; the operands are pushed by functions. */
  private multiplyAdd(low: number, a: Emit, c: Emit, b: Emit): void {
    a();
    c();
    this.f.op(Op.f64_mul);
    b();
    this.f.op(low & 1 ? Op.f64_add : Op.f64_sub);
  }

  private single(op: number): void {
    const { f } = this;
    const low = (op >>> 1) & 31;
    const a = (): void => this.half(FPRS + ((op >>> 16) & 31), 0);
    const b = (): void => this.half(FPRS + ((op >>> 11) & 31), 0);
    const c = (): void => this.half(FPRS + ((op >>> 6) & 31), 0);
    switch (low) {
      case 18: a(); b(); f.op(Op.f64_div); break;
      case 20: a(); b(); f.op(Op.f64_sub); break;
      case 21: a(); b(); f.op(Op.f64_add); break;
      case 24: b(); f.call(FRES); break;
      case 25: a(); c(); f.op(Op.f64_mul); break;
      default: this.multiplyAdd(low, a, c, b);
    }
    f.op(Op.f32_demote_f64, Op.f64_promote_f32);
    if (low >= 30) f.op(Op.f64_neg);
    this.sane();
    f.simd(Simd2.f64x2_splat);
    this.set(FPRS + ((op >>> 21) & 31));
  }

  private double(op: number): void {
    const { f } = this;
    const low = (op >>> 1) & 31;
    const D = FPRS + ((op >>> 21) & 31);
    const B = FPRS + ((op >>> 11) & 31);
    const a = (): void => this.half(FPRS + ((op >>> 16) & 31), 0);
    const b = (): void => this.half(B, 0);
    const c = (): void => this.half(FPRS + ((op >>> 6) & 31), 0);
    const x = (op >>> 1) & 0x3ff;
    if (x === 0 || x === 32) {
      this.compareFloat((op >>> 23) & 7, a, b);
      return;
    }
    if (x === 12) { // frsp
      b();
      f.op(Op.f32_demote_f64, Op.f64_promote_f32);
      this.sane();
      f.simd(Simd2.f64x2_splat);
      this.set(D);
      return;
    }
    // All others leave ps1 as it is.
    this.get(D);
    switch (x) {
      case 14: case 15: // fctiw, fctiwz
        b();
        if (x === 14) f.op(Op.f64_nearest);
        f.tee(this.d).truncToI32(true).i32(-0x80000000).get(this.d).get(this.d).op(Op.f64_eq, Op.select);
        f.op(Op.i64_extend_i32_u).i64(0xfff80000n << 32n).op(Op.i64_or, Op.f64_reinterpret_i64);
        break;
      case 72: b(); break;
      case 40: b(); f.op(Op.f64_neg); break;
      case 136: b(); f.op(Op.f64_abs, Op.f64_neg); break;
      case 264: b(); f.op(Op.f64_abs); break;
      default:
        switch (low) {
          case 18: a(); b(); f.op(Op.f64_div); break;
          case 20: a(); b(); f.op(Op.f64_sub); break;
          case 21: a(); b(); f.op(Op.f64_add); break;
          case 23: c(); b(); a(); f.double(0).op(Op2.f64_ge, Op.select); break; // fsel
          case 25: a(); c(); f.op(Op.f64_mul); break;
          case 26: b(); f.call(FRSQRTE); break;
          default: this.multiplyAdd(low, a, c, b);
        }
        if (low >= 30) f.op(Op.f64_neg);
        if (low !== 23) this.sane();
    }
    f.lane(Simd2.f64x2_replace_lane, 0);
    this.set(D);
  }

  private paired(op: number): void {
    const { f } = this;
    const low = (op >>> 1) & 31;
    const x = (op >>> 1) & 0x3ff;
    const D = FPRS + ((op >>> 21) & 31);
    const [A, B, C] = [16, 11, 6].map((n) => FPRS + ((op >>> n) & 31));
    const both = (lane: number) => (): void => { // the same number twice
      this.half(C, lane);
      f.simd(Simd2.f64x2_splat);
    };
    /** Take doubles from two vectors: 0 and 1 the first's, 2 and 3 the second's. */
    const pick = (p: number, q: number): void =>
      void f.shuffle([p, q].flatMap((n) => [0, 1, 2, 3, 4, 5, 6, 7].map((i) => 8 * n + i)));
    const round = (negate = false): void => {
      f.simd(Simd2.f32x4_demote_f64x2_zero).simd(Simd2.f64x2_promote_low_f32x4);
      if (negate) f.simd(Simd2.f64x2_neg);
      this.saneVector();
      this.set(D);
    };
    const madd = (c: Emit, subtract: boolean): void => {
      this.get(A);
      c();
      f.simd(Simd2.f64x2_mul);
      this.get(B);
      f.simd(subtract ? Simd2.f64x2_sub : Simd2.f64x2_add);
    };
    switch (low) {
      case 6: case 7: { // psq_lx, psq_stx
        const a = A - FPRS;
        this.base(a);
        this.get(B - FPRS);
        f.op(Op.i32_add).set(this.addr);
        this.baseReg = -1;
        this.baseOffset = 0;
        this.quantized(low === 7, D - FPRS, (op >>> 7) & 7, (op & 0x400) !== 0);
        if (op & 0x40) this.update(a);
        return;
      }
      case 10: case 11: // ps_sum0: (a0 + b1, c1), ps_sum1: (c0, a0 + b1)
        this.get(C);
        this.half(A, 0);
        this.half(B, 1);
        f.op(Op.f64_add).lane(Simd2.f64x2_replace_lane, low - 10);
        round();
        return;
      case 12: case 13: this.get(A); both(low - 12)(); f.simd(Simd2.f64x2_mul); round(); return;
      case 14: case 15: madd(both(low - 14), false); round(); return;
      case 18: this.get(A); this.get(B); f.simd(Simd2.f64x2_div); round(); return;
      case 20: this.get(A); this.get(B); f.simd(Simd2.f64x2_sub); round(); return;
      case 21: this.get(A); this.get(B); f.simd(Simd2.f64x2_add); round(); return;
      case 23: // ps_sel
        this.get(C);
        this.get(B);
        this.get(A);
        f.double(0).simd(Simd2.f64x2_splat).simd(Simd2.f64x2_ge).simd(Simd.v128_bitselect);
        this.set(D);
        return;
      case 24: case 26: // ps_res, ps_rsqrte
        this.half(B, 0);
        f.call(low === 24 ? FRES : FRSQRTE).simd(Simd2.f64x2_splat);
        this.half(B, 1);
        f.call(low === 24 ? FRES : FRSQRTE).lane(Simd2.f64x2_replace_lane, 1);
        round();
        return;
      case 25: this.get(A); this.get(C); f.simd(Simd2.f64x2_mul); round(); return;
      case 28: case 30: madd(() => this.get(C), true); round(low === 30); return;
      case 29: case 31: madd(() => this.get(C), false); round(low === 31); return;
    }
    switch (x) {
      case 0: case 32: case 64: case 96:
        this.compareFloat((op >>> 23) & 7, () => this.half(A, x >> 6), () => this.half(B, x >> 6));
        return;
      case 72: this.get(B); break;
      case 40: this.get(B); f.simd(Simd2.f64x2_neg); break;
      case 136: this.get(B); f.simd(Simd2.f64x2_abs).simd(Simd2.f64x2_neg); break;
      case 264: this.get(B); f.simd(Simd2.f64x2_abs); break;
      default: { // ps_merge
        const n = (x - 528) >> 5;
        this.get(A);
        this.get(B);
        pick(n >> 1, 2 + (n & 1));
      }
    }
    this.set(D);
  }
}
