/**
 * CPU recompiler, part 1: MIPS code → one WebAssembly function.
 *
 * jit/cpu.ts decides what to compile and when to run it. This file takes
 * a few addresses that execution arrives at and translates everything
 * reachable from them without calls or indirect jumps: roughly, one
 * function of the game (a "region").
 *
 * == Exactness ==
 *
 * The interpreter (../cpu/cpu.ts) defines what is correct, including
 * WHEN: events and interrupts are only looked at between basic blocks
 * (../cpu/blocks.ts). So the generated code
 *
 *  - subtracts each block's length from `left`, the cycles until the next
 *    event, at the block's end, and returns if none are left;
 *  - writes the exact `left` to memory before calling anything that could
 *    ask for the time, such as a hardware register;
 *  - never handles a rare case itself. Misaligned or unmapped addresses,
 *    overflow, FPU disabled, uncommon instructions: it "bails", which
 *    means it saves the registers as they were before the instruction
 *    and has the interpreter finish the block from there.
 *
 * == Shape ==
 *
 *   region(entry) → next pc
 *     load the registers it uses from memory into locals
 *     jump to `entry`
 *       ...segments, in address order...
 *     exit: store the registers it changes
 *           if bailing, call finish()
 *
 * A segment is code between two labels (places something jumps to). One
 * block can run through several: falling into a label is not a block
 * boundary, so nothing is checked there.
 *
 * == Control flow ==
 *
 * Wasm has no goto, only jumps out of a `block` and back to the top of an
 * enclosing `loop`. Keeping segments in address order, a forward jump
 * leaves a `block` that ends right before its target, and each backward
 * jump makes a `loop` from its target to its source. What that can't
 * express is a jump into the middle of a loop, most often returning from
 * a call made there. Those go to the top of the loop with the target's
 * number in `entry`, and the loop starts with a jump table on that.
 */

import { BLOCK_SPAN, cyclesOf, isIdleLoop } from "../cpu/blocks";
import { NAN_D_HI, NAN_D_LO, NAN_S } from "../cpu/cop1";
import {
  CPU_COP0,
  CPU_FCR31,
  CPU_FPR,
  CPU_GPR,
  CPU_LEFT,
  CPU_LOAD_MAP,
  CPU_NEXT_PC,
  CPU_PC,
  CPU_STORE_MAP,
  CPU_VALUE,
  RDRAM_SIZE,
} from "../memory";
import { F32, F64, Func, I32, I64, type ImportedFunc, type Label, Mem, Op, type ValType } from "./wasm";

/** What generated code can call. read() and write() take an address and
 *  the MIPS opcode, and pass the data through CPU_VALUE. */
export const IMPORTS: readonly ImportedFunc[] = [
  { name: "read", params: [I32, I32], results: [I32] }, //  0 done, 1 bail
  { name: "write", params: [I32, I32], results: [I32] }, // 0 done, 1 bail, 2 done but code changed
  { name: "mfc0", params: [I32], results: [I32] },
  { name: "finish", params: [I32], results: [] },
];
const READ = 0;
const WRITE = 1;
const MFC0 = 2;
const FINISH = 3;

/** finish(): complete the block with the interpreter, starting at CPU_PC. */
export const BAIL = 0x400;
/** That instruction is in a delay slot, and CPU_NEXT_PC comes after it. */
export const BAIL_SLOT = 0x100;
/** finish(): the idle loop at CPU_PC, (low byte) long, completed a pass. */
export const IDLE = 0x200;

/** HI and LO follow the general registers in memory; number them so. */
const HI = 32;
const LO = 33;

const CU1 = 1 << 29;
const CONDITION = 1 << 23; // in FCR31

/** How an instruction ends its block. */
const enum End {
  /** It doesn't. */
  None,
  Branch,
  Jump,
  Call,
  JumpReg,
  CallReg,
  /** Afterwards, with execution going on behind it (MTC0). */
  After,
  /** With an exception, or a return from one. */
  Stop,
}

/**
 * Decode only as far as control flow is concerned. MIPS instructions are all
 * 32 bits, with the major opcode in the top six; 0 (SPECIAL) and 1 (REGIMM)
 * have their real opcode elsewhere, and 0x10 and 0x11 are the coprocessors,
 * system control and FPU.
 */
function endOf(op: number): End {
  const rs = (op >>> 21) & 31;
  const fn = op & 0x3f;
  switch (op >>> 26) {
    case 0x00:
      if (fn === 0x08) return End.JumpReg;
      if (fn === 0x09) return End.CallReg;
      return fn === 0x0c || fn === 0x0d ? End.Stop : End.None;
    case 0x01: {
      const rt = (op >>> 16) & 31;
      return rt < 4 || (rt >= 0x10 && rt < 0x14) ? End.Branch : End.None;
    }
    case 0x02: return End.Jump;
    case 0x03: return End.Call;
    case 0x04: case 0x05: case 0x06: case 0x07:
    case 0x14: case 0x15: case 0x16: case 0x17: return End.Branch;
    case 0x10: return rs < 2 ? End.None : rs >= 0x10 && fn === 0x18 ? End.Stop : End.After;
    case 0x11: return rs === 0x08 ? End.Branch : End.None;
  }
  return End.None;
}

/**
 * "Branch likely": the delay slot is skipped if the branch isn't taken.
 * Compilers used them to move a loop's first instruction to its end.
 */
const isLikely = (op: number): boolean => {
  const major = op >>> 26;
  if (major === 0x01) return (op & 0x20000) !== 0;
  if (major === 0x11) return (op & 0x20000) !== 0;
  return major >= 0x14;
};

const set = (...ranges: [number, number][]): Set<number> => {
  const s = new Set<number>();
  for (const [a, b] of ranges) for (let i = a; i <= b; i++) s.add(i);
  return s;
};
/**
 * Opcodes we compile, as ranges: SPECIAL's functions, major opcodes, and the
 * FPU's functions.
 */
const NATIVE_SPECIAL = set([0, 0], [2, 4], [6, 9], [0x0f, 0x14], [0x16, 0x1b], [0x20, 0x27], [0x2a, 0x2b],
  [0x2d, 0x2d], [0x2f, 0x2f], [0x38, 0x38], [0x3a, 0x3c], [0x3e, 0x3f]);
const NATIVE_MAJOR = set([2, 0x0f], [0x14, 0x17], [0x19, 0x19], [0x20, 0x2b], [0x2e, 0x2f], [0x31, 0x31],
  [0x35, 0x35], [0x37, 0x37], [0x39, 0x39], [0x3d, 0x3d], [0x3f, 0x3f]);
const NATIVE_FLOAT = set([0, 7], [0x0c, 0x0f], [0x24, 0x24], [0x30, 0x3f]);

/** Can this be compiled? Everything else is left to the interpreter. */
function isNative(op: number): boolean {
  const rs = (op >>> 21) & 31;
  const fn = op & 0x3f;
  switch (op >>> 26) {
    case 0x00: return NATIVE_SPECIAL.has(fn);
    case 0x01: return ((op >>> 16) & 31) < 4;
    case 0x10: return rs === 0; // MFC0
    case 0x11:
      if (rs === 0x10) return NATIVE_FLOAT.has(fn) || fn === 0x21;
      if (rs === 0x11) return NATIVE_FLOAT.has(fn) || fn === 0x20;
      if (rs === 0x14) return fn === 0x20 || fn === 0x21;
      return rs === 0x08 || (rs < 7 && rs !== 3);
  }
  return NATIVE_MAJOR.has(op >>> 26);
}

/** The register an integer instruction without side effects writes; -1
 *  for any instruction that can bail or does more than that. */
