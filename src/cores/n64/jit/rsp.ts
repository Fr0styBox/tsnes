/**
 * RSP recompiler: microcode → WebAssembly SIMD.
 *
 * The RSP is a near-perfect fit. Its vector registers are eight 16-bit
 * lanes, exactly an i16x8, and its programs are tiny (IMEM is 4KB), so
 * the whole of IMEM becomes ONE Wasm function. All RSP registers live in
 * Wasm locals for as long as it runs, which lets the browser's compiler
 * keep them in real registers across the microcode's loops.
 *
 * == Shape of the generated function ==
 *
 *   run(pc, n, budget) → n          n counts executed instructions
 *     load registers from memory
 *     loop
 *       jump table on pc            one entry per possible branch target
 *       ...code, in address order, falling through between entries...
 *     store registers, exit PC and exit reason
 *
 * The interpreter in ../rsp.ts is the definition of correct. It checks
 * its instruction budget after each branch's delay slot, so this does
 * too, and both therefore stop at the same instruction with the same
 * state. tests/n64-rsp-jit.spec.ts holds them to that.
 *
 * == The accumulator ==
 *
 * Each lane's 48-bit accumulator is kept as its upper 32 bits (two
 * i32x4: `aL` for lanes 0-3, `aH` for 4-7) and its low 16 (`aLo`, an
 * i16x8). Nearly every multiply returns "accumulator bits 16-47,
 * saturated to 16", and in this form that is a single narrowing
 * instruction. The architectural hi/mid/lo slices are only assembled
 * when something looks at them (VSAR, or leaving the function).
 *
 * Flags are kept as lane masks (all ones or all zeros), which is what
 * SIMD compares produce and selects consume.
 */

import {
  IMEM_BASE,
  RSP_ACC_HI,
  RSP_ACC_LO,
  RSP_ACC_MD,
  RSP_FLAGS,
  RSP_GPR,
  RSP_RCP_ROM,
  RSP_RSQ_ROM,
  RSP_VPR,
  SPMEM_BASE,
  type N64Memory,
} from "../memory";
import type { Rsp } from "../rsp";
import { buildModule, Func, I32, type ImportedFunc, type Label, Mem, Op, Simd as S, V128 } from "./wasm";

const EXIT_PC = RSP_FLAGS + 32;
const EXIT_REASON = RSP_FLAGS + 36;

/** Why compiled code returned. */
const enum Exit {
  /** Budget used up, or the RSP stopped. */
  Done = 0,
  /** Jumped somewhere we have no entry point for. */
  Miss = 1,
  /** IMEM was overwritten: this code may no longer be what's there. */
  Imem = 2,
  /** The next block needs the interpreter. */
  Bail = 3,
}

/**
 * What the generated code calls for things it doesn't do itself. Leaving Wasm
 * for JavaScript costs more than an ordinary call, and registers that the
 * other side needs have to be written back to memory first, so this is for
 * what is rare (misaligned addresses, odd element numbers) or has effects on
 * the rest of the machine (the COP0 registers, which start DMA and the RDP).
 */
const IMPORTS: readonly ImportedFunc[] = [
  { name: "mfc0", params: [I32], results: [I32] },
  { name: "mtc0", params: [I32, I32], results: [I32] },
  { name: "brk", params: [], results: [] },
  { name: "lw", params: [I32], results: [I32] },
  { name: "lh", params: [I32], results: [I32] },
  { name: "sw", params: [I32, I32], results: [] },
  { name: "sh", params: [I32, I32], results: [] },
  { name: "lwc2", params: [I32, I32], results: [] },
  { name: "swc2", params: [I32, I32], results: [] },
  { name: "vop", params: [I32], results: [] },
];
/** Wasm calls functions by number, imports first. */
const fn = (name: string): number => {
  const i = IMPORTS.findIndex((f) => f.name === name);
  if (i < 0) throw new Error(name);
  return i;
};
const FN_RCP = IMPORTS.length; // first function defined in the module

/**
 * What an exported function looks like from JavaScript: ordinary, with i32
 * parameters as numbers.
 */
type Run = (pc: number, n: number, budget: number) => number;

/** Flags per IMEM word. */
const USED = 1; //  part of the code: the program depends on its value
const ENTRY = 2; // execution can arrive here from elsewhere

/**
 * A piece of microcode: all the code reachable from the places it has
 * been entered at so far.
 *
 * IMEM usually holds more than that. Games load 4KB whatever the size
 * of the code, so it ends in leftovers and data, some of which change
 * every frame. Only the words that can execute identify a program.
 */
class Program {
  readonly words = new Uint32Array(1024); // valid where USED
  readonly flags = new Uint8Array(1024);
  run: Run | null = null;
  /** Instructions interpreted since the last compile. */
  heat = 0;
  /** Has entry points that `run` doesn't know. */
  stale = true;

  matches(imem: Uint32Array): boolean {
    const { words, flags } = this;
    for (let i = 0; i < 1024; i++) if (flags[i] && words[i] !== imem[i]) return false;
    return true;
  }

  /** Add an entry point, and whatever can be reached from it. Targets of
   *  JR can't be seen from here; they get added when they are used. */
  enter(at: number, imem: Uint32Array): void {
    const { words, flags } = this;
    if (flags[at] & ENTRY) return;
    this.stale = true;
    const use = (i: number): number => {
      flags[i] |= USED;
      return (words[i] = imem[i]);
    };
    const work = [at];
    while (work.length) {
      let i = work.pop()!;
      if (flags[i] & ENTRY) continue;
      flags[i] |= ENTRY;
      for (;;) {
        const op = use(i);
        const kind = branchKind(op);
        if (kind) {
          // A branch in the delay slot is left to the interpreter.
          if (branchKind(use((i + 1) & 0x3ff))) break;
          if (kind !== 3) work.push(targetOf(op, i));
          if (kind === 1 || isCall(op)) work.push((i + 2) & 0x3ff);
          break;
        }
        if (isBreak(op)) break;
        i = (i + 1) & 0x3ff;
        if (i === 0 || mayStop(op)) work.push(i);
        if (i === 0 || mayStop(op) || flags[i] & ENTRY) break;
      }
    }
  }
}

/** Programs kept, most recently used first. */
const MAX_PROGRAMS = 64;

/** Wasm SIMD is newer than Wasm itself (Safari 16.4, 2023). */
export function simdSupported(): boolean {
  try {
    const f = new Func([], []);
    f.v128([0, 0, 0, 0, 0, 0, 0, 0]).op(Op.drop);
    return WebAssembly.validate(buildModule([], { f }, { pages: 1, shared: false }));
  } catch {
    return false;
  }
}

export class RspJit {
  private readonly programs: Program[] = [];
  private current: Program | null = null;
  private readonly imports: WebAssembly.Imports;
  private readonly fl: Int32Array;
  private readonly imem: Uint32Array;
  /** Compile once this many instructions have been interpreted that
   *  compiled code could have run. Compiling costs about as much time as
   *  interpreting this many, and waiting reveals more entry points. */
  hot = 10000;
  /** For tests and tuning. */
  readonly stats = { compiled: 0, interpreted: 0, executed: 0 };

  constructor(private readonly rsp: Rsp, private readonly mem: N64Memory) {
    const b = mem.memory.buffer;
    this.fl = new Int32Array(b, RSP_FLAGS, 16);
    this.imem = new Uint32Array(b, IMEM_BASE, 1024);
    this.imports = {
      env: {
        memory: mem.memory,
        mfc0: (reg: number) => rsp.mfc0(reg),
        mtc0: (reg: number, v: number) => {
          rsp.mtc0(reg, v >>> 0);
          return rsp.stopped || rsp.imemDirty ? 1 : 0;
        },
        brk: () => rsp.brk(),
        lw: (a: number) => rsp.dread32(a) | 0,
        lh: (a: number) => rsp.dread16(a),
        sw: (a: number, v: number) => rsp.dwrite32(a, v),
        sh: (a: number, v: number) => rsp.dwrite16(a, v),
        lwc2: (op: number, base: number) => rsp.lwc2(op, base),
        swc2: (op: number, base: number) => rsp.swc2(op, base),
        vop: (op: number) => rsp.vecOp(op),
      },
    };
  }

