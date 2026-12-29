/**
 * The CPU: a Sharp SM83, somewhere between Intel's 8080 and Zilog's Z80.
 *
 * It isn't a chip of its own. Processor, picture, sound and timers share one
 * piece of silicon, which kept the Game Boy small and its batteries alive.
 *
 * == Registers ==
 *
 *   A F   accumulator, and the flags
 *   B C   \
 *   D E    > eight bits each, or sixteen as a pair: BC, DE, HL
 *   H L   /
 *   SP    stack pointer; the stack grows downwards
 *   PC    address of the next instruction
 *
 * HL is the favourite: wherever an instruction can name a register, it can
 * also say "(HL)", the byte in memory that HL points to. Next to a 6502, which
 * has three registers and lives in its zero page, programs here keep far more
 * in the CPU.
 *
 * Four flags live in the upper half of F. The lower half is always 0.
 *
 *   Z $80  the result was zero
 *   N $40  the last operation was a subtraction  \ only DAA looks
 *   H $20  carry out of bit 3                    / at these two
 *   C $10  carry out of bit 7
 *
 * == How opcodes are built ==
 *
 * Seen in octal, the table of opcodes has a plan. $40-$7F is "copy register to
 * register", with three bits for the target and three for the source.
 * $80-$BF is "calculate with A", three bits for the operation, three for the
 * operand. The three bits always mean the same:
 *
 *   0 B   1 C   2 D   3 E   4 H   5 L   6 (HL)   7 A
 *
 * So a third of the opcodes takes two lines below. $CB is a prefix for 256
 * more (shifts and single bits), all of which follow a plan like that.
 *
 * == Timing ==
 *
 * Everything takes a multiple of four clocks: a machine cycle, "M-cycle",
 * about a microsecond. In each one the CPU either reads a byte, writes a byte,
 * or is busy with itself. This file makes exactly the same sequence of
 * read(), write() and idle() calls as the hardware, one call per M-cycle, and
 * the bus moves the rest of the console along in each. That is all there is
 * to timing: no table of durations is needed anywhere.
 *
 * The real chip overlaps instructions. It fetches the next opcode while the
 * current instruction does its last bit of work inside the CPU. The sequence
 * on the bus is the same if we say that each instruction begins with its own
 * fetch, and that is easier to follow. The overlap only shows in a few odd
 * places (interrupts, HALT), where the comments mention it.
 *
 * Tests: SingleStepTests (every opcode, 1,000 cases each, with bus activity),
 * blargg's cpu_instrs, instr_timing and mem_timing, mooneye's acceptance tests.
 */

import type { StateReader, StateWriter } from "../../shared/serialize";

/** What the CPU sees of the console. Each call down to stop() is at least one
 *  M-cycle. */
export interface CpuBus {
  read(addr: number): number;
  write(addr: number, value: number): void;
  /** A cycle without a transfer. `addr` is what the CPU puts on the address
   *  lines meanwhile, which matters to one bug of the first Game Boy
   *  (ppu/oam-bug.ts). */
  idle(addr: number): void;
  /** Like read(), but the CPU also adds 1 to the address or subtracts it in
   *  the same cycle. Only the same bug cares. */
  readAndCount(addr: number): number;
  /** A cycle in which the CPU sleeps. Says whether something has woken it. */
  sleep(): boolean;
  /** STOP was executed. Returns Stop.SkipByte, Stop.Sleep, both or 0. */
  stop(): number;
  /** An opcode has been fetched. This is where the Color's DMA can take the bus
   *  away from the CPU, which then stands still. */
  fetched(): void;
  /** Interrupts that have been requested (IF). This and the next two take no
   *  time. */
  requested(): number;
  /** ...that the program wants to hear of (IE)... */
  enabled(): number;
  /** ...and that are both. */
  pending(): number;
  /** Tell the hardware that the CPU has reacted to this one. */
  acknowledge(bit: number): void;
}