function simpleTarget(op: number): number {
  const major = op >>> 26;
  if (major === 0) {
    const fn = op & 0x3f;
    if (fn === 0x20 || fn === 0x22 || (fn >= 0x08 && fn <= 0x1b && fn !== 0x10 && fn !== 0x12 && fn !== 0x14 && fn !== 0x16 && fn !== 0x17)) return -1;
    return NATIVE_SPECIAL.has(fn) ? (op >>> 11) & 31 : -1;
  }
  if ((major >= 0x09 && major <= 0x0f) || major === 0x19) return (op >>> 16) & 31;
  return -1;
}

/**
 * A stretch of code that is entered only at the top and left only at the end:
 * what compiler books call a basic block. (Our "block" is something else: the
 * unit in which the interpreter checks for events.)
 */
interface Segment {
  readonly pc: number;
  /** Up to and including a delay slot. */
  readonly ops: number[];
  readonly end: End;
  /** Position in `ops` of the branch or jump it ends with, or -1. */
  readonly branch: number;
  /** Runs on into the next segment, in the same block. */
  readonly soft: boolean;
  readonly target: number;
}

/** A stretch of segments that is entered from the top; `loop` if jumps
 *  from inside it go back there. */
interface Group {
  readonly first: number;
  readonly last: number;
  readonly loop: boolean;
  readonly parts: (number | Group)[];
  /** While it is being written: its top, and the start of each part. */
  top: Label | null;
  starts: Label[];
}
const firstOf = (p: number | Group): number => (typeof p === "number" ? p : p.first);
const lastOf = (p: number | Group): number => (typeof p === "number" ? p : p.last);

export interface Region {
  readonly func: Func;
  /** Where execution can enter, and the parameter that says so. */
  readonly entries: readonly { pc: number; entry: number }[];
  /** Every instruction it was made from. */
  readonly code: ReadonlyMap<number, number>;
}

/**
 * Compile what can be reached from `roots`. `fetch` returns the
 * instruction at an address, or -1 if there is none to be had. `limit`
 * is roughly the number of instructions to stop at. `fr` is Status.FR,
 * which changes what the FPU's register numbers mean.
 */
export function compileRegion(
  roots: readonly number[],
  fetch: (pc: number) => number,
  limit: number,
  fr: boolean,
): Region | null {
  const code = new Map<number, number>();
  const labels = new Set<number>();
  const outside = new Set<number>(roots); // entered from outside
  // Find all the code, by following it: every place that can be jumped to
  // goes on the list, and is read up to the next branch. This has to be done
  // before anything is written, because Wasm wants to know at a loop's start
  // that it is one.
  const work = [...roots];
  while (work.length) {
    const start = work.pop()!;
    if (labels.has(start) || fetch(start) < 0 || (code.size >= limit && !roots.includes(start))) continue;
    labels.add(start);
    let interpreted = false;
    const ops: number[] = [];
    const next = (pc: number, fromOutside = interpreted): void => {
      work.push(pc >>> 0);
      if (fromOutside) outside.add(pc >>> 0);
    };
    for (let pc = start; ; pc += 4) {
      const op = fetch(pc);
      code.set(pc, op);
      ops.push(op);
      const end = endOf(op);
      if (end === End.None) {
        if (!isNative(op)) interpreted = true;
        if ((pc + 4) % BLOCK_SPAN) continue;
        next(pc + 4);
        break;
      }
      if (end === End.Stop) break;
      if (end === End.After) {
        next(pc + 4, true);
        break;
      }
      const slot = fetch(pc + 4);
      if (slot >= 0) code.set(pc + 4, slot);
      ops.push(slot);
      if (!isNative(op) || !compilableSlot(slot)) interpreted = true;
      if (end === End.Branch || end === End.Jump) {
        const target = targetOf(op, pc);
        // An idle loop leaves on each pass (see finish()).
        next(target, interpreted || (target === start && isIdleLoop(ops)));
      }
      if (end === End.Branch) next(pc + 8);
      if (end === End.Call || end === End.CallReg) next(pc + 8, true);
      break;
    }
  }
  if (labels.size === 0) return null;

  // Now that all labels are known, cut the code at them.
  const segments = [...labels].sort((a, b) => a - b).map((start): Segment => {
    const ops: number[] = [];
    for (let pc = start; ; pc += 4) {
      if (pc !== start && labels.has(pc)) {
        // At a boundary the block really ends; it's an ordinary jump then.
        return { pc: start, ops, end: End.None, branch: -1, soft: pc % BLOCK_SPAN !== 0, target: pc };
      }
      const op = code.get(pc)!;
      ops.push(op);
      const end = endOf(op);
      if (end !== End.None) {
        const branch = end === End.Stop || end === End.After ? -1 : ops.length - 1;
        if (branch >= 0 && code.has(pc + 4)) ops.push(code.get(pc + 4)!);
        const target = end === End.Branch || end === End.Jump || end === End.Call ? targetOf(op, pc) : 0;
        return { pc: start, ops, end, branch, soft: false, target };
      }
      if ((pc + 4) % BLOCK_SPAN === 0) return { pc: start, ops, end, branch: -1, soft: false, target: pc + 4 };
    }
  });
  const compiler = new RegionCompiler(segments, outside, fr);
  return { func: compiler.compile(), entries: compiler.entries(), code };
}

function targetOf(op: number, pc: number): number {
  const major = op >>> 26;
  if (major === 2 || major === 3) return (((pc + 4) & 0xf0000000) | ((op & 0x3ffffff) << 2)) >>> 0;
  return (pc + 4 + (((op << 16) >> 16) << 2)) >>> 0;
}

/** A branch goes to the interpreter together with its slot. */
const compilableSlot = (op: number): boolean => op >= 0 && endOf(op) === End.None && isNative(op);

type Emit = () => void;

/**
 * Writes one region. As an example, this loop adds up a list of numbers that
 * ends with a zero (`bne` branches if not equal, and the instruction behind
 * it is its delay slot):
 *
 *   loop:  lw    t0, 0(a0)
 *          addiu a0, a0, 4
 *          bne   t0, zero, loop
 *          addu  v0, v0, t0
 *
 * It becomes, with the MIPS names standing for the locals that hold those
 * registers:
 *
 *   loop $top
 *     ;; lw t0, 0(a0): the page's map entry, 0 if it isn't plain memory
 *     (local.set $addr (i32.wrap_i64 (local.get $a0)))
 *     (if (result i64)
 *       (i32.and
 *         (i32.ne (local.tee $map (i32.load offset=LOAD_MAP
 *           (i32.shl (i32.shr_u (local.get $addr) (i32.const 12)) (i32.const 2)))) (i32.const 0))
 *         (i32.eqz (i32.and (local.get $addr) (i32.const 3))))
 *       (then (i64.load32_s (i32.add (local.get $addr) (local.get $map))))
 *       (else ...call read(), or bail...))
 *     local.set $t0
 *     ;; addiu a0, a0, 4: 32-bit arithmetic, sign-extended to 64
 *     (local.set $a0 (i64.extend_i32_s (i32.add (i32.wrap_i64 (local.get $a0)) (i32.const 4))))
 *     ;; the delay slot, first, as it doesn't change what bne tests
 *     (local.set $v0 (i64.extend_i32_s (i32.add (i32.wrap_i64 (local.get $v0)) ...)))
 *     ;; the block took 4 cycles
 *     (local.set $left (i32.sub (local.get $left) (i32.const 4)))
 *     (if (i32.eqz (i64.eqz (local.get $t0)))
 *       (then
 *         (if (i32.le_s (local.get $left) (i32.const 0))
 *           (then ...pc = loop, leave...))
 *         (br $top)))
 *     ...
 *   end
 *
 * The registers stay in locals all the while, which the browser's compiler
 * can keep in the processor's own registers. The interpreter fetches and
 * decodes each instruction every time, and goes through memory for every
 * operand.
 */