  /** Same contract as Rsp.run(). */
  run(budget: number): number {
    const { rsp, fl } = this;
    let n = 0;
    for (;;) {
      // Stopped between a branch and its delay slot (single-stepping, or
      // a chain of branches in delay slots): only the interpreter can
      // pick up from there.
      if (rsp.nextPc !== ((rsp.pc + 4) & 0xfff)) {
        n += this.interpret();
        if (rsp.stopped || n >= budget) break;
        continue;
      }
      const p = this.program();
      if (p.run) {
        n = p.run(rsp.pc, n, budget);
        rsp.pc = fl[8];
        rsp.nextPc = (rsp.pc + 4) & 0xfff;
        const why: Exit = fl[9];
        if (rsp.stopped || why === Exit.Done) break;
        // Mid-block, where the interpreter wouldn't check its budget.
        if (why === Exit.Imem) continue;
      }
      p.enter(rsp.pc >> 2, this.imem);
      const k = this.interpret();
      n += k;
      p.heat += k;
      if (p.stale && p.heat >= this.hot) this.compile(p);
      if (rsp.stopped || n >= budget) break;
    }
    this.stats.executed += n;
    return n;
  }

  private interpret(): number {
    const n = this.rsp.runBlock();
    this.stats.interpreted += n;
    return n;
  }

  /** The program in IMEM. Games keep swapping between a few pieces of
   *  microcode, so each is compiled once and kept. */
  private program(): Program {
    const { rsp, imem, programs } = this;
    if (!rsp.imemDirty && this.current) return this.current;
    rsp.imemDirty = false;
    const i = programs.findIndex((q) => q.matches(imem));
    const p = i < 0 ? new Program() : programs.splice(i, 1)[0];
    programs.unshift(p);
    if (programs.length > MAX_PROGRAMS) programs.pop();
    return (this.current = p);
  }

  /**
   * Bytes to running code. `Module` compiles, `Instance` connects the
   * imports. Both have asynchronous versions, which web pages are supposed to
   * use: on a page's main thread Chrome refused to do this for more than 4KB
   * at a time until version 115, when the limit became 8MB. The old function,
   * if there was one, is garbage collected.
   */
  private compile(p: Program): void {
    const instance = new WebAssembly.Instance(new WebAssembly.Module(compileRsp(p, this.mem)), this.imports);
    p.run = instance.exports.run as Run;
    p.heat = 0;
    p.stale = false;
    this.stats.compiled++;
  }
}

/** 0 not a branch, 1 conditional, 2 always taken to a fixed target,
 *  3 to a register. */
function branchKind(op: number): 0 | 1 | 2 | 3 {
  switch (op >>> 26) {
    case 0x00: return (op & 0x3e) === 0x08 ? 3 : 0; // JR, JALR
    case 0x01: { // BLTZ, BGEZ and their linking forms
      const rt = (op >>> 16) & 31;
      return (rt & 0x0e) === 0 ? 1 : 0;
    }
    case 0x02: case 0x03: return 2;
    case 0x04: case 0x05: case 0x06: case 0x07: return 1;
  }
  return 0;
}

/** JAL or JALR: execution comes back to the instruction after the slot.
 *  (The conditional linking branches count as conditional.) */
const isCall = (op: number): boolean => op >>> 26 === 3 || (op & 0xfc00003f) === 0x09;

/** BREAK. The bits between opcode and function are a free-form code. */
const isBreak = (op: number): boolean => op >>> 26 === 0 && (op & 0x3f) === 0x0d;

/** Instructions that may end the run: BREAK, or an MTC0 that halts the
 *  RSP or loads new code over this. */
const mayStop = (op: number): boolean => isBreak(op) || (op >>> 26 === 0x10 && ((op >>> 21) & 31) === 4);

/** Word index a fixed-target branch at word i goes to. */
function targetOf(op: number, i: number): number {
  if (op >>> 26 === 2 || op >>> 26 === 3) return op & 0x3ff;
  return (i + 1 + ((op << 16) >> 16)) & 0x3ff;
}

/** Halves of each 32-bit word swapped: memory order ↔ lane order. */
const SWAP16 = [1, 0, 3, 2, 5, 4, 7, 6];
const EVEN = [0, 2, 4, 6, 8, 10, 12, 14]; // low halves of two i32x4
const ODD = [1, 3, 5, 7, 9, 11, 13, 15]; //  high halves
const same = (v: number): number[] => new Array<number>(8).fill(v);

/**
 * A module of two functions. rcp() isn't exported in any special way:
 * everything is, and nobody calls it from outside.
 */
function compileRsp(p: Program, mem: N64Memory): Uint8Array<ArrayBuffer> {
  return buildModule(IMPORTS, { rcp: emitReciprocal(), run: new Compiler(p).build() }, mem);
}

/** rcp(input, isSqrt) → the 32-bit VRCP/VRSQ result; mirrors Rsp.vrcp. */
function emitReciprocal(): Func {
  // The chip looks up 512 values of 1/x (or 1/sqrt x) and gets the rest of
  // the range by shifting: normalize the input so that its top bit is set,
  // use the next nine bits as an index, and shift the table's 17-bit result
  // back by what the normalizing moved. For a square root the shift is
  // halved, and whether it was odd or even picks one of two interleaved
  // tables.
  const f = new Func([I32, I32], [I32]);
  const [input, sqrt] = [0, 1];
  const mask = f.local(I32);
  const data = f.local(I32);
  const shift = f.local(I32);
  const index = f.local(I32);
  f.get(input).i32(31).op(Op.i32_shr_s).set(mask);
  // |input|, except that below -32768 it is one less (a 32-bit input
  // gets the one's complement).
  f.get(input).get(mask).op(Op.i32_xor);
  f.get(mask).i32(0).get(input).i32(-32768).op(Op.i32_gt_s, Op.select, Op.i32_sub).set(data);
  f.get(data).op(Op.i32_eqz).if_();
  f.i32(0x7fffffff).op(Op.return_).end();
  f.get(input).i32(-32768).op(Op.i32_eq).if_();
  f.i32(0xffff0000).op(Op.return_).end();
  f.get(data).op(Op.i32_clz).set(shift);
  f.get(data).get(shift).op(Op.i32_shl).i32(0x7fc00000).op(Op.i32_and).i32(22).op(Op.i32_shr_u).set(index);
  f.get(sqrt).if_(I32);
  f.get(index).i32(0x1fe).op(Op.i32_and).get(shift).i32(1).op(Op.i32_and, Op.i32_or);
  f.i32(1).op(Op.i32_shl).mem(Mem.i32_load16_u, RSP_RSQ_ROM);
  f.i32(0x10000).op(Op.i32_or).i32(14).op(Op.i32_shl);
  f.i32(31).get(shift).op(Op.i32_sub).i32(1).op(Op.i32_shr_s, Op.i32_shr_s);
  f.else_();
  f.get(index).i32(1).op(Op.i32_shl).mem(Mem.i32_load16_u, RSP_RCP_ROM);
  f.i32(0x10000).op(Op.i32_or).i32(14).op(Op.i32_shl);
  f.i32(31).get(shift).op(Op.i32_sub, Op.i32_shr_s);
  f.end();
  f.get(mask).op(Op.i32_xor);
  return f;
}

/**
 * Writes run(). One instance per compilation; its fields are the function's
 * local variables and what is known at the current place.
 *
 * A word on locals. There are 32 scalar and 32 vector registers here, some
 * more for flags and scratch: over 80, far more than any processor has
 * registers. That is fine. The browser's compiler works out which are in use
 * at the same time ("liveness") and keeps the busy ones in registers, the
 * others on the stack.
 */
class Compiler {
  private readonly f = new Func([I32, I32, I32], [I32]);
  // Parameters.
  private readonly pc = 0;
  private readonly n = 1;
  private readonly budget = 2;
  // Locals.
  private readonly why = this.f.local(I32);
  private readonly taken = this.f.local(I32); // branch condition, held over the slot
  private readonly stop = this.f.local(I32); //  an MTC0/BREAK in the slot wants out
  private readonly a = this.f.local(I32); //     address scratch
  private readonly divIn = this.f.local(I32);
  private readonly divOut = this.f.local(I32);
  private readonly divDp = this.f.local(I32);
  private readonly gpr: number[] = [];
  private readonly vpr: number[] = [];
  private readonly aL = this.f.local(V128);
  private readonly aH = this.f.local(V128);
  private readonly aLo = this.f.local(V128);
  private readonly coL = this.f.local(V128); // VCO carry
  private readonly coH = this.f.local(V128); // VCO not-equal
  private readonly ccL = this.f.local(V128); // VCC low
  private readonly ccH = this.f.local(V128); // VCC high
  private readonly ce = this.f.local(V128); //  VCE
  private readonly s = this.f.local(V128); //   operands of the current op
  private readonly t = this.f.local(V128);
  private readonly x = this.f.local(V128); //   scratch
  private readonly y = this.f.local(V128);
  private readonly z = this.f.local(V128);