/** What becomes of the CPU after STOP. */
export const enum Stop {
  /** The byte after the opcode is ignored. */
  SkipByte = 1,
  /** It sleeps, as after HALT. */
  Sleep = 2,
}

const Z = 0x80;
const N = 0x40;
const H = 0x20;
const C = 0x10;

export const NOTHING = -1;

export class Cpu {
  a = 0;
  f = 0;
  b = 0;
  c = 0;
  d = 0;
  e = 0;
  h = 0;
  l = 0;
  sp = 0;
  pc = 0;

  /** "Interrupt master enable". Not a register: only EI, DI, RETI and taking
   *  an interrupt change it. */
  ime = false;
  /** EI works with a delay of one instruction. So "EI, RET" returns before the
   *  next interrupt comes, and interrupts can't pile up on the stack. */
  imeSoon = false;
  /** HALT: asleep until an interrupt is requested. */
  halted = false;
  /** The next opcode fetch forgets to move on (see halt()). */
  haltBug = false;
  /** An opcode that was fetched ahead of time, or NOTHING. */
  early = NOTHING;
  /** One of eleven opcodes that don't exist. The CPU hangs until the console
   *  is switched off. */
  locked = false;

  /**
   * Called for LD B,B, which does nothing. Test ROMs use it to say "finished",
   * and debuggers as a breakpoint.
   */
  onBreakpoint: (() => void) | null = null;

  constructor(private readonly bus: CpuBus) {}

  // ---- register pairs ------------------------------------------------------

  get bc(): number {
    return (this.b << 8) | this.c;
  }
  set bc(v: number) {
    this.b = (v >> 8) & 0xff;
    this.c = v & 0xff;
  }
  get de(): number {
    return (this.d << 8) | this.e;
  }
  set de(v: number) {
    this.d = (v >> 8) & 0xff;
    this.e = v & 0xff;
  }
  get hl(): number {
    return (this.h << 8) | this.l;
  }
  set hl(v: number) {
    this.h = (v >> 8) & 0xff;
    this.l = v & 0xff;
  }

  /** The operand that three bits of an opcode stand for. (HL) costs a read. */
  private get(index: number): number {
    switch (index) {
      case 0: return this.b;
      case 1: return this.c;
      case 2: return this.d;
      case 3: return this.e;
      case 4: return this.h;
      case 5: return this.l;
      case 6: return this.bus.read(this.hl);
      default: return this.a;
    }
  }

  private set(index: number, v: number): void {
    switch (index) {
      case 0: this.b = v; break;
      case 1: this.c = v; break;
      case 2: this.d = v; break;
      case 3: this.e = v; break;
      case 4: this.h = v; break;
      case 5: this.l = v; break;
      case 6: this.bus.write(this.hl, v); break;
      default: this.a = v;
    }
  }

  /** Two bits of an opcode stand for a pair. */
  private getPair(index: number): number {
    switch (index) {
      case 0: return this.bc;
      case 1: return this.de;
      case 2: return this.hl;
      default: return this.sp;
    }
  }

  private setPair(index: number, v: number): void {
    switch (index) {
      case 0: this.bc = v; break;
      case 1: this.de = v; break;
      case 2: this.hl = v; break;
      default: this.sp = v & 0xffff;
    }
  }

  /** ...and two for a condition: NZ, Z, NC, C. */
  private condition(index: number): boolean {
    const flag = this.f & (index & 2 ? C : Z);
    return index & 1 ? flag !== 0 : flag === 0;
  }

  // ---- reading the program, and the stack ------------------------------------

  /** The byte at PC, which moves on. */
  private next(): number {
    const v = this.bus.read(this.pc);
    this.pc = (this.pc + 1) & 0xffff;
    return v;
  }

  /** Two bytes, the lower one first, as everywhere in this machine. */
  private next16(): number {
    const low = this.next();
    return low | (this.next() << 8);
  }

  private push(v: number): void {
    // The stack pointer moves before each write. For the first one, that
    // takes a cycle of its own.
    this.bus.idle(this.sp);
    this.sp = (this.sp - 1) & 0xffff;
    this.bus.write(this.sp, v >> 8);
    this.sp = (this.sp - 1) & 0xffff;
    this.bus.write(this.sp, v & 0xff);
  }

