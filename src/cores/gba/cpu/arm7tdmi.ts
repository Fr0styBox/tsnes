/**
 * ARM7TDMI: the GBA's processor, at 16.78 MHz.
 *
 * The 6502 and its relatives have a handful of registers, and instructions
 * that work on memory directly. ARM is the opposite, a RISC design: 16
 * registers of 32 bits, and arithmetic only between those. Memory is reached
 * by loads and stores alone. Descendants of this very design are in every
 * phone today.
 *
 * The letters in the name: T for Thumb, D and I for debugging aids, M for the
 * fast multiplier.
 *
 * == Two instruction sets ==
 *
 *   ARM    32 bits per instruction. Every one can be made conditional, and
 *          most can shift an operand along the way. (arm.ts)
 *   Thumb  16 bits per instruction: the most common ARM instructions in a
 *          shorter form. (thumb.ts)
 *
 * Thumb exists because of memory like the GBA's cartridge, which delivers 16
 * bits at a time. An ARM instruction from there takes two reads, a Thumb
 * instruction one. So games are mostly Thumb, with the few routines that
 * matter for speed written in ARM and copied to fast internal RAM. A program
 * switches with the BX instruction, whenever it likes.
 *
 * == The pipeline ==
 *
 * The processor works on three instructions at once: while it executes one,
 * it decodes the next and fetches the one after that. Two things follow.
 *
 * R15 is the program counter, and it points at what is being fetched. An
 * instruction that reads R15 sees its own address plus 8 (in Thumb, plus 4).
 * Compilers know that and subtract it.
 *
 * A jump throws away the two instructions that were on their way, and has to
 * fetch two new ones before anything can be executed. That is why a jump
 * takes three fetches, and why unrolling a loop makes it faster.
 *
 * The two waiting instructions are `pipeline`. What matters is that they are
 * fetched when the hardware fetches them, not only in terms of time: a
 * program that overwrites the instruction right behind the current one still
 * executes the old one.
 *
 * == Time ==
 *
 * Nothing here counts cycles. Each fetch, load, store and internal cycle is a
 * call to the bus, in the order the hardware makes them, and the bus knows how
 * long each takes (../bus.ts). For that, the CPU tells it one more thing:
 * whether an access is to the address right after the last one. Such a
 * "sequential" access is often cheaper.
 *
 * == Seven modes ==
 *
 * Interrupts and other exceptions switch the CPU to a mode of its own, and
 * each mode has its own R13 and R14 (and FIQ, for especially fast handlers,
 * also its own R8-R12). So a handler finds an empty stack pointer of its own,
 * and the return address doesn't overwrite anything. The registers that are
 * out of sight are in `banks`.
 *
 * Documentation: the ARM7TDMI Data Sheet (ARM DDI 0029E), and "GBATEK" by
 * nocash, which also has what the data sheet calls unpredictable.
 */

import type { StateReader, StateWriter } from "../../shared/serialize";
import { ARM_INSTRUCTIONS } from "./arm";
import { THUMB_INSTRUCTIONS } from "./thumb";

/** Is this access to the address behind the previous one? */
export const enum Access {
  NonSequential = 0,
  Sequential = 1,
}

/**
 * What the CPU is connected to. Values are signed 32-bit integers, addresses
 * may be anything: it is up to the bus to ignore the lowest bits, as the
 * GBA's does. `fetch` is a read of an instruction. Memory can't tell the
 * difference, but the GBA's cartridge prefetch only works for those.
 */
export interface BusArm7 {
  fetch32(address: number, access: Access): number;
  fetch16(address: number, access: Access): number;
  read32(address: number, access: Access): number;
  read16(address: number, access: Access): number;
  read8(address: number, access: Access): number;
  write32(address: number, value: number, access: Access): void;
  write16(address: number, value: number, access: Access): void;
  write8(address: number, value: number, access: Access): void;
  /** A cycle in which the CPU doesn't need the bus. */
  idle(): void;
  /** SWP reads and writes without letting anybody in between. */
  lock(on: boolean): void;
}

/** The bits of a status register that exist: four flags, and the lowest eight
 *  for interrupts, Thumb and the mode. The rest always reads as 0. */
export const STATUS_BITS = 0xf00000ff;

/** The lowest 5 bits of the status register. */
export const enum Mode {
  User = 0x10,
  /** Fast interrupt. The GBA doesn't use it. */
  Fiq = 0x11,
  Irq = 0x12,
  /** Entered by SWI, the instruction for calling the BIOS. */
  Supervisor = 0x13,
  Abort = 0x17,
  Undefined = 0x1b,
  /** Shares User's registers, but may change the mode. Games run in it. */
  System = 0x1f,
}