  private readonly words: Uint32Array;
  private readonly flags: Uint8Array;
  private readonly labels: (Label | null)[] = new Array<Label | null>(1024).fill(null);
  private top!: Label;
  private exit!: Label;
  private missed!: Label;
  /** Emitting the delay slot of a branch: PC isn't known yet. */
  private inSlot = false;
  /** Instructions since `n` was last brought up to date. */
  private pending = 0;

  constructor(p: Program) {
    this.words = p.words;
    this.flags = p.flags;
    for (let i = 0; i < 32; i++) this.gpr.push(this.f.local(I32));
    for (let i = 0; i < 32; i++) this.vpr.push(this.f.local(V128));
  }

  private isEntry(i: number): boolean {
    return (this.flags[i & 0x3ff] & ENTRY) !== 0;
  }

  /**
   * The jump table. A `br_table` can only jump out of blocks, to their ends.
   * So one block is opened per entry point, all at the start and all nested,
   * and each entry's code is placed right after the end of its block:
   *
   *   loop $top
   *     block $c
   *       block $b
   *         block $a
   *           br_table $a $b $c (pc / 4)
   *         end     ; $a ends here, so jumping to $a arrives here
   *         ...code of a...
   *       end
   *       ...code of b...      <- also reached by falling out of a
   *     end
   *     ...code of c...
   *   end
   *
   * Forward jumps go directly to the end of a block that is still open. Once
   * a block is closed its code can only be reached again through $top.
   */
  build(): Func {
    const { f, labels, words } = this;
    const entries: number[] = [];
    for (let i = 0; i < 1024; i++) if (this.isEntry(i)) entries.push(i);

    this.loadState();
    this.exit = f.block();
    this.missed = f.block();
    this.top = f.loop();
    // Entry k's code sits right after the end of its block, so nesting
    // runs from the last entry (outermost) to the first.
    for (let k = entries.length - 1; k >= 0; k--) labels[entries[k]] = f.block();
    f.get(this.pc).i32(2).op(Op.i32_shr_u);
    f.brTable(labels.map((l) => l ?? this.missed), this.missed);

    let live = false; // can execution get to instruction i?
    for (let i = 0; i < 1024; ) {
      if (this.isEntry(i)) {
        this.flush(); // falling in from above
        f.end();
        labels[i] = null; // from here on, reachable only through `top`
        live = true;
      }
      if (!live) {
        i++;
        continue;
      }
      const op = words[i];
      const kind = branchKind(op);
      if (kind) {
        live = this.branch(op, i, kind);
        // The slot was emitted with its branch. It only needs code of
        // its own if something jumps straight to it.
        i += this.isEntry(i + 1) ? 1 : 2;
        continue;
      }
      this.pending++;
      this.instruction(op, i);
      if (isBreak(op)) live = false;
      i++;
      if (live && i === 1024) this.leave(() => f.i32(0)); // wraps, and ends the block
    }

    f.end(); // top (nothing falls out: the last block always leaves)
    f.end(); // missed
    f.i32(Exit.Miss).set(this.why);
    f.end(); // exit
    this.storeState();
    f.get(this.n);
    return f;
  }

  // ---- entry and exit ------------------------------------------------------

  /**
   * All registers are loaded at the start and stored at the end, used or not:
   * a few nanoseconds against runs of thousands of instructions. (The CPU's
   * compiler, whose functions are far shorter, is choosier.)
   */
  private loadState(): void {
    const { f } = this;
    for (let i = 1; i < 32; i++) f.i32(0).mem(Mem.i32_load, RSP_GPR + i * 4).set(this.gpr[i]);
    for (let i = 0; i < 32; i++) this.loadVpr(i);
    this.loadVectorState();
    f.i32(0).mem(Mem.i32_load, RSP_FLAGS + 20).set(this.divIn);
    f.i32(0).mem(Mem.i32_load, RSP_FLAGS + 24).set(this.divOut);
    f.i32(0).mem(Mem.i32_load, RSP_FLAGS + 28).set(this.divDp);
  }

  private storeState(): void {
    const { f } = this;
    for (let i = 1; i < 32; i++) f.i32(0).get(this.gpr[i]).mem(Mem.i32_store, RSP_GPR + i * 4);
    for (let i = 0; i < 32; i++) this.storeVpr(i);
    this.storeVectorState();
    f.i32(0).get(this.divIn).mem(Mem.i32_store, RSP_FLAGS + 20);
    f.i32(0).get(this.divOut).mem(Mem.i32_store, RSP_FLAGS + 24);
    f.i32(0).get(this.divDp).mem(Mem.i32_store, RSP_FLAGS + 28);
    f.i32(0).get(this.pc).mem(Mem.i32_store, EXIT_PC);
    f.i32(0).get(this.why).mem(Mem.i32_store, EXIT_REASON);
  }

  private loadVpr(i: number): void {
    this.f.i32(0).vmem(S.v128_load, 4, RSP_VPR + i * 16).set(this.vpr[i]);
  }

  private storeVpr(i: number): void {
    this.f.i32(0).get(this.vpr[i]).vmem(S.v128_store, 4, RSP_VPR + i * 16);
  }

  /** Accumulator and flags, from their architectural layout. */
  private loadVectorState(): void {
    const { f } = this;
    f.i32(0).vmem(S.v128_load, 4, RSP_ACC_MD).set(this.x);
    f.i32(0).vmem(S.v128_load, 4, RSP_ACC_HI).set(this.y);
    f.get(this.x).get(this.y).shuffle16([0, 8, 1, 9, 2, 10, 3, 11]).set(this.aL);
    f.get(this.x).get(this.y).shuffle16([4, 12, 5, 13, 6, 14, 7, 15]).set(this.aH);
    f.i32(0).vmem(S.v128_load, 4, RSP_ACC_LO).set(this.aLo);
    [this.coL, this.coH, this.ccL, this.ccH, this.ce].forEach((mask, k) => {
      f.i32(0).mem(Mem.i32_load, RSP_FLAGS + k * 4);
      this.expandBits();
      f.set(mask);
    });
  }

  /** The other way: `bitmask` collects the top bit of every lane. */
  private storeVectorState(): void {
    const { f } = this;
    f.i32(0).get(this.aL).get(this.aH).shuffle16(ODD).vmem(S.v128_store, 4, RSP_ACC_HI);
    f.i32(0).get(this.aL).get(this.aH).shuffle16(EVEN).vmem(S.v128_store, 4, RSP_ACC_MD);
    f.i32(0).get(this.aLo).vmem(S.v128_store, 4, RSP_ACC_LO);
    [this.coL, this.coH, this.ccL, this.ccH, this.ce].forEach((mask, k) => {
      f.i32(0).get(mask).simd(S.i16x8_bitmask).mem(Mem.i32_store, RSP_FLAGS + k * 4);
    });
  }

  /** i32 with a bit per lane → lane masks. */
  private expandBits(): void {
    // Copy the bits to all lanes, let each lane keep only its own, and
    // compare: equal means set, and gives all ones.
    const bits = [1, 2, 4, 8, 16, 32, 64, 128];
    this.f.simd(S.i16x8_splat).v128(bits).simd(S.v128_and).v128(bits).simd(S.i16x8_eq);
  }

  // ---- control flow --------------------------------------------------------

  /** Bring `n` up to date with the instructions emitted so far. */
  private flush(): void {
    if (this.pending) this.f.get(this.n).i32(this.pending).op(Op.i32_add).set(this.n);
    this.pending = 0;
  }

  /** End of a block, target address computed by `target`: stop if the
   *  budget is spent, otherwise go there through the jump table. */
  private leave(target: () => void): void {
    const { f } = this;
    this.flush();
    target();
    f.set(this.pc);
    this.checkBudget();
    f.br(this.top);
  }

  /** `why` has to be set before the test: a br_if leaves at once. */
  private checkBudget(): void {
    const { f } = this;
    f.i32(Exit.Done).set(this.why);
    f.get(this.n).get(this.budget).op(Op.i32_ge_s).brIf(this.exit);
  }