class RegionCompiler {
  private readonly f = new Func([I32], [I32]);
  // Locals. `entry` is the parameter: see "Control flow" above.
  private readonly entry = 0;
  private readonly left = this.f.local(I32);
  private readonly pc = this.f.local(I32);
  private readonly next = this.f.local(I32);
  private readonly info = this.f.local(I32);
  private readonly cu1 = this.f.local(I32);
  /** Temporaries: address, its map entry, others. */
  private readonly addr = this.f.local(I32);
  private readonly map = this.f.local(I32);
  private readonly a = this.f.local(I32);
  private readonly b = this.f.local(I32);
  private readonly taken = this.f.local(I32);
  private readonly condition = this.f.local(I32);
  private readonly wide = this.f.local(I64);

  /** Local for each register in use, HI and LO included. */
  private readonly regs = new Map<number, number>();
  private readonly changed = new Set<number>();

  private readonly index = new Map<number, number>();
  private readonly groups: Group[] = [];
  /** Number in `entry`, for the segments that need one. */
  private readonly numbers = new Map<number, number>();
  private exit!: Label;

  // About the segment being written:
  /** Registers whose value is known: sign-extended 32-bit constants. */
  private readonly known = new Map<number, number>();
  /** Registers known to be `offset` past a multiple of `size`. */
  private readonly aligned = new Map<number, { size: number; offset: number }>();
  /** FPU registers also held in locals. Key: 32-bit half (0-63). */
  private readonly cells = new Map<number, { type: ValType; local: number }>();
  private readonly cellLocals = new Map<string, number>();
  private fpuChecked = false;
  private conditionHeld = false;
  /** The instruction being written: address, how long it takes, cycles
   *  since the segment began, and for a delay slot, code that pushes the
   *  address that comes after it. */
  private at = 0;
  private cycles = 0;
  private spent = 0;
  private slotNext: Emit | null = null;

  constructor(
    private readonly segments: readonly Segment[],
    private readonly outside: ReadonlySet<number>,
    private readonly fr: boolean,
  ) {
    segments.forEach((s, i) => this.index.set(s.pc, i));
  }

  entries(): { pc: number; entry: number }[] {
    return this.segments.flatMap(({ pc }, i) =>
      this.outside.has(pc) ? [{ pc, entry: this.numbers.get(i)! }] : []);
  }

  compile(): Func {
    const { f, segments } = this;
    // Which registers a region uses is known before any code is written, so
    // only those are loaded, and only those it changes are stored. Constant
    // address 0 plus an offset is how to get at a fixed address in Wasm.
    const root = this.arrange();
    for (const s of segments) for (const op of s.ops) this.noteRegisters(op);
    for (const [r, local] of this.regs) f.i32(0).mem(Mem.i64_load, CPU_GPR + 8 * r).set(local);
    f.i32(0).mem(Mem.i32_load, CPU_LEFT).set(this.left);
    f.i32(0).mem(Mem.i32_load, CPU_COP0 + 4 * 12).i32(CU1).op(Op.i32_and).set(this.cu1);
    this.exit = f.block();
    this.writeGroup(root);
    f.op(Op.unreachable).end();
    for (const r of this.changed) f.i32(0).get(this.regs.get(r)!).mem(Mem.i64_store, CPU_GPR + 8 * r);
    f.i32(0).get(this.left).mem(Mem.i32_store, CPU_LEFT);
    // `info` is zero unless something is left to do for the interpreter.
    f.get(this.info).if_(I32);
    f.i32(0).get(this.pc).mem(Mem.i32_store, CPU_PC);
    f.i32(0).get(this.next).mem(Mem.i32_store, CPU_NEXT_PC);
    f.get(this.info).call(FINISH);
    f.i32(0).mem(Mem.i32_load, CPU_PC);
    f.else_().get(this.pc).end();
    return f;
  }

  // ---- control flow ------------------------------------------------------------

  /** Where segment i can go inside the region, by index. */
  private successors(i: number): number[] {
    const s = this.segments[i];
    const out: number[] = [];
    const add = (pc: number): void => {
      const j = this.index.get(pc);
      if (j !== undefined) out.push(j);
    };
    if (s.end === End.None || s.end === End.Branch || s.end === End.Jump) add(s.target);
    if (s.end === End.Branch) add(this.after(s));
    return out;
  }

  /** Address behind a branch and its slot. */
  private after(s: Segment): number {
    return s.pc + 4 * s.ops.length;
  }

  /** Find the loops, make them nest, and number what needs numbers. */
  private arrange(): Group {
    const n = this.segments.length;
    const ends = new Int32Array(n).fill(-1); // last segment of the loop starting here
    for (let i = 0; i < n; i++) for (const j of this.successors(i)) if (j <= i) ends[j] = Math.max(ends[j], i);
    // Where loops overlap, the earlier one grows to contain the later.
    for (let again = true; again; ) {
      again = false;
      for (let i = 0; i < n; i++) {
        for (let j = i + 1; j <= ends[i]; j++) {
          if (ends[j] > ends[i]) {
            ends[i] = ends[j];
            again = true;
          }
        }
      }
    }
    const group = (first: number, last: number, loop: boolean): Group => {
      const parts: (number | Group)[] = [];
      for (let i = first; i <= last; i++) {
        if (ends[i] < 0 || (loop && i === first)) parts.push(i);
        else {
          parts.push(group(i, ends[i], true));
          i = ends[i];
        }
      }
      return { first, last, loop, parts, top: null, starts: [] };
    };
    const number = (i: number): void => {
      if (!this.numbers.has(i)) this.numbers.set(i, this.numbers.size + 1);
    };
    // Which segments need a number? The ones reached from outside the region,
    // and those in a loop that something outside the loop jumps to.
    for (let i = 0; i < n; i++) {
      if (this.outside.has(this.segments[i].pc)) number(i);
      for (const j of this.successors(i)) {
        for (let h = 0; h < j; h++) if (ends[h] >= j && (i < h || i > ends[h])) number(j);
      }
    }
    return group(0, n - 1, false);
  }

  /**
   * The code of a group: a `block` for each part, opened in reverse so that
   * each ends right before its part begins. It is the same trick as the jump
   * table in jit/rsp.ts, where there is a drawing of it. Loops are parts too,
   * with blocks of their own inside.
   */
  private writeGroup(g: Group): void {
    const { f, entry } = this;
    this.groups.push(g);
    g.top = g.loop ? f.loop() : null;
    g.starts = [];
    for (let p = g.parts.length - 1; p >= 0; p--) g.starts[p] = f.block();
    // Which part holds each number? (0 and strangers: just go on.)
    const table: Label[] = [g.starts[0]];
    let needed = false;
    for (const [i, no] of this.numbers) {
      const p = g.parts.findIndex((part) => i >= firstOf(part) && i <= lastOf(part));
      table[no] = g.starts[Math.max(p, 0)];
      if (p > 0) needed = true;
      // An inner loop at the very top may still have to look at it.
    }
    if (needed) {
      if (g.loop) f.get(entry).op(Op.i32_eqz).brIf(g.starts[0]);
      f.get(entry).brTable(table, g.starts[0]);
    }
    for (const part of g.parts) {
      f.end();
      if (typeof part === "number") this.writeSegment(part);
      else this.writeGroup(part);
    }
    if (g.loop) f.end();
    this.groups.pop();
  }

  /** Jump to segment j from segment i, which must not be needed further. */
  private goto(i: number, j: number): void {
    const { f } = this;
    if (j === i + 1 && this.depthOk) return; // it's right behind
    for (let d = this.groups.length - 1; ; d--) {
      const g = this.groups[d];
      if (j < g.first || j > g.last) continue;
      if (g.loop && j === g.first) {
        f.br(g.top!);
        return;
      }
      const p = g.parts.findIndex((part) => j <= lastOf(part));
      if (j !== firstOf(g.parts[p])) f.i32(this.numbers.get(j)!).set(this.entry);
      f.br(g.starts[p]);
      return;
    }
  }
  /** False inside an `if`, where what is "right behind" is its end. */
  private depthOk = true;