  private pop(): number {
    const low = this.bus.readAndCount(this.sp);
    this.sp = (this.sp + 1) & 0xffff;
    const high = this.bus.read(this.sp);
    this.sp = (this.sp + 1) & 0xffff;
    return (high << 8) | low;
  }

  // ==========================================================================
  // One step
  // ==========================================================================

  /** Execute one instruction, take an interrupt, or sleep for one cycle. */
  step(): void {
    if (this.halted) {
      if (this.bus.sleep()) this.halted = false;
      return;
    }
    if (this.locked) {
      this.bus.idle(this.pc);
      return;
    }

    // After HALT, the opcode is here already; see halt().
    const op = this.early === NOTHING ? this.bus.read(this.pc) : this.early;
    this.early = NOTHING;
    this.bus.fetched();
    // A request that arrives during the fetch is in time. But if EI was the
    // last instruction, its effect comes too late for this one.
    const interrupt = this.ime && this.bus.pending() !== 0;
    if (this.imeSoon) {
      this.imeSoon = false;
      this.ime = true;
    }
    if (interrupt) {
      this.interrupt();
      return;
    }
    if (this.haltBug) this.haltBug = false;
    else this.pc = (this.pc + 1) & 0xffff;
    this.execute(op);
  }

  /**
   * Call the handler of the most important interrupt. Five cycles:
   *
   *   1  the next opcode, just fetched by step(), is thrown away
   *   2  PC goes back to that opcode
   *   3  the stack pointer moves          \
   *   4  upper half of PC to the stack     > as in push()
   *   5  lower half of PC to the stack    /
   *
   * Which interrupt it is gets decided at the last moment, in the fifth cycle
   * (Gambatte: irq_precedence/late_m0irq_vs_tima). That has a strange
   * consequence. If SP is $0000, the fourth cycle writes to $FFFF, which is IE.
   * It can switch off the very interrupt that is being taken. If no other one
   * is waiting then, the CPU jumps to $0000. A change of IE in the fifth cycle
   * comes too late (mooneye: acceptance/interrupts/ie_push).
   */
  private interrupt(): void {
    this.ime = false;
    this.bus.idle(this.pc);
    this.bus.idle(this.sp);
    this.sp = (this.sp - 1) & 0xffff;
    this.bus.write(this.sp, this.pc >> 8);
    const enabled = this.bus.enabled();
    this.sp = (this.sp - 1) & 0xffff;
    this.bus.write(this.sp, this.pc & 0xff);
    const pending = this.bus.requested() & enabled;

    if (pending === 0) {
      this.pc = 0;
      return;
    }
    const bit = pending & -pending; // the lowest bit that is set
    this.bus.acknowledge(bit);
    this.pc = 0x40 + 8 * (31 - Math.clz32(bit));
  }

  /**
   * HALT stops the CPU's clock until an interrupt is requested. That is how a
   * game waits for the next frame, and why its batteries last: a program that
   * waits in a loop instead uses noticeably more power.
   *
   * It wakes up even with IME off; then no handler is called and the program
   * simply goes on.
   *
   * This is the one instruction where the overlap shows (see "Timing" above):
   * the next opcode is fetched before HALT decides what to do. If an interrupt
   * is waiting by then, the CPU doesn't go to sleep at all, and stumbles. It
   * has the opcode, but PC hasn't moved on, so that byte is used twice (blargg:
   * halt_bug; AGE: halt/halt-m0-interrupt).
   */
  private halt(): void {
    this.early = this.bus.read(this.pc);
    if (this.bus.pending() === 0) {
      this.halted = true;
    } else if (this.ime) {
      // "EI, HALT" with an interrupt waiting: it is taken before HALT has done
      // its work, so afterwards HALT is executed again (SameSuite:
      // interrupt/ei_delay_halt).
      this.pc = (this.pc - 1) & 0xffff;
    } else {
      this.haltBug = true;
    }
  }