  /** Emit a branch and its delay slot. Returns whether execution can
   *  fall out of the end of it. */
  private branch(op: number, i: number, kind: 1 | 2 | 3): boolean {
    const { f } = this;
    const slot = this.words[(i + 1) & 0x3ff];
    if (branchKind(slot)) {
      // A branch in a delay slot: legal, vanishingly rare. Let the
      // interpreter sort out where that ends up.
      this.flush();
      f.i32(i * 4).set(this.pc).i32(Exit.Bail).set(this.why).br(this.exit);
      return false;
    }
    const rs = (op >>> 21) & 31;
    const rt = (op >>> 16) & 31;
    const major = op >>> 26;
    const link = ((i * 4 + 8) | 0);

    // Condition or target first: the slot may change the registers.
    // MIPS branches take effect one instruction late. The one behind a
    // branch, in its "delay slot", is already in the pipeline when the branch
    // is decided, and is executed either way.
    if (kind === 3) {
      this.r(rs);
      f.i32(0xffc).op(Op.i32_and).set(this.taken);
      if (op & 1) this.setR((op >>> 11) & 31, () => f.i32(link)); // JALR
    } else if (kind === 1) {
      // The linking forms write r31 before testing rs, as the
      // interpreter does; it only matters if rs is r31.
      if (major === 1 && rt & 0x10) this.setR(31, () => f.i32(link));
      this.r(rs);
      switch (major) {
        case 0x01: f.i32(0).op(rt & 1 ? Op.i32_ge_s : Op.i32_lt_s); break;
        case 0x04: this.r(rt); f.op(Op.i32_eq); break;
        case 0x05: this.r(rt); f.op(Op.i32_ne); break;
        case 0x06: f.i32(0).op(Op.i32_le_s); break;
        case 0x07: f.i32(0).op(Op.i32_gt_s); break;
      }
      f.set(this.taken);
    } else if (major === 3) this.setR(31, () => f.i32(link));

    this.pending += 2;
    this.inSlot = true;
    this.instruction(slot, i + 1);
    this.inSlot = false;
    this.flush();

    const target = kind === 3 ? 0 : targetOf(op, i) * 4;
    const next = ((i + 2) & 0x3ff) * 4;
    if (mayStop(slot)) {
      f.get(this.stop).if_();
      if (kind === 3) f.get(this.taken);
      else if (kind === 2) f.i32(target);
      else f.i32(target).i32(next).get(this.taken).op(Op.select);
      f.set(this.pc);
      this.checkBudget(); // a block ends here, so this comes first
      f.i32(Exit.Imem).set(this.why).br(this.exit);
      f.end();
    }
    if (kind === 3) {
      this.leave(() => f.get(this.taken));
      return false;
    }
    if (kind === 1) {
      f.get(this.taken).if_();
      this.goto(target);
      f.end();
      // Not taken. Execution can simply fall into the next entry, unless
      // IMEM ends here or the delay slot's own entry comes first.
      if (i + 2 < 1024 && !this.isEntry(i + 1)) {
        f.i32(next).set(this.pc);
        this.checkBudget();
        return true;
      }
      this.goto(next);
      return false;
    }
    this.goto(target);
    return false;
  }

  /** Jump to a known address: straight there when it lies ahead. */
  private goto(target: number): void {
    const { f } = this;
    f.i32(target).set(this.pc);
    this.checkBudget();
    f.br(this.labels[target >> 2] ?? this.top);
  }

  /** Leave right after instruction i if the i32 on the stack is set. */
  private stopIf(i: number): void {
    const { f } = this;
    if (this.inSlot) {
      f.set(this.stop); // handled once the branch has settled PC
      return;
    }
    f.if_();
    f.get(this.n).i32(this.pending).op(Op.i32_add).set(this.n);
    f.i32(((i + 1) & 0x3ff) * 4).set(this.pc).i32(Exit.Imem).set(this.why).br(this.exit);
    f.end();
  }

  // ---- scalar unit ---------------------------------------------------------

  /** Push a scalar register. */
  private r(i: number): void {
    if (i === 0) this.f.i32(0);
    else this.f.get(this.gpr[i]);
  }

  /** Assign a scalar register; writes to r0 vanish. */
  private setR(i: number, value: () => void): void {
    value();
    if (i === 0) this.f.op(Op.drop);
    else this.f.set(this.gpr[i]);
  }

  private binary(rd: number, a: number, b: number, op: number): void {
    this.setR(rd, () => {
      this.r(a);
      this.r(b);
      this.f.op(op);
    });
  }

  private immediate(rt: number, rs: number, imm: number, op: number): void {
    this.setR(rt, () => {
      this.r(rs);
      this.f.i32(imm).op(op);
    });
  }

  private instruction(op: number, i: number): void {
    const { f } = this;
    const rs = (op >>> 21) & 31;
    const rt = (op >>> 16) & 31;
    const rd = (op >>> 11) & 31;
    const sa = (op >>> 6) & 31;
    const imm = (op << 16) >> 16;
    const immU = op & 0xffff;
    switch (op >>> 26) {
      case 0x00:
        if (op === 0) return; // NOP
        switch (op & 0x3f) {
          case 0x00: this.immediate(rd, rt, sa, Op.i32_shl); return;
          case 0x02: this.immediate(rd, rt, sa, Op.i32_shr_u); return;
          case 0x03: this.immediate(rd, rt, sa, Op.i32_shr_s); return;
          case 0x04: this.binary(rd, rt, rs, Op.i32_shl); return; // Wasm masks the count too
          case 0x06: this.binary(rd, rt, rs, Op.i32_shr_u); return;
          case 0x07: this.binary(rd, rt, rs, Op.i32_shr_s); return;
          case 0x0d: // BREAK
            f.call(fn("brk"));
            if (this.inSlot) f.i32(1).set(this.stop);
            else {
              this.flush();
              f.i32(((i + 1) & 0x3ff) * 4).set(this.pc).br(this.exit);
            }
            return;
          case 0x20: case 0x21: this.binary(rd, rs, rt, Op.i32_add); return;
          case 0x22: case 0x23: this.binary(rd, rs, rt, Op.i32_sub); return;
          case 0x24: this.binary(rd, rs, rt, Op.i32_and); return;
          case 0x25: this.binary(rd, rs, rt, Op.i32_or); return;
          case 0x26: this.binary(rd, rs, rt, Op.i32_xor); return;
          case 0x27:
            this.setR(rd, () => {
              this.r(rs);
              this.r(rt);
              f.op(Op.i32_or).i32(-1).op(Op.i32_xor);
            });
            return;
          case 0x2a: this.binary(rd, rs, rt, Op.i32_lt_s); return;
          case 0x2b: this.binary(rd, rs, rt, Op.i32_lt_u); return;
        }
        return; // unimplemented scalar ops are NOPs
      case 0x08: case 0x09: this.immediate(rt, rs, imm, Op.i32_add); return;
      case 0x0a: this.immediate(rt, rs, imm, Op.i32_lt_s); return;
      case 0x0b: this.immediate(rt, rs, imm, Op.i32_lt_u); return;
      case 0x0c: this.immediate(rt, rs, immU, Op.i32_and); return;
      case 0x0d: this.immediate(rt, rs, immU, Op.i32_or); return;
      case 0x0e: this.immediate(rt, rs, immU, Op.i32_xor); return;
      case 0x0f: this.setR(rt, () => f.i32(imm << 16)); return;
      case 0x10:
        if (rs === 0) {
          this.setR(rt, () => {
            const reg = rd & 15;
            // DMA is instant, so these never change; games spin on them.
            if (reg === 5 || reg === 6) f.i32(0);
            else f.i32(reg).call(fn("mfc0"));
          });
        } else if (rs === 4) {
          f.i32(rd & 15);
          this.r(rt);
          f.call(fn("mtc0"));
          this.stopIf(i);
        }
        return;
      case 0x12: this.cop2(op); return;
      // LB, LBU, LH, LHU, LW (and LWU, the same on a 32-bit processor).
      case 0x20: this.setR(rt, () => { this.byteAddress(rs, imm); f.mem(Mem.i32_load8_s, SPMEM_BASE); }); return;
      case 0x24: this.setR(rt, () => { this.byteAddress(rs, imm); f.mem(Mem.i32_load8_u, SPMEM_BASE); }); return;
      case 0x21: this.setR(rt, () => { this.loadHalf(rs, imm); f.i32(16).op(Op.i32_shl).i32(16).op(Op.i32_shr_s); }); return;
      case 0x25: this.setR(rt, () => this.loadHalf(rs, imm)); return;
      case 0x23: case 0x27: this.setR(rt, () => this.loadWord(rs, imm)); return;
      // SB, SH, SW.
      case 0x28:
        this.byteAddress(rs, imm);
        this.r(rt);
        f.mem(Mem.i32_store8, SPMEM_BASE);
        return;
      case 0x29: this.storeAligned(rs, imm, 1, 2, "sh", Mem.i32_store16, () => this.r(rt)); return;
      case 0x2b: this.storeAligned(rs, imm, 3, 0, "sw", Mem.i32_store, () => this.r(rt)); return;
      // LWC2 and SWC2: the vector unit is coprocessor 2.
      case 0x32: this.vectorLoad(op); return;
      case 0x3a: this.vectorStore(op); return;
    }
  }