  private inside(body: Emit): void {
    const was = this.depthOk;
    this.depthOk = false;
    this.f.if_();
    body();
    this.f.end();
    this.depthOk = was;
  }

  /** Return from the function, with the address to go on at. */
  private leave(pc: number): void {
    this.f.i32(pc).set(this.pc).br(this.exit);
  }

  /** End of a block: go to an address, or return if time is up. */
  private jump(i: number, target: number): void {
    const { f } = this;
    const j = this.index.get(target >>> 0);
    if (j === undefined) {
      this.leave(target);
      return;
    }
    f.get(this.left).i32(0).op(Op.i32_le_s);
    this.inside(() => this.leave(target));
    this.goto(i, j);
  }

  /**
   * Time passes. All of the machine's timing hangs on this one counter: when
   * it reaches zero, something is due (see N64Bus.runUntil).
   */
  private charge(n: number): void {
    this.f.get(this.left).i32(n).op(Op.i32_sub).set(this.left);
  }

  /** Hand over to the interpreter: from this instruction on or, if it is
   *  `done`, from the next. */
  private bail(done = false): void {
    const { f, at } = this;
    const n = this.spent + (done ? this.cycles : 0);
    if (n) this.charge(n);
    if (this.slotNext) {
      if (done) {
        this.slotNext();
        f.set(this.pc);
      } else {
        this.slotNext();
        f.set(this.next).i32(at).set(this.pc).i32(BAIL | BAIL_SLOT).set(this.info);
      }
    } else {
      f.i32(at + (done ? 4 : 0)).set(this.pc);
      if (!done || (at + 4) % BLOCK_SPAN) f.i32(BAIL).set(this.info);
    }
    f.br(this.exit);
  }

  /**
   * Translate one segment, instruction by instruction. What is known about
   * registers and FPU values starts from nothing here, because code can
   * arrive from several places that know different things.
   */
  private writeSegment(i: number): void {
    const { f } = this;
    const s = this.segments[i];
    this.known.clear();
    this.aligned.clear();
    this.cells.clear();
    this.fpuChecked = this.conditionHeld = false;
    this.slotNext = null;
    if (this.numbers.has(i)) f.i32(0).set(this.entry);

    const n = s.ops.length;
    const straight = s.branch < 0 ? n : s.branch;
    /** Move on to instruction k. */
    const locate = (k: number): void => {
      this.spent = k === 0 ? 0 : this.spent + this.cycles;
      this.at = s.pc + 4 * k;
      this.cycles = cyclesOf(s.ops[k]);
    };
    /** All of it, which is what a completed block is charged for. */
    const total = s.ops.reduce((sum, op) => sum + cyclesOf(op), 0);
    for (let k = 0; k < straight; k++) {
      locate(k);
      if (!isNative(s.ops[k])) {
        this.bail();
        return;
      }
      this.instruction(s.ops[k]);
    }
    if (s.branch < 0) {
      this.charge(total);
      if (s.soft) this.goto(i, i + 1);
      else this.jump(i, s.target);
      return;
    }
    locate(straight);
    const op = s.ops[straight];
    const slot = straight + 1 < n ? s.ops[straight + 1] : -1;
    if (!isNative(op) || !compilableSlot(slot)) {
      this.bail();
      return;
    }
    const link = (r: number): void => {
      if (r) this.setConstant(r, (s.pc + 4 * straight + 8) | 0);
    };
    /** The delay slot; `next` pushes the address execution goes on at. */
    const doSlot = (next: Emit): void => {
      locate(straight + 1);
      this.slotNext = next;
      this.instruction(slot);
      this.slotNext = null;
    };
    const rs = (op >>> 21) & 31;
    switch (s.end) {
      case End.Jump:
        doSlot(() => f.i32(s.target));
        this.charge(total);
        this.jumpOrIdle(i, s);
        return;
      case End.Call:
        link(31);
        doSlot(() => f.i32(s.target));
        this.charge(total);
        this.leave(s.target);
        return;
      case End.JumpReg: case End.CallReg:
        this.low(rs);
        f.set(this.next);
        if (s.end === End.CallReg) link((op >>> 11) & 31);
        doSlot(() => f.get(this.next));
        this.charge(total);
        f.get(this.next).set(this.pc).br(this.exit);
        return;
    }
    // A conditional branch.
    const fall = this.after(s);
    if (op >>> 26 === 0x11) {
      this.checkFpu();
    }
    if (isLikely(op)) {
      // The slot belongs to the taken path only.
      this.test(op);
      this.inside(() => {
        doSlot(() => f.i32(s.target));
        this.charge(total);
        this.jumpOrIdle(i, s);
      });
      this.charge(total - cyclesOf(slot));
      this.jump(i, fall);
      return;
    }
    // Test after the slot if that makes no difference: the comparison and
    // the jump then become one instruction.
    const wrote = simpleTarget(slot);
    const late = wrote >= 0 && (op >>> 26 === 0x11 || wrote === 0 || (wrote !== rs && wrote !== ((op >>> 16) & 31)));
    if (!late) {
      this.test(op);
      f.set(this.taken);
    }
    doSlot(() => f.i32(s.target).i32(fall).get(this.taken).op(Op.select));
    this.charge(total);
    if (late) this.test(op);
    else f.get(this.taken);
    this.inside(() => this.jumpOrIdle(i, s));
    this.jump(i, fall);
  }

  /** A taken branch. Idle loops go through finish(), which skips time. */
  private jumpOrIdle(i: number, s: Segment): void {
    if (s.target === s.pc && isIdleLoop(s.ops)) {
      this.f.i32(IDLE | s.ops.length).set(this.info);
      this.leave(s.target);
    } else this.jump(i, s.target);
  }

  /** Push a branch's condition. */
  private test(op: number): void {
    const { f } = this;
    const rs = (op >>> 21) & 31;
    const rt = (op >>> 16) & 31;
    const zero = (compare: number, equal: number): void => {
      this.push(rs);
      if (equal) f.op(equal);
      else f.i64(0).op(compare);
    };
    switch (op >>> 26) {
      case 0x01: zero(rt & 1 ? Op.i64_ge_s : Op.i64_lt_s, 0); return;
      case 0x06: case 0x16: zero(Op.i64_le_s, 0); return;
      case 0x07: case 0x17: zero(Op.i64_gt_s, 0); return;
      case 0x11: // BC1F, BC1T
        if (this.conditionHeld) f.get(this.condition);
        else f.i32(0).mem(Mem.i32_load, CPU_FCR31).i32(CONDITION).op(Op.i32_and);
        if (!(op & 0x10000)) f.op(Op.i32_eqz);
        return;
    }
    const equal = !((op >>> 26) & 1);
    if (rt === 0 || rs === 0) {
      this.push(rs || rt);
      f.op(Op.i64_eqz);
      if (!equal) f.op(Op.i32_eqz);
    } else {
      this.push(rs);
      this.push(rt);
      f.op(equal ? Op.i64_eq : Op.i64_ne);
    }
  }

  // ---- registers -----------------------------------------------------------------

  /** Give the registers an instruction names a local each. A few more
   *  than it uses (LUI's rs) does no harm. */
  private noteRegisters(op: number): void {
    const major = op >>> 26;
    const rs = (op >>> 21) & 31;
    const rt = (op >>> 16) & 31;
    const rd = (op >>> 11) & 31;
    const use = (r: number, write = false): void => {
      if (r === 0) return;
      if (!this.regs.has(r)) this.regs.set(r, this.f.local(I64));
      if (write) this.changed.add(r);
    };
    if (!isNative(op)) return;
    switch (major) {
      case 0x00: {
        const fn = op & 0x3f;
        if (rs) use(rs);
        use(rt);
        use(rd, true);
        if (fn >= 0x10 && fn <= 0x1b) {
          const moves = fn < 0x14;
          if (!moves || fn < 0x12) use(HI, !moves || fn === 0x11);
          if (!moves || fn >= 0x12) use(LO, !moves || fn === 0x13);
        }
        return;
      }
      case 0x02: return;
      case 0x03: use(31, true); return;
      case 0x10: use(rt, true); return;
      case 0x11: if (rs < 8) use(rt, rs < 4); return;
      case 0x31: case 0x35: case 0x39: case 0x3d: use(rs); return;
    }
    use(rs);
    const writes = (major >= 0x08 && major <= 0x0f) || major === 0x19 || (major >= 0x20 && major <= 0x27) || major === 0x37;
    if (major !== 0x01 && major !== 0x2f) use(rt, writes);
  }