  /** Much like HALT, but the bus decides what it means (see stop() there). */
  private stop(): void {
    const result = this.bus.stop();
    if (result & Stop.SkipByte) this.pc = (this.pc + 1) & 0xffff;
    if (result & Stop.Sleep) {
      this.halted = true;
      this.early = this.bus.read(this.pc);
    }
  }

  // ==========================================================================
  // Arithmetic
  // ==========================================================================

  /** The eight operations with A, by the three bits that select them. */
  private alu(operation: number, v: number): void {
    const { a } = this;
    switch (operation) {
      case 0: this.a = this.add(v, 0); break; //              ADD
      case 1: this.a = this.add(v, (this.f & C) >> 4); break; // ADC, with carry
      case 2: this.a = this.subtract(v, 0); break; //         SUB
      case 3: this.a = this.subtract(v, (this.f & C) >> 4); break; // SBC
      case 4: //                                              AND
        this.a = a & v;
        this.f = (this.a ? 0 : Z) | H; // H is always set here, as on the Z80
        break;
      case 5: //                                              XOR
        this.a = a ^ v;
        this.f = this.a ? 0 : Z;
        break;
      case 6: //                                              OR
        this.a = a | v;
        this.f = this.a ? 0 : Z;
        break;
      default: //                                             CP
        this.subtract(v, 0); // a subtraction whose result nobody keeps
    }
  }

  private add(v: number, carry: number): number {
    const sum = this.a + v + carry;
    this.f =
      ((sum & 0xff) === 0 ? Z : 0) |
      ((this.a & 0xf) + (v & 0xf) + carry > 0xf ? H : 0) |
      (sum > 0xff ? C : 0);
    return sum & 0xff;
  }

  private subtract(v: number, borrow: number): number {
    const difference = this.a - v - borrow;
    this.f =
      ((difference & 0xff) === 0 ? Z : 0) |
      N |
      ((this.a & 0xf) - (v & 0xf) - borrow < 0 ? H : 0) |
      (difference < 0 ? C : 0);
    return difference & 0xff;
  }

  /** INC and DEC leave the carry alone, so that loops over long numbers can
   *  count without losing it. */
  private increment(v: number): number {
    const result = (v + 1) & 0xff;
    this.f = (this.f & C) | (result ? 0 : Z) | ((v & 0xf) === 0xf ? H : 0);
    return result;
  }

  private decrement(v: number): number {
    const result = (v - 1) & 0xff;
    this.f = (this.f & C) | (result ? 0 : Z) | N | ((v & 0xf) === 0 ? H : 0);
    return result;
  }

  /** ADD HL,pair. The adder is eight bits wide, so this takes a second cycle
   *  for the upper half. That is also where H and C come from. */
  private addToHl(v: number): void {
    const { hl } = this;
    this.bus.idle(this.pc);
    const sum = hl + v;
    this.f =
      (this.f & Z) |
      ((hl & 0xfff) + (v & 0xfff) > 0xfff ? H : 0) |
      (sum > 0xffff ? C : 0);
    this.hl = sum;
  }

  /** SP plus a signed byte. The flags come from adding the lower halves
   *  without a sign, whichever direction it goes. */
  private spPlus(offset: number): number {
    const { sp } = this;
    this.f =
      ((sp & 0xf) + (offset & 0xf) > 0xf ? H : 0) |
      ((sp & 0xff) + offset > 0xff ? C : 0);
    return (sp + ((offset << 24) >> 24)) & 0xffff;
  }