  // Memory: DMEM is stored as host-order words (../memory.ts), so a byte
  // address is XORed with 3 and a halfword address with 2. The RSP allows
  // misaligned access; that goes to the interpreter's byte-wise helpers.

  /** Push the DMEM offset of a byte, adjusted for word order. */
  private byteAddress(rs: number, offset: number): void {
    this.r(rs);
    this.f.i32(offset).op(Op.i32_add).i32(0xfff).op(Op.i32_and).i32(3).op(Op.i32_xor);
  }

  /**
   * The address goes in a local when it is needed twice: once to check, once
   * to use. DMEM is 4KB and addresses wrap, hence the masks.
   */
  private setAddress(rs: number, offset: number): void {
    this.r(rs);
    this.f.i32(offset).op(Op.i32_add).set(this.a);
  }

  private loadWord(rs: number, offset: number): void {
    const { f } = this;
    this.setAddress(rs, offset);
    f.get(this.a).i32(3).op(Op.i32_and).if_(I32);
    f.get(this.a).call(fn("lw"));
    f.else_();
    f.get(this.a).i32(0xffc).op(Op.i32_and).mem(Mem.i32_load, SPMEM_BASE);
    f.end();
  }

  /** Zero-extended. */
  private loadHalf(rs: number, offset: number): void {
    const { f } = this;
    this.setAddress(rs, offset);
    f.get(this.a).i32(1).op(Op.i32_and).if_(I32);
    f.get(this.a).call(fn("lh"));
    f.else_();
    f.get(this.a).i32(0xffe).op(Op.i32_and).i32(2).op(Op.i32_xor).mem(Mem.i32_load16_u, SPMEM_BASE);
    f.end();
  }

  /**
   * A store of 2 or 4 bytes. `misaligned` are the address bits that must be
   * clear for one plain Wasm store to do.
   */
  private storeAligned(
    rs: number,
    offset: number,
    misaligned: number,
    swizzle: number,
    slow: string,
    store: readonly [number, number],
    value: () => void,
  ): void {
    const { f } = this;
    this.setAddress(rs, offset);
    f.get(this.a).i32(misaligned).op(Op.i32_and).if_();
    f.get(this.a);
    value();
    f.call(fn(slow));
    f.else_();
    f.get(this.a).i32(0xfff & ~misaligned).op(Op.i32_and);
    if (swizzle) f.i32(swizzle).op(Op.i32_xor);
    value();
    f.mem(store, SPMEM_BASE);
    f.end();
  }

  // ---- vector loads and stores -----------------------------------------------

  /**
   * The vector unit's many loads. `e` is the element (byte number) in the
   * register to start at, and offsets count in units of the access size.
   *
   * Wasm's lanes are numbered from the lowest address up. We keep the RSP's
   * lane 0 in lane 0; within each 16-bit lane, bytes are in host order. So
   * byte e of a register, counting as the RSP does with the high byte first,
   * is Wasm's byte lane e ^ 1. In memory it is byte address ^ 3, because DMEM
   * consists of host-order 32-bit words. All the shuffles below convert
   * between those two.
   */
  private vectorLoad(op: number): void {
    const { f } = this;
    const rs = (op >>> 21) & 31;
    const vt = (op >>> 16) & 31;
    const type = (op >>> 11) & 31;
    const e = (op >>> 7) & 15;
    const off = (op << 25) >> 25;
    const v = this.vpr[vt];
    /** Aligned fast path, otherwise the interpreter's version. */
    const guarded = (scale: number, misaligned: number, fast: () => void): void => {
      this.setAddress(rs, off * scale);
      f.get(this.a).i32(misaligned).op(Op.i32_and).if_();
      this.callLoad(op, vt, vt);
      f.else_();
      fast();
      f.end();
    };
    const at = (mask: number): Func => f.get(this.a).i32(mask).op(Op.i32_and);
    switch (type) {
      case 0x00: // LBV
        f.get(v);
        this.byteAddress(rs, off);
        f.mem(Mem.i32_load8_u, SPMEM_BASE).lane(S.i8x16_replace_lane, e ^ 1).set(v);
        return;
      case 0x01: // LSV
        if (e & 1) break;
        guarded(2, 1, () => {
          f.get(v);
          at(0xffe).i32(2).op(Op.i32_xor).mem(Mem.i32_load16_u, SPMEM_BASE);
          f.lane(S.i16x8_replace_lane, e >> 1).set(v);
        });
        return;
      case 0x02: // LLV
        if (e & 3) break;
        guarded(4, 3, () => {
          f.get(v);
          at(0xffc).mem(Mem.i32_load, SPMEM_BASE).i32(16).op(Op.i32_rotl);
          f.lane(S.i32x4_replace_lane, e >> 2).set(v);
        });
        return;
      case 0x03: // LDV
        if (e !== 0 && e !== 8) break;
        guarded(8, 7, () => {
          at(0xff8).vmem(S.v128_load64_zero, 3, SPMEM_BASE).set(this.x);
          f.get(v).get(this.x).shuffle16(e === 0 ? [9, 8, 11, 10, 4, 5, 6, 7] : [0, 1, 2, 3, 9, 8, 11, 10]).set(v);
        });
        return;
      case 0x04: // LQV
        if (e !== 0) break;
        guarded(16, 15, () => {
          at(0xff0).vmem(S.v128_load, 4, SPMEM_BASE).tee(this.x);
          f.get(this.x).shuffle16(SWAP16).set(v);
        });
        return;
      case 0x06: case 0x07: // LPV, LUV: bytes into the top of each lane
        if (e !== 0) break;
        guarded(8, 7, () => {
          at(0xff8).vmem(S.v128_load64_zero, 3, SPMEM_BASE).set(this.x);
          const bytes: number[] = [];
          for (let n = 0; n < 8; n++) bytes.push(16, n ^ 3); // low byte zero
          f.get(this.x).v128(same(0)).shuffle(bytes);
          if (type === 0x07) f.i32(1).simd(S.i16x8_shr_u);
          f.set(v);
        });
        return;
      case 0x0a: return; // no such load: the register is left alone
      case 0x0b: // LTV writes one lane pair of each register in a group
        this.callLoad(op, vt & ~7, vt | 7);
        return;
    }
    this.callLoad(op, vt, vt);
  }

  /** Have the interpreter do a load. It takes the BASE register value and
   *  works on the registers in memory, so they make a round trip. */
  private callLoad(op: number, first: number, last: number): void {
    const { f } = this;
    for (let i = first; i <= last; i++) this.storeVpr(i);
    f.i32(op);
    this.r((op >>> 21) & 31);
    f.call(fn("lwc2"));
    for (let i = first; i <= last; i++) this.loadVpr(i);
  }

  /** The same for a store: registers only have to go one way. */
  private callStore(op: number, first: number, last: number): void {
    const { f } = this;
    for (let i = first; i <= last; i++) this.storeVpr(i);
    f.i32(op);
    this.r((op >>> 21) & 31);
    f.call(fn("swc2"));
  }