  /** Push a register, all 64 bits. */
  private push(r: number): void {
    const constant = r === 0 ? 0 : this.known.get(r);
    if (constant !== undefined) this.f.i64(constant);
    else this.f.get(this.regs.get(r)!);
  }

  /** Push the low 32 bits. */
  private low(r: number): void {
    const constant = r === 0 ? 0 : this.known.get(r);
    if (constant !== undefined) this.f.i32(constant);
    else this.f.get(this.regs.get(r)!).op(Op.i32_wrap_i64);
  }

  /** Pop into a register. */
  private pop(r: number): void {
    if (r === 0) {
      this.f.op(Op.drop);
      return;
    }
    this.known.delete(r);
    this.aligned.delete(r);
    this.f.set(this.regs.get(r)!);
  }

  /** Pop a 32-bit result: registers hold those sign-extended. */
  private pop32(r: number): void {
    this.f.op(Op.i64_extend_i32_s);
    this.pop(r);
  }

  /**
   * A register whose value is known while compiling. Addresses are built from
   * two instructions, LUI for the upper half and ADDIU or the load itself for
   * the lower, so this finds out where many loads go, and an access to a
   * known place in RDRAM needs no map and no checks.
   */
  private setConstant(r: number, v: number): void {
    this.f.i64(v | 0);
    this.pop(r);
    if (r) this.known.set(r, v | 0);
  }

  // ---- memory --------------------------------------------------------------------

  /** Tell the rest of the machine what time it is... */
  private syncTime(): void {
    const { f, spent } = this;
    f.i32(0).get(this.left);
    if (spent) f.i32(spent).op(Op.i32_sub);
    f.mem(Mem.i32_store, CPU_LEFT);
  }
  /** ...and hear whether the next event has moved. */
  private resyncTime(): void {
    const { f, spent } = this;
    f.i32(0).mem(Mem.i32_load, CPU_LEFT);
    if (spent) f.i32(spent).op(Op.i32_add);
    f.set(this.left);
  }

  /** Put rs + imm in `addr`, or return it if it is known already. */
  private address(rs: number, imm: number): number | null {
    const base = rs === 0 ? 0 : this.known.get(rs);
    if (base !== undefined) {
      this.f.i32(base + imm).set(this.addr);
      return (base + imm) >>> 0;
    }
    this.low(rs);
    if (imm) this.f.i32(imm).op(Op.i32_add);
    this.f.set(this.addr);
    return null;
  }

  /** Is rs + imm certain to be a multiple of `size`? */
  private isAligned(rs: number, imm: number, size: number): boolean {
    const known = this.aligned.get(rs);
    return size === 1 || (known !== undefined && known.size >= size && (known.offset + imm) % size === 0);
  }

  /**
   * The common part of loads and stores: `fast`, which finds the offset in
   * linear memory on the stack, or `slow`. Both leave a `type`, if given.
   *
   * The map has an entry for every page: 0 for one with anything special
   * about it, otherwise what to add to the address.
   */
  private access(
    rs: number, imm: number, size: number, flip: number, map: number, type: ValType | undefined,
    fast: Emit, slow: Emit,
  ): void {
    const { f } = this;
    const constant = this.address(rs, imm);
    const direct = constant !== null && constant >= 0x80000000 && constant < 0xc0000000;
    if (constant !== null && (constant % size || (direct && (constant & 0x1fffffff) >= RDRAM_SIZE))) {
      slow(); // a hardware register, as a rule
      return;
    }
    if (direct && map === CPU_LOAD_MAP) { // RDRAM can always be read
      f.i32((constant & 0x1fffffff) ^ flip);
      fast();
      return;
    }
    if (constant !== null) f.i32(0).mem(Mem.i32_load, map + (constant >>> 12) * 4);
    else f.get(this.addr).i32(12).op(Op.i32_shr_u).i32(2).op(Op.i32_shl).mem(Mem.i32_load, map);
    f.tee(this.map);
    if (constant === null && !this.isAligned(rs, imm, size)) {
      f.i32(0).op(Op.i32_ne).get(this.addr).i32(size - 1).op(Op.i32_and, Op.i32_eqz, Op.i32_and);
      // Past this point it is, or we have bailed.
      if (rs) this.aligned.set(rs, { size, offset: ((-imm % size) + size) % size });
    }
    f.if_(type);
    f.get(this.addr).get(this.map).op(Op.i32_add);
    if (flip) f.i32(flip).op(Op.i32_xor);
    fast();
    f.else_();
    slow();
    f.end();
  }

  /** `flip` finds a part of a word (see memory.ts, "Byte order"). */
  private load(op: number, size: number, flip: number, type: ValType, code: readonly [number, number]): void {
    const { f } = this;
    this.access((op >>> 21) & 31, (op << 16) >> 16, size, flip, CPU_LOAD_MAP, type,
      () => {
        f.mem(code, 0);
        if (size === 8) f.i64(32).op(Op.i64_rotl); // high word comes first
      },
      () => this.slowLoad(op >>> 26, type));
  }

  private slowLoad(major: number, type: ValType): void {
    const { f } = this;
    this.syncTime();
    f.get(this.addr).i32(major).call(READ).if_();
    this.bail();
    f.end();
    this.resyncTime();
    f.i32(0).mem(type === F32 ? Mem.f32_load : type === I32 ? Mem.i32_load : Mem.i64_load, CPU_VALUE);
  }

  /** `value` pushes what to store, of a kind that fits `code`. */
  private store(op: number, size: number, flip: number, code: readonly [number, number], value: Emit): void {
    const { f } = this;
    const float = code === Mem.f32_store;
    this.access((op >>> 21) & 31, (op << 16) >> 16, size, flip, CPU_STORE_MAP, undefined,
      () => {
        value();
        if (size === 8) f.i64(32).op(Op.i64_rotl);
        f.mem(code, 0);
      },
      () => {
        f.i32(0);
        value();
        f.mem(float ? Mem.f32_store : Mem.i64_store, CPU_VALUE);
        this.syncTime();
        f.get(this.addr).i32(op >>> 26).call(WRITE).tee(this.a).if_();
        f.get(this.a).i32(1).op(Op.i32_eq).if_();
        this.bail();
        f.end();
        // It may have overwritten this very code.
        this.resyncTime();
        this.bail(true);
        f.end();
        this.resyncTime();
      });
  }

  /** LWL and LWR: merge part of a word into a register. */
  private loadSide(op: number, right: boolean): void {
    const { f, a, b, addr } = this;
    const rt = (op >>> 16) & 31;
    this.sideAddress(op, right);
    f.get(addr).i32(12).op(Op.i32_shr_u).i32(2).op(Op.i32_shl).mem(Mem.i32_load, CPU_LOAD_MAP).tee(this.map);
    f.if_(I32);
    f.get(addr).get(this.map).op(Op.i32_add).mem(Mem.i32_load, 0);
    f.else_();
    this.slowLoad(0x23, I32);
    f.end();
    f.set(b);
    const shift = right ? Op.i32_shr_u : Op.i32_shl;
    f.get(b).get(a).op(shift);
    this.low(rt);
    f.i32(-1).get(a).op(shift).i32(-1).op(Op.i32_xor, Op.i32_and, Op.i32_or);
    this.pop32(rt);
  }