  /**
   * DAA, "decimal adjust". Scores are often kept with one decimal digit in
   * each half of a byte, because that is easy to draw. After adding or
   * subtracting such numbers the ordinary way, digits may have run past 9.
   * This repairs them, and is the only use for the N and H flags: they say
   * what happened before.
   */
  private decimalAdjust(): void {
    let correction = 0;
    let carry = this.f & C;
    if (this.f & N) {
      if (this.f & H) correction |= 0x06;
      if (carry) correction |= 0x60;
      this.a = (this.a - correction) & 0xff;
    } else {
      if (this.f & H || (this.a & 0xf) > 9) correction |= 0x06;
      if (carry || this.a > 0x99) {
        correction |= 0x60;
        carry = C;
      }
      this.a = (this.a + correction) & 0xff;
    }
    this.f = (this.a ? 0 : Z) | (this.f & N) | carry;
  }

  /** The eight ways to shift, by the three bits that select them. */
  private shift(operation: number, v: number): number {
    const carry = (this.f & C) >> 4;
    let result: number;
    let out: number; // the bit that falls out goes to the carry
    switch (operation) {
      case 0: // RLC: around in a circle, to the left
        out = v >> 7;
        result = (v << 1) | out;
        break;
      case 1: // RRC: the same to the right
        out = v & 1;
        result = (v >> 1) | (out << 7);
        break;
      case 2: // RL: a circle of nine bits, with the carry as the ninth
        out = v >> 7;
        result = (v << 1) | carry;
        break;
      case 3: // RR
        out = v & 1;
        result = (v >> 1) | (carry << 7);
        break;
      case 4: // SLA: times two
        out = v >> 7;
        result = v << 1;
        break;
      case 5: // SRA: halves a signed number (bit 7 stays)
        out = v & 1;
        result = (v >> 1) | (v & 0x80);
        break;
      case 6: // SWAP: exchange the halves. Sharp's own; the Z80 doesn't have it.
        out = 0;
        result = (v >> 4) | (v << 4);
        break;
      default: // SRL: halves an unsigned number
        out = v & 1;
        result = v >> 1;
    }
    result &= 0xff;
    this.f = (result ? 0 : Z) | (out ? C : 0);
    return result;
  }

  // ==========================================================================
  // The instructions
  // ==========================================================================

  private jumpRelative(): void {
    const offset = (this.next() << 24) >> 24; // signed
    this.bus.idle(this.pc);
    this.pc = (this.pc + offset) & 0xffff;
  }

  private jump(): void {
    const target = this.next16();
    this.bus.idle(this.pc);
    this.pc = target;
  }

  private call(): void {
    const target = this.next16();
    this.push(this.pc);
    this.pc = target;
  }

  private return(): void {
    const target = this.pop();
    this.bus.idle(this.pc);
    this.pc = target;
  }