/** Which registers belong to a mode: 0 for User and System. */
const enum Bank {
  User,
  Fiq,
  Supervisor,
  Abort,
  Irq,
  Undefined,
}

function bankOf(mode: number): Bank {
  switch (mode) {
    case Mode.Fiq: return Bank.Fiq;
    case Mode.Irq: return Bank.Irq;
    case Mode.Supervisor: return Bank.Supervisor;
    case Mode.Abort: return Bank.Abort;
    case Mode.Undefined: return Bank.Undefined;
    default: return Bank.User;
  }
}

/** Where the CPU goes when something happens. These are the first bytes of
 *  the BIOS; each has room for one instruction, a jump. */
export const enum Vector {
  Reset = 0x00,
  Undefined = 0x04,
  SoftwareInterrupt = 0x08,
  Irq = 0x18,
}

export class Arm7tdmi {
  /** The 16 registers as the current mode sees them. By convention R13 is the
   *  stack pointer (SP), and by design R14 receives the return address of
   *  calls (LR), and R15 is the program counter. */
  readonly r = new Int32Array(16);

  // The status register (CPSR), in pieces, because its pieces are used far
  // more often than the whole. Flags are 0 or 1.
  /** Negative: bit 31 of the last result. */
  n = 0;
  /** Zero: the last result was 0. */
  z = 0;
  /** Carry. */
  c = 0;
  /** Overflow of signed numbers. */
  v = 0;
  /** 1: no interrupts, please. */
  irqDisable = 1;
  fiqDisable = 1;
  /** 1: executing Thumb instructions. */
  thumb = 0;
  mode: number = Mode.Supervisor;

  /** R8-R14 of each mode while it isn't active, 7 for each bank. */
  readonly banks = new Int32Array(6 * 7);
  /** Saved status: what CPSR was before an exception, for each bank. (User
   *  has none, and its place stays unused.) */
  readonly spsr = new Int32Array(6);

  /** The next two instructions: decoded, and just fetched. */
  readonly pipeline = new Int32Array(2);
  /** Kind of the next fetch. A load or store in between breaks the sequence. */
  nextFetch = Access.NonSequential;
  /** Did the current instruction jump? */
  private jumped = false;
  /** Some registers are mixed up: see `stepWithMixedRegisters`. This only lasts
   *  for a moment within `step`, so savestates needn't know. */
  mixed = false;
  private readonly unmixed = new Int32Array(7);
  private readonly mixture = new Int32Array(7);
  /** What `irqDisable` was before the current instruction. */
  private irqDisabledBefore = 1;

  /**
   * What to do about undefined instructions inside the BIOS. Ours has some,
   * where it hands over to a function in TypeScript (../bios/program.ts). False
   * means that the function isn't finished, and wants to go on in a moment.
   */
  onTrap: ((instruction: number) => boolean) | null = null;

  constructor(readonly bus: BusArm7) {}

  // ---- running ---------------------------------------------------------------------

  /** Execute one instruction. */
  step(): void {
    const { r, pipeline } = this;
    const instruction = pipeline[0];
    pipeline[0] = pipeline[1];
    this.jumped = false;
    this.irqDisabledBefore = this.irqDisable;
    // This fetch happens during the first cycle of the instruction, so an
    // instruction with nothing else to do on the bus takes no time besides.
    if (this.thumb) {
      pipeline[1] = this.bus.fetch16(r[15] & ~1, this.nextFetch);
      this.nextFetch = Access.Sequential;
      THUMB_INSTRUCTIONS[(instruction >>> 6) & 0x3ff](this, instruction);
      if (!this.jumped) r[15] += 2;
    } else {
      pipeline[1] = this.bus.fetch32(r[15] & ~3, this.nextFetch);
      this.nextFetch = Access.Sequential;
      if (this.condition(instruction >>> 28)) {
        ARM_INSTRUCTIONS[((instruction >>> 16) & 0xff0) | ((instruction >>> 4) & 0xf)](this, instruction);
      }
      if (!this.jumped) r[15] += 4;
    }
  }

  /** Continue at `address`, in ARM or Thumb, whichever is active: fetch two
   *  instructions. */
  jump(address: number): void {
    const { r, pipeline, bus } = this;
    this.jumped = true;
    if (this.thumb) {
      address &= ~1;
      pipeline[0] = bus.fetch16(address, Access.NonSequential);
      pipeline[1] = bus.fetch16(address + 2, Access.Sequential);
      r[15] = address + 4;
    } else {
      address &= ~3;
      pipeline[0] = bus.fetch32(address, Access.NonSequential);
      pipeline[1] = bus.fetch32(address + 4, Access.Sequential);
      r[15] = address + 8;
    }
    this.nextFetch = Access.Sequential;
  }