  /** SWL and SWR. Anything out of the ordinary is the interpreter's. */
  private storeSide(op: number, right: boolean): void {
    const { f, a, addr } = this;
    this.sideAddress(op, right);
    f.get(addr).i32(12).op(Op.i32_shr_u).i32(2).op(Op.i32_shl).mem(Mem.i32_load, CPU_STORE_MAP).tee(this.map);
    f.op(Op.i32_eqz).if_();
    this.bail();
    f.end();
    const shift = right ? Op.i32_shl : Op.i32_shr_u;
    f.get(addr).get(this.map).op(Op.i32_add).tee(addr);
    f.get(addr).mem(Mem.i32_load, 0);
    f.i32(-1).get(a).op(shift).i32(-1).op(Op.i32_xor, Op.i32_and);
    this.low((op >>> 16) & 31);
    f.get(a).op(shift, Op.i32_or).mem(Mem.i32_store, 0);
  }

  /** The word's address in `addr`, how far to shift it in `a`. */
  private sideAddress(op: number, right: boolean): void {
    const { f, a, addr } = this;
    this.address((op >>> 21) & 31, (op << 16) >> 16);
    f.get(addr).i32(3).op(Op.i32_and).i32(3).op(Op.i32_shl).set(a);
    if (right) f.i32(24).get(a).op(Op.i32_sub).set(a);
    f.get(addr).i32(-4).op(Op.i32_and).set(addr);
  }

  // ---- instructions --------------------------------------------------------------

  /**
   * One instruction. Registers have 64 bits, but nearly all code is 32-bit
   * code: those instructions take the low half and leave a result that is
   * sign-extended to 64, which is why wrap and extend are everywhere. They
   * are cheap: on ARM and x86 the low half of a register can be used
   * directly, and extending is one simple instruction at most.
   */
  private instruction(op: number): void {
    const { f } = this;
    const rs = (op >>> 21) & 31;
    const rt = (op >>> 16) & 31;
    const imm = (op << 16) >> 16;
    const immU = op & 0xffff;
    switch (op >>> 26) {
      case 0x00: this.special(op); return;
      case 0x08: this.addChecked(rs, () => f.i32(imm), rt, false); return; // ADDI
      case 0x09: { // ADDIU
        if (!rt) return;
        const base = rs === 0 ? 0 : this.known.get(rs);
        if (base !== undefined) {
          this.setConstant(rt, base + imm);
          return;
        }
        const known = this.aligned.get(rs);
        this.low(rs);
        if (imm) f.i32(imm).op(Op.i32_add);
        this.pop32(rt);
        if (known) this.aligned.set(rt, { size: known.size, offset: (((known.offset + imm) % known.size) + known.size) % known.size });
        return;
      }
      case 0x0a: case 0x0b: // SLTI, SLTIU
        this.push(rs);
        f.i64(imm).op(op >>> 26 === 0x0a ? Op.i64_lt_s : Op.i64_lt_u, Op.i64_extend_i32_u);
        this.pop(rt);
        return;
      case 0x0c: case 0x0d: case 0x0e: { // ANDI, ORI, XORI
        const base = rs === 0 ? 0 : this.known.get(rs);
        if (base !== undefined) {
          this.setConstant(rt, op >>> 26 === 0x0c ? base & immU : op >>> 26 === 0x0d ? base | immU : base ^ immU);
          return;
        }
        this.push(rs);
        f.i64(immU).op(op >>> 26 === 0x0c ? Op.i64_and : op >>> 26 === 0x0d ? Op.i64_or : Op.i64_xor);
        this.pop(rt);
        return;
      }
      case 0x0f: this.setConstant(rt, imm << 16); return; // LUI
      case 0x10: { // MFC0
        const reg = (op >>> 11) & 31;
        if (reg === 9 || reg === 1) { // Count and Random depend on the time
          this.syncTime();
          f.i32(reg).call(MFC0);
        } else f.i32(0).mem(Mem.i32_load, CPU_COP0 + 4 * reg);
        this.pop32(rt);
        return;
      }
      case 0x11: this.cop1(op); return;
      case 0x19: this.push(rs); f.i64(imm).op(Op.i64_add); this.pop(rt); return; // DADDIU
      case 0x20: this.load(op, 1, 3, I64, Mem.i64_load8_s); this.pop(rt); return; // LB
      case 0x21: this.load(op, 2, 2, I64, Mem.i64_load16_s); this.pop(rt); return; // LH
      case 0x22: this.loadSide(op, false); return; // LWL
      case 0x23: this.load(op, 4, 0, I64, Mem.i64_load32_s); this.pop(rt); return; // LW
      case 0x24: this.load(op, 1, 3, I64, Mem.i64_load8_u); this.pop(rt); return; // LBU
      case 0x25: this.load(op, 2, 2, I64, Mem.i64_load16_u); this.pop(rt); return; // LHU
      case 0x26: this.loadSide(op, true); return; // LWR
      case 0x27: this.load(op, 4, 0, I64, Mem.i64_load32_u); this.pop(rt); return; // LWU
      case 0x28: this.store(op, 1, 3, Mem.i64_store8, () => this.push(rt)); return; // SB
      case 0x29: this.store(op, 2, 2, Mem.i64_store16, () => this.push(rt)); return; // SH
      case 0x2a: this.storeSide(op, false); return; // SWL
      case 0x2b: this.store(op, 4, 0, Mem.i64_store32, () => this.push(rt)); return; // SW
      case 0x2e: this.storeSide(op, true); return; // SWR
      case 0x2f: return; // CACHE: there are none
      case 0x31: // LWC1
        this.checkFpu();
        this.load(op, 4, 0, F32, Mem.f32_load);
        this.writeCell(this.word(rt), F32);
        return;
      case 0x35: // LDC1
        this.checkFpu();
        this.load(op, 8, 0, I64, Mem.i64_load);
        f.op(Op.f64_reinterpret_i64);
        this.writeCell(this.double(rt), F64);
        return;
      case 0x37: this.load(op, 8, 0, I64, Mem.i64_load); this.pop(rt); return; // LD
      case 0x39: // SWC1
        this.checkFpu();
        this.holdCell(this.word(rt), F32);
        this.store(op, 4, 0, Mem.f32_store, () => this.readCell(this.word(rt), F32));
        return;
      case 0x3d: // SDC1
        this.checkFpu();
        this.holdCell(this.double(rt), F64);
        this.store(op, 8, 0, Mem.i64_store, () => {
          this.readCell(this.double(rt), F64);
          f.op(Op.i64_reinterpret_f64);
        });
        return;
      case 0x3f: this.store(op, 8, 0, Mem.i64_store, () => this.push(rt)); return; // SD
    }
    throw new Error(`cpu compiler: unexpected instruction ${op.toString(16)}`);
  }

  /** ADD, ADDI, SUB: signed overflow is an exception. */
  private addChecked(rs: number, other: Emit, rd: number, subtract: boolean): void {
    const { f, a, b } = this;
    this.low(rs);
    f.set(a);
    other();
    f.set(b);
    // Overflow: the operands' signs (dis)agree, and the result's differs.
    f.get(a).get(b).op(subtract ? Op.i32_sub : Op.i32_add).tee(this.addr);
    f.get(a).op(Op.i32_xor).get(a).get(b).op(Op.i32_xor);
    if (!subtract) f.i32(-1).op(Op.i32_xor);
    f.op(Op.i32_and).i32(0).op(Op.i32_lt_s).if_();
    this.bail();
    f.end();
    f.get(this.addr);
    this.pop32(rd);
  }