  /** The mirror image of vectorLoad(). */
  private vectorStore(op: number): void {
    const { f } = this;
    const rs = (op >>> 21) & 31;
    const vt = (op >>> 16) & 31;
    const type = (op >>> 11) & 31;
    const e = (op >>> 7) & 15;
    const off = (op << 25) >> 25;
    const v = this.vpr[vt];
    const guarded = (scale: number, misaligned: number, fast: () => void): void => {
      this.setAddress(rs, off * scale);
      f.get(this.a).i32(misaligned).op(Op.i32_and).if_();
      this.callStore(op, vt, vt);
      f.else_();
      fast();
      f.end();
    };
    const at = (mask: number): Func => f.get(this.a).i32(mask).op(Op.i32_and);
    switch (type) {
      case 0x00: // SBV
        this.byteAddress(rs, off);
        f.get(v).lane(S.i8x16_extract_lane_u, e ^ 1).mem(Mem.i32_store8, SPMEM_BASE);
        return;
      case 0x01: // SSV
        if (e & 1) break;
        guarded(2, 1, () => {
          at(0xffe).i32(2).op(Op.i32_xor);
          f.get(v).lane(S.i16x8_extract_lane_u, e >> 1).mem(Mem.i32_store16, SPMEM_BASE);
        });
        return;
      case 0x02: // SLV
        if (e & 3) break;
        guarded(4, 3, () => {
          at(0xffc).get(v).lane(S.i32x4_extract_lane, e >> 2).i32(16).op(Op.i32_rotl).mem(Mem.i32_store, SPMEM_BASE);
        });
        return;
      case 0x03: // SDV
        if (e !== 0 && e !== 8) break;
        guarded(8, 7, () => {
          at(0xff8).get(v).get(v).shuffle16(SWAP16).vmem(S.v128_store64_lane, 3, SPMEM_BASE).byte(e >> 3);
        });
        return;
      case 0x04: // SQV
        if (e !== 0) break;
        guarded(16, 15, () => {
          at(0xff0).get(v).get(v).shuffle16(SWAP16).vmem(S.v128_store, 4, SPMEM_BASE);
        });
        return;
      case 0x06: case 0x07: // SPV, SUV: one byte from each lane
        if (e !== 0) break;
        guarded(8, 7, () => {
          f.get(v).i32(type === 0x06 ? 8 : 7).simd(S.i16x8_shr_u).set(this.x);
          const bytes: number[] = [];
          for (let k = 0; k < 16; k++) bytes.push(k < 8 ? (k ^ 3) * 2 : 0);
          at(0xff8).get(this.x).get(this.x).shuffle(bytes).vmem(S.v128_store64_lane, 3, SPMEM_BASE).byte(0);
        });
        return;
      case 0x0b: // STV reads a whole register group
        this.callStore(op, vt & ~7, vt | 7);
        return;
    }
    this.callStore(op, vt, vt);
  }

  // ---- vector moves ----------------------------------------------------------

  /**
   * Moves between the scalar and the vector unit, or a computation if bit 25
   * is set. MFC2 and MTC2 address a register by byte, so at an odd `e` they
   * straddle two lanes.
   */
  private cop2(op: number): void {
    const { f } = this;
    if (op & 0x02000000) {
      this.compute(op);
      return;
    }
    const rt = (op >>> 16) & 31;
    const rd = (op >>> 11) & 31;
    const e = (op >>> 7) & 15;
    const v = this.vpr[rd];
    switch ((op >>> 21) & 31) {
      case 0x00: // MFC2
        this.setR(rt, () => {
          if ((e & 1) === 0) {
            f.get(v).lane(S.i16x8_extract_lane_s, e >> 1);
            return;
          }
          f.get(v).lane(S.i8x16_extract_lane_u, e ^ 1).i32(24).op(Op.i32_shl).i32(16).op(Op.i32_shr_s);
          f.get(v).lane(S.i8x16_extract_lane_u, ((e + 1) & 15) ^ 1).op(Op.i32_or);
        });
        return;
      case 0x02: // CFC2
        this.setR(rt, () => {
          const [lo, hi] = [[this.coL, this.coH], [this.ccL, this.ccH], [this.ce, -1], [this.ce, -1]][rd & 3];
          f.get(lo).simd(S.i16x8_bitmask);
          if (hi < 0) return;
          f.get(hi).simd(S.i16x8_bitmask).i32(24).op(Op.i32_shl).i32(16).op(Op.i32_shr_s, Op.i32_or);
        });
        return;
      case 0x04: // MTC2
        if ((e & 1) === 0) {
          f.get(v);
          this.r(rt);
          f.lane(S.i16x8_replace_lane, e >> 1).set(v);
          return;
        }
        f.get(v);
        this.r(rt);
        f.i32(8).op(Op.i32_shr_u).lane(S.i8x16_replace_lane, e ^ 1);
        if (e !== 15) {
          this.r(rt);
          f.lane(S.i8x16_replace_lane, (e + 1) ^ 1);
        }
        f.set(v);
        return;
      case 0x06: { // CTC2
        const bits = (shift: number, mask: number): void => {
          this.r(rt);
          f.i32(shift).op(Op.i32_shr_u);
          this.expandBits();
          f.set(mask);
        };
        const [lo, hi] = [[this.coL, this.coH], [this.ccL, this.ccH], [this.ce, -1], [this.ce, -1]][rd & 3];
        bits(0, lo);
        if (hi >= 0) bits(8, hi);
        return;
      }
    }
  }

  // ---- vector computes -------------------------------------------------------

  /** Push vt with its element broadcast applied. */
  private broadcast(vt: number, e: number): void {
    const { f } = this;
    f.get(this.vpr[vt]);
    if (e < 2) return;
    const lanes: number[] = [];
    for (let n = 0; n < 8; n++) lanes.push(e < 4 ? (n & ~1) | (e & 1) : e < 8 ? (n & ~3) | (e & 3) : e & 7);
    f.get(this.vpr[vt]).shuffle16(lanes);
  }

  private zero(...locals: number[]): void {
    for (const l of locals) this.f.v128(same(0)).set(l);
  }

  /** 32-bit products of s and t into x (lanes 0-3) and y (4-7). */
  private product(sSigned: boolean, tSigned: boolean): void {
    const { f, s, t } = this;
    if (sSigned === tSigned) {
      f.get(s).get(t).simd(sSigned ? S.i32x4_extmul_low_s : S.i32x4_extmul_low_u).set(this.x);
      f.get(s).get(t).simd(sSigned ? S.i32x4_extmul_high_s : S.i32x4_extmul_high_u).set(this.y);
      return;
    }
    f.get(s).simd(sSigned ? S.i32x4_extend_low_s : S.i32x4_extend_low_u);
    f.get(t).simd(tSigned ? S.i32x4_extend_low_s : S.i32x4_extend_low_u).simd(S.i32x4_mul).set(this.x);
    f.get(s).simd(sSigned ? S.i32x4_extend_high_s : S.i32x4_extend_high_u);
    f.get(t).simd(tSigned ? S.i32x4_extend_high_s : S.i32x4_extend_high_u).simd(S.i32x4_mul).set(this.y);
  }

  /**
   * Push the low (EVEN) or high (ODD) halves of all eight products. This is a
   * "deinterleave", UZP1/UZP2 on ARM, and one instruction.
   */
  private halves(which: readonly number[]): Func {
    return this.f.get(this.x).get(this.y).shuffle16(which);
  }

  /** Add the i16x8 on the stack to the low slice, carrying upwards. */
  private addLow(): void {
    const { f, z } = this;
    // SIMD has no carry flag. But an unsigned sum that wrapped around is
    // smaller than either of its operands, so a comparison finds the lanes
    // that carried.
    f.tee(z).get(this.aLo).simd(S.i16x8_add).tee(this.aLo);
    f.get(z).simd(S.i16x8_lt_u).set(z); // wrapped → all ones → minus one
    f.get(this.aL).get(z).simd(S.i32x4_extend_low_s).simd(S.i32x4_sub).set(this.aL);
    f.get(this.aH).get(z).simd(S.i32x4_extend_high_s).simd(S.i32x4_sub).set(this.aH);
  }

  /** Add the products, shifted right, to the upper 32 bits. */
  private addHigh(shift: number): void {
    const { f } = this;
    for (const [acc, p] of [[this.aL, this.x], [this.aH, this.y]]) {
      f.get(acc).get(p);
      if (shift) f.i32(shift).simd(S.i32x4_shr_s);
      f.simd(S.i32x4_add).set(acc);
    }
  }

  /** Push accumulator bits 16-47 clamped to a signed 16-bit result. */
  private saturated(): Func {
    return this.f.get(this.aL).get(this.aH).simd(S.i16x8_narrow_i32x4_s);
  }