  /** Execute the current instruction once more, after a possible interrupt. */
  repeat(instruction: number): void {
    this.pipeline[1] = this.pipeline[0];
    this.pipeline[0] = instruction;
    this.jumped = true; // R15 stays where it is, and what is there is fetched again
  }

  /**
   * The condition in the top 4 bits of every ARM instruction. If it isn't met,
   * the instruction does nothing, and takes one fetch to do it. That is
   * cheaper than jumping over it.
   *
   * CMP a, b computes a - b, and then the names make sense: EQ (equal) if the
   * result was zero, LT (less than) if it was negative, allowing for overflow,
   * and so on. HI, LS, CS and CC compare unsigned numbers.
   */
  condition(code: number): boolean {
    switch (code) {
      case 0xe: return true; // AL: always
      case 0x0: return this.z === 1; // EQ
      case 0x1: return this.z === 0; // NE
      case 0x2: return this.c === 1; // CS
      case 0x3: return this.c === 0; // CC
      case 0x4: return this.n === 1; // MI: minus
      case 0x5: return this.n === 0; // PL: plus
      case 0x6: return this.v === 1; // VS
      case 0x7: return this.v === 0; // VC
      case 0x8: return this.c === 1 && this.z === 0; // HI: higher
      case 0x9: return this.c === 0 || this.z === 1; // LS: lower or same
      case 0xa: return this.n === this.v; // GE
      case 0xb: return this.n !== this.v; // LT
      case 0xc: return this.z === 0 && this.n === this.v; // GT
      case 0xd: return this.z === 1 || this.n !== this.v; // LE
      default: return false; // NV: never. Later ARMs use it for other things.
    }
  }

  // ---- status ----------------------------------------------------------------------

  setNZ(result: number): void {
    this.n = result >>> 31;
    this.z = result === 0 ? 1 : 0;
  }

  get cpsr(): number {
    return (
      (this.n << 31) | (this.z << 30) | (this.c << 29) | (this.v << 28) |
      (this.irqDisable << 7) | (this.fiqDisable << 6) | (this.thumb << 5) | this.mode
    );
  }

  /** Everything at once, as when returning from an exception. */
  set cpsr(value: number) {
    this.setFlags(value);
    this.irqDisable = (value >>> 7) & 1;
    this.fiqDisable = (value >>> 6) & 1;
    this.thumb = (value >>> 5) & 1;
    this.switchMode(value & 0x1f);
  }

  /** Only the flags, which is all that User mode may change. */
  setFlags(value: number): void {
    this.n = value >>> 31;
    this.z = (value >>> 30) & 1;
    this.c = (value >>> 29) & 1;
    this.v = (value >>> 28) & 1;
  }

  /** Does the current mode have a saved status? */
  get hasSpsr(): boolean {
    return bankOf(this.mode) !== Bank.User;
  }

  /** Without one of its own, a mode reads the current status instead. */
  get savedStatus(): number {
    return this.hasSpsr ? this.spsr[bankOf(this.mode)] : this.cpsr;
  }

  set savedStatus(value: number) {
    if (this.hasSpsr) this.spsr[bankOf(this.mode)] = value & STATUS_BITS;
  }

  // ---- modes and exceptions --------------------------------------------------------

  /** Put away the registers of one mode and bring out those of another. */
  switchMode(mode: number): void {
    mode |= 0x10; // this bit is always set
    const from = bankOf(this.mode);
    const to = bankOf(mode);
    this.mode = mode;
    if (from === to) return;
    if (this.mixed) this.unmix();
    const { r, banks } = this;
    banks[from * 7 + 5] = r[13];
    banks[from * 7 + 6] = r[14];
    r[13] = banks[to * 7 + 5];
    r[14] = banks[to * 7 + 6];
    // R8-R12 only exist twice: once for FIQ, and once for everybody else.
    if (from === Bank.Fiq || to === Bank.Fiq) {
      const old = from === Bank.Fiq ? Bank.Fiq : Bank.User;
      const now = to === Bank.Fiq ? Bank.Fiq : Bank.User;
      for (let i = 0; i < 5; i++) {
        banks[old * 7 + i] = r[8 + i];
        r[8 + i] = banks[now * 7 + i];
      }
    }
  }