  /** Major opcode 0: register to register. */
  private special(op: number): void {
    const { f, a, b } = this;
    const rs = (op >>> 21) & 31;
    const rt = (op >>> 16) & 31;
    const rd = (op >>> 11) & 31;
    const sa = (op >>> 6) & 31;
    const fn = op & 0x3f;
    const three = (code: number): void => { // 64-bit rd = rs op rt
      this.push(rs);
      this.push(rt);
      f.op(code);
      this.pop(rd);
    };
    const shift = (code: number, amount: number): void => {
      this.push(rt);
      f.i64(amount).op(code);
      this.pop(rd);
    };
    if (rd === 0 && !(fn >= 0x10 && fn <= 0x1b) && fn !== 0x20 && fn !== 0x22) return; // NOP and relatives
    switch (fn) {
      case 0x00: case 0x02: case 0x03: // SLL, SRL, SRA
        this.low(rt);
        if (sa) f.i32(sa).op(fn === 0x00 ? Op.i32_shl : fn === 0x02 ? Op.i32_shr_u : Op.i32_shr_s);
        this.pop32(rd);
        return;
      case 0x04: case 0x06: case 0x07: // SLLV, SRLV, SRAV
        this.low(rt);
        this.low(rs);
        f.op(fn === 0x04 ? Op.i32_shl : fn === 0x06 ? Op.i32_shr_u : Op.i32_shr_s);
        this.pop32(rd);
        return;
      case 0x0f: return; // SYNC
      case 0x10: this.push(HI); this.pop(rd); return; // MFHI
      case 0x11: this.push(rs); this.pop(HI); return; // MTHI
      case 0x12: this.push(LO); this.pop(rd); return; // MFLO
      case 0x13: this.push(rs); this.pop(LO); return; // MTLO
      case 0x14: case 0x16: case 0x17: // DSLLV, DSRLV, DSRAV
        this.push(rt);
        this.push(rs);
        f.op(fn === 0x14 ? Op.i64_shl : fn === 0x16 ? Op.i64_shr_u : Op.i64_shr_s);
        this.pop(rd);
        return;
      // The product has 64 bits and doesn't fit in a register that 32-bit
      // code can read, so MIPS has HI and LO for its halves.
      case 0x18: case 0x19: { // MULT, MULTU
        const extend = fn === 0x18 ? Op.i64_extend_i32_s : Op.i64_extend_i32_u;
        this.low(rs);
        f.op(extend);
        this.low(rt);
        f.op(extend, Op.i64_mul).tee(this.wide);
        f.op(Op.i32_wrap_i64);
        this.pop32(LO);
        f.get(this.wide).i64(32).op(Op.i64_shr_s);
        this.pop(HI);
        return;
      }
      case 0x1a: case 0x1b: { // DIV, DIVU
        const signed = fn === 0x1a;
        this.low(rs);
        f.set(a);
        this.low(rt);
        f.set(b);
        f.get(b).op(Op.i32_eqz).if_(); // no exception, but defined results
        if (signed) f.i32(1).i32(-1).get(a).i32(0).op(Op.i32_lt_s, Op.select);
        else f.i32(-1);
        this.pop32(LO);
        f.get(a);
        this.pop32(HI);
        f.else_();
        if (signed) { // Wasm traps on the one quotient that overflows
          f.get(b).i32(-1).op(Op.i32_eq).if_();
          f.i32(0).get(a).op(Op.i32_sub);
          this.pop32(LO);
          f.i32(0);
          this.pop32(HI);
          f.else_();
        }
        f.get(a).get(b).op(signed ? Op.i32_div_s : Op.i32_div_u);
        this.pop32(LO);
        f.get(a).get(b).op(signed ? Op.i32_rem_s : Op.i32_rem_u);
        this.pop32(HI);
        if (signed) f.end();
        f.end();
        return;
      }
      case 0x20: this.addChecked(rs, () => this.low(rt), rd, false); return; // ADD
      case 0x22: this.addChecked(rs, () => this.low(rt), rd, true); return; // SUB
      case 0x21: case 0x23: // ADDU, SUBU
        this.low(rs);
        this.low(rt);
        f.op(fn === 0x21 ? Op.i32_add : Op.i32_sub);
        this.pop32(rd);
        return;
      case 0x24: three(Op.i64_and); return; // AND
      case 0x25: // OR, usually just a move
        if (rt === 0 || rs === 0) {
          this.push(rs || rt);
          this.pop(rd);
        } else three(Op.i64_or);
        return;
      case 0x26: three(Op.i64_xor); return; // XOR
      case 0x27: // NOR
        this.push(rs);
        this.push(rt);
        f.op(Op.i64_or).i64(-1).op(Op.i64_xor);
        this.pop(rd);
        return;
      case 0x2a: case 0x2b: // SLT, SLTU
        this.push(rs);
        this.push(rt);
        f.op(fn === 0x2a ? Op.i64_lt_s : Op.i64_lt_u, Op.i64_extend_i32_u);
        this.pop(rd);
        return;
      case 0x2d: three(Op.i64_add); return; // DADDU
      case 0x2f: three(Op.i64_sub); return; // DSUBU
      case 0x38: shift(Op.i64_shl, sa); return; // DSLL
      case 0x3a: shift(Op.i64_shr_u, sa); return; // DSRL
      case 0x3b: shift(Op.i64_shr_s, sa); return; // DSRA
      case 0x3c: shift(Op.i64_shl, sa + 32); return; // DSLL32
      case 0x3e: shift(Op.i64_shr_u, sa + 32); return; // DSRL32
      case 0x3f: shift(Op.i64_shr_s, sa + 32); return; // DSRA32
    }
  }

  // ---- FPU -----------------------------------------------------------------------
  //
  // FPU registers stay in memory: how they overlap depends on FR and on
  // the format each instruction uses. Values that were just read or
  // written are also kept in locals, until the segment ends.

  /** Status.CU1 can only change where a region is left. */
  private checkFpu(): void {
    if (this.fpuChecked) return;
    this.fpuChecked = true;
    this.f.get(this.cu1).op(Op.i32_eqz).if_();
    this.bail();
    this.f.end();
  }

  /** Which 32-bit half a register number means, by format (see the same
   *  functions in ../cpu/cop1.ts). */
  private word(i: number): number {
    return this.fr ? 2 * i : 2 * (i & ~1) + (i & 1);
  }
  private single(i: number): number {
    return this.fr ? 2 * i : 2 * (i & ~1);
  }
  private double(i: number): number {
    return this.single(i);
  }

  private cellLocal(cell: number, type: ValType): number {
    const key = `${cell}:${type}`;
    let local = this.cellLocals.get(key);
    if (local === undefined) this.cellLocals.set(key, (local = this.f.local(type)));
    return local;
  }

  /** Push an FPU register as F32, F64 or I32. */
  private readCell(cell: number, type: ValType): void {
    const { f } = this;
    const held = this.cells.get(cell);
    if (held && held.type === type) {
      f.get(held.local);
      return;
    }
    if (held && type !== F64 && held.type !== F64) {
      f.get(held.local).op(type === F32 ? Op.f32_reinterpret_i32 : Op.i32_reinterpret_f32);
      return;
    }
    f.i32(0).mem(type === F32 ? Mem.f32_load : type === F64 ? Mem.f64_load : Mem.i32_load, CPU_FPR + 4 * cell);
    if (held) return;
    const local = this.cellLocal(cell, type);
    f.tee(local);
    this.cells.set(cell, { type, local });
  }

  /** Read an FPU register ahead of code that may be skipped. */
  private holdCell(cell: number, type: ValType): void {
    if (this.cells.has(cell)) return;
    this.readCell(cell, type);
    this.f.op(Op.drop);
  }

  /** Pop into an FPU register. */
  private writeCell(cell: number, type: ValType): void {
    const { f } = this;
    const local = this.cellLocal(cell, type);
    f.set(local).i32(0).get(local);
    f.mem(type === F32 ? Mem.f32_store : type === F64 ? Mem.f64_store : Mem.i32_store, CPU_FPR + 4 * cell);
    // A double also covers the next half; a half may be part of a double.
    if (type === F64) this.cells.delete(cell + 1);
    else if (cell & 1 && this.cells.get(cell - 1)?.type === F64) this.cells.delete(cell - 1);
    this.cells.set(cell, { type, local });
  }