  /** Push the low slice, or 0/0xffff where bits 16-47 don't fit in 16. */
  private saturatedLow(): void {
    const { f, x, y, z } = this;
    this.saturated().set(z);
    f.get(this.aL).get(z).simd(S.i32x4_extend_low_s).simd(S.i32x4_eq).set(x);
    f.get(this.aH).get(z).simd(S.i32x4_extend_high_s).simd(S.i32x4_eq).set(y);
    f.get(this.aLo);
    f.get(z).i32(15).simd(S.i16x8_shr_s).simd(S.v128_not);
    f.get(x).get(y).simd(S.i16x8_narrow_i32x4_s);
    f.simd(S.v128_bitselect);
  }

  /** Push the unsigned clamp of VMULU/VMACU: below 0 → 0, above
   *  0x7fff → 0xffff. */
  private saturatedUnsigned(): void {
    const { f, z } = this;
    this.saturated().tee(z);
    f.get(z).i32(15).simd(S.i16x8_shr_s).simd(S.v128_andnot);
    const max = [0x7fff, 0, 0x7fff, 0, 0x7fff, 0, 0x7fff, 0];
    f.get(this.aL).v128(max).simd(S.i32x4_gt_s);
    f.get(this.aH).v128(max).simd(S.i32x4_gt_s);
    f.simd(S.i16x8_narrow_i32x4_s).simd(S.v128_or);
  }