  private execute(op: number): void {
    const { bus } = this;

    // $40-$7F: LD target,source. Where both would be (HL), there is HALT.
    if (op >= 0x40 && op < 0x80) {
      if (op === 0x76) this.halt();
      else {
        this.set((op >> 3) & 7, this.get(op & 7));
        if (op === 0x40) this.onBreakpoint?.();
      }
      return;
    }
    // $80-$BF: calculate with A and a register.
    if (op >= 0x80 && op < 0xc0) {
      this.alu((op >> 3) & 7, this.get(op & 7));
      return;
    }

    switch (op) {
      // ---- $00-$3F: loading, counting, short jumps ----------------------------
      case 0x00: break; // NOP

      case 0x10: this.stop(); break;

      case 0x18: this.jumpRelative(); break; // JR
      case 0x20: case 0x28: case 0x30: case 0x38: // JR condition
        if (this.condition((op >> 3) & 3)) this.jumpRelative();
        else this.next();
        break;

      case 0x01: case 0x11: case 0x21: case 0x31: // LD pair,number
        this.setPair(op >> 4, this.next16());
        break;

      case 0x02: bus.write(this.bc, this.a); break; // LD (BC),A
      case 0x12: bus.write(this.de, this.a); break; // LD (DE),A
      case 0x0a: this.a = bus.read(this.bc); break; // LD A,(BC)
      case 0x1a: this.a = bus.read(this.de); break; // LD A,(DE)

      // Copying a block of memory: HL moves on by itself, in the same cycle.
      case 0x22: bus.write(this.hl, this.a); this.hl++; break; // LD (HL+),A
      case 0x32: bus.write(this.hl, this.a); this.hl--; break; // LD (HL-),A
      case 0x2a: this.a = bus.readAndCount(this.hl); this.hl++; break; // LD A,(HL+)
      case 0x3a: this.a = bus.readAndCount(this.hl); this.hl--; break; // LD A,(HL-)

      // INC/DEC of a pair. Not done by the ALU but by the unit that also
      // moves PC and SP, so there are no flags, and the address lines show the
      // number meanwhile.
      case 0x03: case 0x13: case 0x23: case 0x33: {
        const v = this.getPair(op >> 4);
        bus.idle(v);
        this.setPair(op >> 4, v + 1);
        break;
      }
      case 0x0b: case 0x1b: case 0x2b: case 0x3b: {
        const v = this.getPair(op >> 4);
        bus.idle(v);
        this.setPair(op >> 4, v - 1);
        break;
      }
      case 0x09: case 0x19: case 0x29: case 0x39: // ADD HL,pair
        this.addToHl(this.getPair(op >> 4));
        break;

      // INC, DEC and LD with a number, for each of the eight operands.
      case 0x04: case 0x0c: case 0x14: case 0x1c: case 0x24: case 0x2c: case 0x34: case 0x3c:
        this.set(op >> 3, this.increment(this.get(op >> 3)));
        break;
      case 0x05: case 0x0d: case 0x15: case 0x1d: case 0x25: case 0x2d: case 0x35: case 0x3d:
        this.set(op >> 3, this.decrement(this.get(op >> 3)));
        break;
      case 0x06: case 0x0e: case 0x16: case 0x1e: case 0x26: case 0x2e: case 0x36: case 0x3e:
        this.set(op >> 3, this.next());
        break;

      // The four rotations of A from the 8080: a byte shorter than their
      // twins behind $CB, and they always clear Z.
      case 0x07: case 0x0f: case 0x17: case 0x1f:
        this.a = this.shift(op >> 3, this.a);
        this.f &= C;
        break;

      case 0x08: { // LD (number),SP
        const addr = this.next16();
        bus.write(addr, this.sp & 0xff);
        bus.write((addr + 1) & 0xffff, this.sp >> 8);
        break;
      }

      case 0x27: this.decimalAdjust(); break; // DAA
      case 0x2f: // CPL: flip all bits of A
        this.a ^= 0xff;
        this.f |= N | H;
        break;
      case 0x37: this.f = (this.f & Z) | C; break; // SCF: set the carry
      case 0x3f: this.f = (this.f & (Z | C)) ^ C; break; // CCF: flip it

      // ---- $C0-$FF: calls, stack, long jumps, hardware registers --------------
      case 0xc3: this.jump(); break; // JP
      case 0xc2: case 0xca: case 0xd2: case 0xda: // JP condition
        if (this.condition((op >> 3) & 3)) this.jump();
        else this.next16();
        break;
      case 0xe9: this.pc = this.hl; break; // JP HL

      case 0xcd: this.call(); break; // CALL
      case 0xc4: case 0xcc: case 0xd4: case 0xdc: // CALL condition
        if (this.condition((op >> 3) & 3)) this.call();
        else this.next16();
        break;

      case 0xc9: this.return(); break; // RET
      case 0xc0: case 0xc8: case 0xd0: case 0xd8: // RET condition
        bus.idle(this.pc); // here the decision takes a cycle
        if (this.condition((op >> 3) & 3)) this.return();
        break;
      case 0xd9: // RETI: return from an interrupt handler, without EI's delay
        this.return();
        this.ime = true;
        break;

      // RST: a call to one of eight fixed addresses, in one byte. Games put
      // what they call most often there. $FF is one of them, which is why a
      // program that got lost in empty memory ends up at $38.
      case 0xc7: case 0xcf: case 0xd7: case 0xdf: case 0xe7: case 0xef: case 0xf7: case 0xff:
        this.push(this.pc);
        this.pc = op & 0x38;
        break;

      case 0xc1: this.bc = this.pop(); break; // POP
      case 0xd1: this.de = this.pop(); break;
      case 0xe1: this.hl = this.pop(); break;
      case 0xf1: {
        const v = this.pop();
        this.a = v >> 8;
        this.f = v & 0xf0; // the lower half of F doesn't exist
        break;
      }
      case 0xc5: this.push(this.bc); break; // PUSH
      case 0xd5: this.push(this.de); break;
      case 0xe5: this.push(this.hl); break;
      case 0xf5: this.push((this.a << 8) | this.f); break;

      // Calculate with A and a number.
      case 0xc6: case 0xce: case 0xd6: case 0xde: case 0xe6: case 0xee: case 0xf6: case 0xfe:
        this.alu((op >> 3) & 7, this.next());
        break;

      // The hardware registers are all at $FFxx, so there are short ways to
      // get there. (The Z80 has a separate address space for this.)
      case 0xe0: bus.write(0xff00 | this.next(), this.a); break; // LDH (number),A
      case 0xf0: this.a = bus.read(0xff00 | this.next()); break; // LDH A,(number)
      case 0xe2: bus.write(0xff00 | this.c, this.a); break; //      LD (C),A
      case 0xf2: this.a = bus.read(0xff00 | this.c); break; //      LD A,(C)
      case 0xea: bus.write(this.next16(), this.a); break; //        LD (number),A
      case 0xfa: this.a = bus.read(this.next16()); break; //        LD A,(number)

      case 0xe8: { // ADD SP,signed number
        const offset = this.next();
        bus.idle(this.pc);
        bus.idle(this.pc);
        this.sp = this.spPlus(offset);
        break;
      }
      case 0xf8: { // LD HL,SP + signed number
        const offset = this.next();
        bus.idle(this.pc);
        this.hl = this.spPlus(offset);
        break;
      }
      case 0xf9: // LD SP,HL
        bus.idle(this.hl);
        this.sp = this.hl;
        break;

      case 0xf3: // DI works at once, and takes back an EI just before it
        this.ime = this.imeSoon = false;
        break;
      case 0xfb: this.imeSoon = true; break; // EI

      case 0xcb: this.executeCb(this.next()); break;

      default: // $D3 $DB $DD $E3 $E4 $EB $EC $ED $F4 $FC $FD
        this.locked = true;
    }
  }