  /** The same for a computed value: any NaN becomes the VR4300's own. */
  private writeResult(cell: number, double: boolean): void {
    const { f } = this;
    const type = double ? F64 : F32;
    const local = this.cellLocal(cell, type);
    // A NaN is the only value that isn't equal to itself. Which NaN an
    // operation gives is one of the few things WebAssembly leaves open,
    // because processors differ. The VR4300 always gives the same one, and
    // the test costs little, as it is never true.
    f.tee(local).get(local).op(double ? Op.f64_ne : Op.f32_ne).if_();
    if (double) f.i64((BigInt(NAN_D_HI) << 32n) | BigInt(NAN_D_LO)).op(Op.f64_reinterpret_i64);
    else f.i32(NAN_S).op(Op.f32_reinterpret_i32);
    f.set(local).end().get(local);
    this.writeCell(cell, type);
  }

  /**
   * The FPU. Wasm's float arithmetic is IEEE 754 like the VR4300's, down to
   * the last bit, in the rounding mode everybody uses (to nearest). There is
   * no way to select another one, so instructions with one of their own are
   * built from f32.floor and the like, and for arithmetic we don't have the
   * others.
   */
  private cop1(op: number): void {
    const { f } = this;
    const fmt = (op >>> 21) & 31;
    const ft = (op >>> 16) & 31;
    const fs = (op >>> 11) & 31;
    const fd = (op >>> 6) & 31;
    const fn = op & 0x3f;
    this.checkFpu();
    switch (fmt) {
      case 0x00: this.readCell(this.word(fs), I32); this.pop32(ft); return; // MFC1
      case 0x01: // DMFC1
        this.readCell(this.double(fs), F64);
        f.op(Op.i64_reinterpret_f64);
        this.pop(ft);
        return;
      case 0x02: // CFC1
        if (fs === 31) f.i32(0).mem(Mem.i32_load, CPU_FCR31);
        else f.i32(fs === 0 ? 0xb00 : 0);
        this.pop32(ft);
        return;
      case 0x04: this.low(ft); this.writeCell(this.word(fs), I32); return; // MTC1
      case 0x05: // DMTC1
        this.push(ft);
        f.op(Op.f64_reinterpret_i64);
        this.writeCell(this.double(fs), F64);
        return;
      case 0x06: // CTC1
        if (fs !== 31) return;
        f.i32(0);
        this.low(ft);
        f.mem(Mem.i32_store, CPU_FCR31);
        this.conditionHeld = false;
        return;
      case 0x14: // from a 32-bit integer
        this.readCell(this.word(fs), I32);
        f.op(fn === 0x20 ? Op.f32_convert_i32_s : Op.f64_convert_i32_s);
        this.writeCell(this.single(fd), fn === 0x20 ? F32 : F64);
        return;
    }
    const double = fmt === 0x11;
    const type = double ? F64 : F32;
    const a = this.single(fs);
    const b = this.single(ft);
    const d = this.single(fd);
    const pick = (single: number, wide: number): number => (double ? wide : single);
    const two = (code: number): void => {
      this.readCell(a, type);
      this.readCell(b, type);
      f.op(code);
      this.writeResult(d, double);
    };
    switch (fn) {
      case 0x00: two(pick(Op.f32_add, Op.f64_add)); return;
      case 0x01: two(pick(Op.f32_sub, Op.f64_sub)); return;
      case 0x02: two(pick(Op.f32_mul, Op.f64_mul)); return;
      case 0x03: two(pick(Op.f32_div, Op.f64_div)); return;
      case 0x04: // SQRT
        this.readCell(a, type);
        f.op(pick(Op.f32_sqrt, Op.f64_sqrt));
        this.writeResult(d, double);
        return;
      case 0x05: // ABS, MOV, NEG: only bits move
        this.readCell(a, type);
        f.op(pick(Op.f32_abs, Op.f64_abs));
        this.writeCell(d, type);
        return;
      case 0x06: this.readCell(a, type); this.writeCell(d, type); return;
      case 0x07:
        this.readCell(a, type);
        f.op(pick(Op.f32_neg, Op.f64_neg));
        this.writeCell(d, type);
        return;
      case 0x0c: this.toInteger(a, fd, double, pick(Op.f32_nearest, Op.f64_nearest)); return; // ROUND.W
      case 0x0d: this.toInteger(a, fd, double, pick(Op.f32_trunc, Op.f64_trunc)); return; // TRUNC.W
      case 0x0e: this.toInteger(a, fd, double, pick(Op.f32_ceil, Op.f64_ceil)); return; // CEIL.W
      case 0x0f: this.toInteger(a, fd, double, pick(Op.f32_floor, Op.f64_floor)); return; // FLOOR.W
      case 0x24: this.toInteger(a, fd, double, 0); return; // CVT.W
      case 0x20: // CVT.S from a double
        this.readCell(a, F64);
        f.op(Op.f32_demote_f64);
        this.writeResult(d, false);
        return;
      case 0x21: // CVT.D from a single
        this.readCell(a, F32);
        f.op(Op.f64_promote_f32);
        this.writeResult(d, true);
        return;
    }
    // C.cond: any of "less", "equal", "unordered", by the low three bits.
    const both = (code: number): void => {
      this.readCell(a, type);
      this.readCell(b, type);
      f.op(code);
    };
    f.i32(0);
    if (fn & 4) {
      both(pick(Op.f32_lt, Op.f64_lt));
      f.op(Op.i32_or);
    }
    if (fn & 2) {
      both(pick(Op.f32_eq, Op.f64_eq));
      f.op(Op.i32_or);
    }
    if (fn & 1) {
      for (const cell of [a, b]) {
        this.readCell(cell, type);
        this.readCell(cell, type);
        f.op(pick(Op.f32_ne, Op.f64_ne), Op.i32_or);
      }
    }
    f.set(this.condition);
    f.i32(0).i32(0).mem(Mem.i32_load, CPU_FCR31).i32(~CONDITION).op(Op.i32_and);
    f.get(this.condition).i32(23).op(Op.i32_shl, Op.i32_or).mem(Mem.i32_store, CPU_FCR31);
    this.conditionHeld = true;
  }

  /** Float to 32-bit integer. `round` is an instruction, or 0 to go by
   *  FCR31's rounding mode. */
  private toInteger(from: number, fd: number, double: boolean, round: number): void {
    const { f } = this;
    const type = double ? F64 : F32;
    const value = this.cellLocal(-1, type);
    this.readCell(from, type);
    if (round) f.op(round).set(value);
    else {
      f.set(value);
      // Modes: 0 nearest, 1 towards zero. The others are rare.
      f.i32(0).mem(Mem.i32_load, CPU_FCR31).i32(3).op(Op.i32_and).tee(this.a).i32(1).op(Op.i32_gt_u).if_();
      this.bail();
      f.end();
      f.get(value).op(double ? Op.f64_trunc : Op.f32_trunc);
      f.get(value).op(double ? Op.f64_nearest : Op.f32_nearest);
      f.get(this.a).op(Op.select).set(value);
    }
    // Out of range is too rare to spell out what the interpreter does.
    f.get(value).op(double ? Op.f64_abs : Op.f32_abs);
    if (double) f.i32(0x7fffffff).op(Op.f64_convert_i32_s, Op.f64_lt);
    else f.i32(0x7fffffff).op(Op.f32_convert_i32_s, Op.f32_lt); // 2^31 as a single
    f.op(Op.i32_eqz).if_();
    this.bail();
    f.end();
    f.get(value).truncToI32(double);
    this.writeCell(this.word(fd), I32);
  }
}