  /** A register, as the current mode sees it or, for the LDM and STM that ask
   *  for that, as User mode does. */
  register(i: number, user: boolean): number {
    return user && this.isHidden(i) ? this.banks[i - 8] : this.r[i];
  }

  setRegister(i: number, value: number, user: boolean): void {
    if (user && this.isHidden(i)) this.banks[i - 8] = value;
    else this.r[i] = value;
  }

  /**
   * Execute the instruction after an LDM that loaded User mode's registers.
   *
   * To reach those, the CPU connects them to its internal lines although another
   * mode is active, and it is a little slow to disconnect them again. During
   * the next cycle, both versions of a register are on the same lines, and
   * reading gives a mixture: a bit is 1 if it is 1 in either. The data sheet only
   * says to put an instruction there that doesn't use them. Writing works as
   * usual. (Test ROMs: alyosha's LDM/.)
   */
  stepWithMixedRegisters(): void {
    const { r, banks } = this;
    r[15] += 4; // the LDM is finished
    for (let i = 8; i < 15; i++) {
      this.unmixed[i - 8] = r[i];
      if (this.isHidden(i)) r[i] |= banks[i - 8];
      this.mixture[i - 8] = r[i];
    }
    this.mixed = true;
    this.step();
    if (this.mixed) this.unmix();
    this.jumped = true; // R15 is already right
  }

  /** The first cycle is over: put back the registers that haven't been written. */
  unmix(): void {
    this.mixed = false;
    for (let i = 0; i < 7; i++) {
      if (this.r[8 + i] === this.mixture[i]) this.r[8 + i] = this.unmixed[i];
    }
  }

  /** Is User mode's version of this register put away at the moment? */
  private isHidden(i: number): boolean {
    const bank = bankOf(this.mode);
    return bank !== Bank.User && i >= (bank === Bank.Fiq ? 8 : 13) && i < 15;
  }

  /**
   * Leave the program for one of the BIOS's vectors, in another mode, with
   * interrupts off. `returnTo` goes into the new mode's R14, and the status
   * into its SPSR, so that one instruction at the end of the handler can
   * restore both: MOVS PC, LR.
   */
  exception(vector: Vector, mode: Mode, returnTo: number): void {
    const status = this.cpsr;
    this.switchMode(mode);
    this.savedStatus = status;
    this.r[14] = returnTo;
    this.thumb = 0; // the vectors are ARM code
    this.irqDisable = 1;
    this.jump(vector);
  }

  /**
   * Would the CPU accept an interrupt now, between two instructions?
   *
   * It decides that during the last cycle of the instruction before. If that is
   * the one that changes the flag, and takes only this one cycle, the change
   * comes too late to matter. So an interrupt can still get in right after
   * they have been switched off with MSR. If it returned from an exception,
   * that was a jump, and took long enough. (Test ROM: alyosha's psr/psr.)
   */
  get acceptsInterrupts(): boolean {
    return (this.jumped ? this.irqDisable : this.irqDisabledBefore) === 0;
  }

  /**
   * An interrupt arrived, and the CPU accepts it before the next instruction.
   *
   * That instruction is the one in pipeline[0], at R15 - 8 (or - 4). Its first
   * fetch is already under way and can't be called back, so it costs time.
   * The address to return to is off by 4 in both instruction sets: handlers
   * end in SUBS PC, LR, #4.
   */
  interrupt(): void {
    const { r } = this;
    if (this.thumb) {
      this.bus.fetch16(r[15] & ~1, this.nextFetch);
      this.exception(Vector.Irq, Mode.Irq, r[15]);
    } else {
      this.bus.fetch32(r[15] & ~3, this.nextFetch);
      this.exception(Vector.Irq, Mode.Irq, r[15] - 4);
    }
  }

  // ---- savestates ------------------------------------------------------------------

  saveState(w: StateWriter): void {
    w.i32s(this.r);
    w.i32(this.cpsr);
    w.i32s(this.banks);
    w.i32s(this.spsr);
    w.i32s(this.pipeline);
    w.u8(this.nextFetch);
    w.bool(this.jumped);
    w.u8(this.irqDisabledBefore);
  }

  loadState(r: StateReader): void {
    const registers = new Int32Array(16);
    r.i32s(registers);
    // Setting the status moves registers between banks, so do it first.
    this.cpsr = r.i32();
    this.r.set(registers);
    r.i32s(this.banks);
    r.i32s(this.spsr);
    r.i32s(this.pipeline);
    this.nextFetch = r.u8();
    this.jumped = r.bool();
    this.irqDisabledBefore = r.u8();
  }
}