  /**
   * All of the RSP's vector arithmetic: eight lanes in, eight out.
   *
   * Microcode works with 16.16 fixed-point numbers in pairs of registers, one
   * with the integer parts and one with the fractions. A product of two takes
   * four multiplications of halves, added up in the accumulator, and that is
   * why there are four kinds of them:
   *
   *   VMUDL   fraction * fraction     keeps only what's above bit 16
   *   VMUDM   integer  * fraction     signed * unsigned
   *   VMUDN   fraction * integer      unsigned * signed
   *   VMUDH   integer  * integer      lands 16 bits further up
   *
   * VMUDx start a sum, VMADx add to it. VMULF and VMACF are for pure
   * fractions between -1 and 1 (audio samples, unit vectors), where the
   * product of two needs doubling to be in the same format.
   */
  private compute(op: number): void {
    const { f, s, t, x, y, z } = this;
    const fnc = op & 0x3f;
    const e = (op >>> 21) & 15;
    const vt = (op >>> 16) & 31;
    const vsField = (op >>> 11) & 31;
    const vd = this.vpr[(op >>> 6) & 31];
    // Both operands are latched before anything is written, so aliasing
    // between vd, vs and vt needs no special care.
    const operands = (): void => {
      f.get(this.vpr[vsField]).set(s);
      this.broadcast(vt, e);
      f.set(t);
    };
    /** Result that also lands in the accumulator's low slice. */
    const result = (): void => {
      f.tee(this.aLo).set(vd);
    };

    switch (fnc) {
      case 0x00: case 0x01: // VMULF, VMULU: s*t*2 + 0x8000
        operands();
        this.product(true, true);
        this.halves(EVEN).i32(1).simd(S.i16x8_shl).v128(same(0x8000)).simd(S.i16x8_add).set(this.aLo);
        for (const [acc, p] of [[this.aL, x], [this.aH, y]]) {
          f.get(p).v128([0x4000, 0, 0x4000, 0, 0x4000, 0, 0x4000, 0]).simd(S.i32x4_add);
          f.i32(15).simd(S.i32x4_shr_s).set(acc);
        }
        if (fnc === 0) this.saturated();
        else this.saturatedUnsigned();
        f.set(vd);
        return;
      case 0x04: // VMUDL
        operands();
        this.product(false, false);
        this.halves(ODD);
        result();
        this.zero(this.aL, this.aH);
        return;
      case 0x05: case 0x06: // VMUDM, VMUDN
        operands();
        this.product(fnc === 0x05, fnc === 0x06);
        this.halves(EVEN).set(this.aLo);
        f.get(x).i32(16).simd(S.i32x4_shr_s).set(this.aL);
        f.get(y).i32(16).simd(S.i32x4_shr_s).set(this.aH);
        if (fnc === 0x05) this.halves(ODD).set(vd);
        else f.get(this.aLo).set(vd);
        return;
      case 0x07: // VMUDH
        operands();
        this.product(true, true);
        f.get(x).set(this.aL).get(y).set(this.aH);
        this.zero(this.aLo);
        this.saturated().set(vd);
        return;
      case 0x08: case 0x09: // VMACF, VMACU
        operands();
        this.product(true, true);
        this.halves(EVEN).i32(1).simd(S.i16x8_shl);
        this.addLow();
        this.addHigh(15);
        if (fnc === 0x08) this.saturated();
        else this.saturatedUnsigned();
        f.set(vd);
        return;
      case 0x0c: // VMADL
        operands();
        this.product(false, false);
        this.halves(ODD);
        this.addLow();
        this.saturatedLow();
        f.set(vd);
        return;
      case 0x0d: case 0x0e: // VMADM, VMADN
        operands();
        this.product(fnc === 0x0d, fnc === 0x0e);
        this.halves(EVEN);
        this.addLow();
        this.addHigh(16);
        if (fnc === 0x0d) this.saturated();
        else this.saturatedLow();
        f.set(vd);
        return;
      case 0x0f: // VMADH
        operands();
        this.product(true, true);
        this.addHigh(0);
        this.saturated().set(vd);
        return;

      case 0x10: // VADD: the carry goes to the smaller operand, where it
        operands(); // can't saturate unless the sum does anyway
        f.get(s).get(t).simd(S.i16x8_add).get(this.coL).simd(S.i16x8_sub).set(this.aLo);
        f.get(s).get(t).simd(S.i16x8_min_s).get(this.coL).simd(S.i16x8_sub_sat_s);
        f.get(s).get(t).simd(S.i16x8_max_s).simd(S.i16x8_add_sat_s).set(vd);
        this.zero(this.coL, this.coH);
        return;
      case 0x11: // VSUB: t + borrow may itself saturate; make up for it
        operands();
        f.get(t).get(this.coL).simd(S.i16x8_sub).set(x);
        f.get(t).get(this.coL).simd(S.i16x8_sub_sat_s).set(y);
        f.get(s).get(x).simd(S.i16x8_sub).set(this.aLo);
        f.get(s).get(y).simd(S.i16x8_sub_sat_s);
        f.get(y).get(x).simd(S.i16x8_gt_s).simd(S.i16x8_add_sat_s).set(vd);
        this.zero(this.coL, this.coH);
        return;
      case 0x13: // VABS: t, 0 or -t by the sign of s
        operands();
        f.get(s).i32(15).simd(S.i16x8_shr_s).set(y);
        f.get(t).get(s).v128(same(0)).simd(S.i16x8_ne).simd(S.v128_and).get(y).simd(S.v128_xor).set(x);
        f.get(x).get(y).simd(S.i16x8_sub).set(this.aLo);
        f.get(x).get(y).simd(S.i16x8_sub_sat_s).set(vd);
        return;
      case 0x14: // VADDC
        operands();
        f.get(s).get(t).simd(S.i16x8_add).tee(x).get(s).simd(S.i16x8_lt_u).set(this.coL);
        this.zero(this.coH);
        f.get(x);
        result();
        return;
      case 0x15: // VSUBC
        operands();
        f.get(s).get(t).simd(S.i16x8_lt_u).set(this.coL);
        f.get(s).get(t).simd(S.i16x8_ne).set(this.coH);
        f.get(s).get(t).simd(S.i16x8_sub);
        result();
        return;
      case 0x1d: // VSAR
        if (e === 8) f.get(this.aL).get(this.aH).shuffle16(ODD);
        else if (e === 9) f.get(this.aL).get(this.aH).shuffle16(EVEN);
        else if (e === 10) f.get(this.aLo);
        else f.v128(same(0));
        f.set(vd);
        return;

      // Comparisons set VCC, a bit per lane, and pick the smaller or larger
      // of the two operands on the way. A pair of registers is compared high
      // halves last: VSUBC of the low halves leaves its borrow in VCO, which
      // breaks ties here.
      case 0x20: case 0x23: // VLT, VGE
        operands();
        // On equality, "carry and not-equal" (from a preceding VSUBC of
        // the low halves) means s was really the smaller one.
        f.get(this.coL).get(this.coH).simd(S.v128_and);
        if (fnc === 0x23) f.simd(S.v128_not);
        f.get(s).get(t).simd(S.i16x8_eq).simd(S.v128_and);
        f.get(s).get(t).simd(fnc === 0x20 ? S.i16x8_lt_s : S.i16x8_gt_s).simd(S.v128_or).set(this.ccL);
        this.select(this.ccL, result);
        return;
      case 0x21: // VEQ
        operands();
        f.get(s).get(t).simd(S.i16x8_eq).get(this.coH).simd(S.v128_andnot).set(this.ccL);
        this.select(this.ccL, result);
        return;
      case 0x22: // VNE
        operands();
        f.get(s).get(t).simd(S.i16x8_ne).get(this.coH).simd(S.v128_or).set(this.ccL);
        this.select(this.ccL, result);
        return;
      // The three clip tests answer "is s between -t and t?", for both ends
      // at once, and are how triangles get tested against the edges of the
      // screen. VCH is for high halves, followed by VCL for the low ones.
      // Lane masks and bitselect take the place of the hardware's per-lane
      // decisions: compute both outcomes everywhere, then choose.
      case 0x24: // VCL
        operands();
        // x = -t where VCO carry is set, else t.
        f.get(t).get(this.coL).simd(S.v128_xor).get(this.coL).simd(S.i16x8_sub).set(x);
        // y: "s <= -t" on the low halves: sum zero and/or no carry out.
        f.get(s).get(t).simd(S.i16x8_add).tee(z).v128(same(0)).simd(S.i16x8_eq).set(y);
        f.get(z).get(s).simd(S.i16x8_lt_u).simd(S.v128_not).set(z);
        f.get(y).get(z).simd(S.v128_and);
        f.get(y).get(z).simd(S.v128_or).get(this.ce).simd(S.v128_and).simd(S.v128_or).set(y);
        // Lanes the high halves already decided (not-equal) keep VCC.
        f.get(y).get(this.ccL).get(this.coL).get(this.coH).simd(S.v128_andnot).simd(S.v128_bitselect).set(this.ccL);
        f.get(s).get(t).simd(S.i16x8_ge_u).get(this.ccH);
        f.get(this.coL).get(this.coH).simd(S.v128_or).simd(S.v128_not).simd(S.v128_bitselect).set(this.ccH);
        f.get(x).get(s);
        f.get(this.ccL).get(this.ccH).get(this.coL).simd(S.v128_bitselect).simd(S.v128_bitselect);
        result();
        this.zero(this.coL, this.coH, this.ce);
        return;
      case 0x25: // VCH
        operands();
        f.get(s).get(t).simd(S.v128_xor).i32(15).simd(S.i16x8_shr_s).set(this.coL); // signs differ
        f.get(t).get(this.coL).simd(S.v128_xor).get(this.coL).simd(S.i16x8_sub).set(x); // ±t
        f.get(s).get(x).simd(S.i16x8_sub).set(y); // s - ±t
        f.get(this.coL).get(y).v128(same(-1)).simd(S.i16x8_eq).simd(S.v128_and).set(this.ce);
        f.get(y).v128(same(0)).simd(S.i16x8_ne);
        f.get(s).get(t).simd(S.v128_not).simd(S.i16x8_ne).simd(S.v128_and).set(this.coH);
        f.get(t).i32(15).simd(S.i16x8_shr_s).set(z);
        f.get(y).v128(same(0)).simd(S.i16x8_le_s).get(z).get(this.coL).simd(S.v128_bitselect).set(this.ccL);
        f.get(z).get(y).v128(same(0)).simd(S.i16x8_ge_s).get(this.coL).simd(S.v128_bitselect).set(this.ccH);
        f.get(x).get(s);
        f.get(this.ccL).get(this.ccH).get(this.coL).simd(S.v128_bitselect).simd(S.v128_bitselect);
        result();
        return;
      case 0x26: // VCR: like VCH for one's-complement bounds
        operands();
        f.get(s).get(t).simd(S.v128_xor).i32(15).simd(S.i16x8_shr_s).set(y); // signs differ
        f.get(t).get(y).simd(S.v128_xor).set(x);
        f.get(t).i32(15).simd(S.i16x8_shr_s).set(z);
        f.get(s).get(t).simd(S.i16x8_add).i32(15).simd(S.i16x8_shr_s);
        f.get(z).get(y).simd(S.v128_bitselect).set(this.ccL);
        f.get(z).get(s).get(t).simd(S.i16x8_ge_s).get(y).simd(S.v128_bitselect).set(this.ccH);
        f.get(x).get(s);
        f.get(this.ccL).get(this.ccH).get(y).simd(S.v128_bitselect).simd(S.v128_bitselect);
        result();
        this.zero(this.coL, this.coH, this.ce);
        return;
      case 0x27: // VMRG
        operands();
        f.get(s).get(t).get(this.ccL).simd(S.v128_bitselect);
        result();
        this.zero(this.coL, this.coH);
        return;

      case 0x28: case 0x29: case 0x2a: case 0x2b: case 0x2c: case 0x2d: // logic
        operands();
        f.get(s).get(t).simd(fnc < 0x2a ? S.v128_and : fnc < 0x2c ? S.v128_or : S.v128_xor);
        if (fnc & 1) f.simd(S.v128_not);
        result();
        return;

      // Reciprocals are scalar: one lane in, one lane out. For 32-bit
      // precision, VRCPH hands in the high half and hands out the previous
      // result's, VRCPL does the low half and the work.
      case 0x30: case 0x31: case 0x34: case 0x35: { // VRCP(L), VRSQ(L)
        const v = this.vpr[vt];
        if (fnc & 1) {
          f.get(this.divDp).if_(I32);
          f.get(this.divIn).i32(16).op(Op.i32_shl).get(v).lane(S.i16x8_extract_lane_u, e & 7).op(Op.i32_or);
          f.else_();
          f.get(v).lane(S.i16x8_extract_lane_s, e & 7);
          f.end();
        } else f.get(v).lane(S.i16x8_extract_lane_s, e & 7);
        f.i32(fnc & 4 ? 1 : 0).call(FN_RCP).set(this.a);
        this.broadcast(vt, e);
        f.set(this.aLo);
        f.get(this.a).i32(16).op(Op.i32_shr_u).set(this.divOut);
        f.i32(0).set(this.divDp);
        f.get(vd).get(this.a).lane(S.i16x8_replace_lane, vsField & 7).set(vd);
        return;
      }
      case 0x32: case 0x36: // VRCPH, VRSQH
        f.get(this.vpr[vt]).lane(S.i16x8_extract_lane_u, e & 7).set(this.divIn);
        this.broadcast(vt, e);
        f.set(this.aLo);
        f.i32(1).set(this.divDp);
        f.get(vd).get(this.divOut).lane(S.i16x8_replace_lane, vsField & 7).set(vd);
        return;
      case 0x33: // VMOV
        this.broadcast(vt, e);
        f.set(this.aLo);
        f.get(vd).get(this.aLo).lane(S.i16x8_extract_lane_u, vsField & 7);
        f.lane(S.i16x8_replace_lane, vsField & 7).set(vd);
        return;
      case 0x37: case 0x3f: return; // VNOP, VNULL

      // VRNDP, VRNDN, VMULQ, VMACQ. A call out is no shame: everything
      // involved goes back to memory, the interpreter does its thing there,
      // and what it changed is loaded again.
      case 0x02: case 0x0a: case 0x03: case 0x0b: { // MPEG rounding: rare
        const regs = new Set([vsField, vt, (op >>> 6) & 31]);
        for (const i of regs) this.storeVpr(i);
        this.storeVectorState();
        f.i32(op).call(fn("vop"));
        this.loadVpr((op >>> 6) & 31);
        this.loadVectorState();
        return;
      }
      default: // reserved: the sum goes to the accumulator, vd clears
        operands();
        f.get(s).get(t).simd(S.i16x8_add).set(this.aLo);
        this.zero(vd);
        return;
    }
  }

  /** Compare epilogue: pick s where the mask is set, else t; the rest of
   *  the flags clear. */
  private select(mask: number, result: () => void): void {
    this.f.get(this.s).get(this.t).get(mask).simd(S.v128_bitselect);
    result();
    this.zero(this.ccH, this.coL, this.coH);
  }
}