  /** The second table, behind the prefix $CB. The upper two bits select what
   *  to do, the next three which bit or which shift, the last three with what. */
  private executeCb(op: number): void {
    const what = (op >> 3) & 7;
    const operand = op & 7;
    const v = this.get(operand);
    switch (op >> 6) {
      case 0: this.set(operand, this.shift(what, v)); break;
      case 1: // BIT: is that bit 0? Nothing is written back.
        this.f = (this.f & C) | H | (v & (1 << what) ? 0 : Z);
        break;
      case 2: this.set(operand, v & ~(1 << what)); break; // RES: clear it
      default: this.set(operand, v | (1 << what)); //        SET
    }
  }

  // ---- savestate -------------------------------------------------------------

  saveState(w: StateWriter): void {
    w.u8(this.a);
    w.u8(this.f);
    w.u16(this.bc);
    w.u16(this.de);
    w.u16(this.hl);
    w.u16(this.sp);
    w.u16(this.pc);
    w.bool(this.ime);
    w.bool(this.imeSoon);
    w.bool(this.halted);
    w.bool(this.haltBug);
    w.bool(this.locked);
    w.i32(this.early);
  }

  loadState(r: StateReader): void {
    this.a = r.u8();
    this.f = r.u8();
    this.bc = r.u16();
    this.de = r.u16();
    this.hl = r.u16();
    this.sp = r.u16();
    this.pc = r.u16();
    this.ime = r.bool();
    this.imeSoon = r.bool();
    this.halted = r.bool();
    this.haltBug = r.bool();
    this.locked = r.bool();
    this.early = r.i32();
  }
}
