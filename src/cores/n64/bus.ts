/**
 * The N64 physical memory map and RCP-side interfaces (milestone N2:
 * MI interrupt fabric, VI timing/interrupts, PI/SI/AI DMA, PIF joybus.
 * The RSP and RDP behind SP/DPC arrive in N3/N4).
 *
 *   0x00000000  RDRAM (4/8MB)
 *   0x03f00000  RDRAM interface registers (stubbed)
 *   0x04000000  SP DMEM (4KB) / 0x04001000 SP IMEM (4KB)
 *   0x04040000  SP registers        0x04100000  DPC registers
 *   0x04300000  MI registers        0x04400000  VI registers
 *   0x04500000  AI registers        0x04600000  PI registers
 *   0x04700000  RI registers        0x04800000  SI registers
 *   0x08000000  cart save domain (PI dom2: SRAM/FlashRAM — N5)
 *   0x10000000  cartridge ROM (PI dom1)
 *   0x13ff0000  ISViewer debug channel (homebrew/n64-systemtest logs)
 *   0x1fc00000  PIF ROM / 0x1fc007c0 PIF RAM (64 bytes)
 *
 * All accesses are big-endian. DMA is modeled as instantaneous with
 * the completion interrupt raised immediately — correct ORDERING, not
 * duration (the documented timing approximation; a game that races a
 * PI DMA against code execution sees it finish "too fast").
 *
 * Events that ARE tracked in time (because games busy-wait on them):
 * the VI beam (VI_CURRENT + the VI interrupt line), AI buffer
 * consumption, RSP slices and the CPU's Count/Compare timer. runUntil()
 * is the event loop: it lets the CPU run blocks up to the next event,
 * handles the event, takes any interrupt, and repeats.
 */

import type { VR4300 } from "./cpu/cpu";
import { CPU_LEFT, type N64Memory, RDRAM_MASK, RDRAM_SIZE, SPMEM_BASE } from "./memory";
import { Rdp } from "./rdp/rdp";
import { VI_CURRENT, VI_INTR, VI_STATUS, VI_V_SYNC } from "./vi";
import { RdpJit } from "./jit/rdp";
import { RspJit, simdSupported } from "./jit/rsp";
import { Rsp } from "./rsp";

// MI interrupt bits (MI_INTR / MI_MASK).
export const MI_SP = 1;
export const MI_SI = 2;
export const MI_AI = 4;
export const MI_VI = 8;
export const MI_PI = 16;
export const MI_DP = 32;

/** NTSC half-lines per frame (525 lines interlaced ≙ 262×2 + 1;
 *  progressive modes see even values 0..524). */
const HALFLINES = 525;

export class N64Bus {
  /**
   * The PIF is a small microcontroller that boots the console and talks to
   * the controllers. This is its mailbox: the game writes a list of commands,
   * and finds the answers in the same place.
   */
  readonly pifRam = new Uint8Array(64);
  /** The Video Interface's registers as written; vi.ts makes the picture. */
  readonly vi = new Uint32Array(16);
  /** 4Kbit EEPROM behind the PIF (save-type detection lands in N5;
   *  the joybus protocol is implemented here). */
  readonly eeprom = new Uint8Array(512);
  eepromDirty = false;

  // MI (MIPS interface — the interrupt concentrator).
  miMode = 0;
  /**
   * MI_INTR: a bit for each source that wants attention. MI_MASK has the ones
   * the game cares about, and the CPU has a single line for all of it.
   */
  miIntr = 0;
  miMask = 0;
  /** Wired to the CPU's IP2 line by the machine. */
  onIrqChange: (pending: boolean) => void = () => {};
  /** Packed controller word per channel (see packPad in n64.ts). */
  readPad: (ch: number) => number = () => 0;

  // PI (cart DMA).
  // Peripheral Interface. A cartridge is slow, so nothing is read from it
  // directly if it can be helped: the game asks for a block to be copied to
  // RDRAM and gets an interrupt when it's there.
  piDramAddr = 0;
  piCartAddr = 0;

  // SI (PIF DMA).
  // Serial Interface: moves PIF RAM's 64 bytes to and from RDRAM.
  siDramAddr = 0;

  // AI (audio DMA): a two-slot FIFO of buffer lengths plus an output
  // ring the host drains. Samples convert to mono float on arrival.
  aiDramAddr = 0;
  aiDacRate = 0;
  aiControl = 0;
  aiLens: number[] = [];
  aiBusyUntil = 0; // cycle when the playing buffer finishes
  readonly aiOut = new Float32Array(0x10000);
  aiOutWrite = 0;

  /** ISViewer: memory-mapped debug text (n64-systemtest reports here).
   *  Writes to +0x14 flush `length` bytes of the buffer at +0x20. */
  isviewerBuf = new Uint8Array(0x1000);
  isviewerText = "";

  /** The absolute cycle the CPU may run to before coming back here. It
   *  counts CPU_LEFT down towards it, which makes the current time... */
  private deadline = 0;
  /** ...PCLK cycles since power-on, exact even in mid-block. */
  get cycles(): number {
    return this.deadline - this.mem.i32[CPU_LEFT >> 2];
  }
  /** One NTSC frame in PCLK (93.75 MHz / 60). */
  readonly cyclesPerFrame = 1562500;
  /** Next cycle at which a scheduled event fires. */
  private nextEvent = Infinity;
  /** The CPU's Count/Compare match. */
  private timerCycle = Infinity;
  onTimer: () => void = () => {};
  /** When the RSP runs its next slice, or finishes a BREAK. */
  private rspCycle = Infinity;
  /** Absolute cycle of the next VI interrupt. */
  private nextViCycle = 0;

  /** The RSP lives behind the SP registers; it executes in bounded
   *  slices from the event loop while un-halted. */
  readonly rsp: Rsp;
  /** The RDP consumes DPC command buffers and draws into RDRAM. */
  readonly rdp: Rdp;

  /** Pages of RDRAM with compiled code made from them (jit/cpu.ts). A
   *  write to one has to be reported. */
  readonly codePages = new Uint8Array(RDRAM_SIZE >>> 12);
  onCodeWrite: (addr: number, length: number) => void = () => {};

  /** RDRAM was changed by something other than a CPU store. */
  ramWritten(addr: number, length: number): void {
    const last = Math.min(addr + length, RDRAM_SIZE) - 1;
    for (let p = addr >>> 12; p <= last >>> 12; p++) {
      if (!this.codePages[p]) continue;
      this.onCodeWrite(addr, last + 1 - addr);
      return;
    }
  }

  /** The cartridge as the PI sees it: big-endian, unlike `mem`. */
  private readonly romView: DataView;

  constructor(
    readonly mem: N64Memory,
    readonly rom: Uint8Array,
  ) {
    this.rsp = new Rsp(this);
    this.rdp = new Rdp(this);
    if (simdSupported()) {
      this.rsp.jit = new RspJit(this.rsp, this.mem);
      this.rdp.jit = new RdpJit(this.mem, this.rdp.modes);
    }
    this.romView = new DataView(rom.buffer, rom.byteOffset, rom.byteLength);
    this.vi[VI_INTR] = 256; // hardware reset default
    this.vi[VI_V_SYNC] = 0x20d;
    this.rescheduleVi();
  }

  /** Instructions per RSP slice — a compromise between concurrency
   *  fidelity (CPU and RSP genuinely overlap) and speed. */
  private static readonly RSP_SLICE = 2048;

  /** SP_STATUS cleared halt: the first slice runs from the event loop,
   *  as soon as the CPU's current block ends. */
  rspWoke(): void {
    if (this.rspCycle === Infinity) this.rspCycle = this.cycles;
    this.scheduleEvents();
  }

  dpcRead(reg: number): number {
    return this.rdp.regRead(reg);
  }

  dpcWrite(reg: number, v: number): void {
    this.rdp.regWrite(reg, v);
  }

  // ---- the event loop -----------------------------------------------------------

  /** Run the CPU, and everything it shares time with, up to a cycle.
   *  Ends on a block boundary, so usually a few cycles past it. */
  runUntil(end: number, cpu: VR4300): void {
    const { i32 } = this.mem;
    const LEFT = CPU_LEFT >> 2;
    for (;;) {
      if (cpu.irqPending) cpu.takeInterrupt();
      const now = this.cycles;
      if (now >= end) return;
      if (now >= this.nextEvent) {
        this.runEvents();
        continue;
      }
      this.deadline = Math.min(this.nextEvent, end);
      i32[LEFT] = this.deadline - now;
      cpu.run();
    }
  }

  /** Let time pass without executing anything (tests). */
  tick(n: number): void {
    const target = this.cycles + n;
    this.mem.i32[CPU_LEFT >> 2] = 0;
    while (this.nextEvent <= target) {
      this.deadline = Math.max(this.nextEvent, this.deadline);
      this.runEvents();
    }
    this.deadline = target;
  }

  /** Make the CPU return to runUntil() when its current block ends. */
  stop(): void {
    this.deadline = this.cycles;
    this.mem.i32[CPU_LEFT >> 2] = 0;
  }

  setTimer(cycle: number): void {
    this.timerCycle = cycle;
    this.scheduleEvents();
  }

  /** See BusVR4300. "Infinity" means "until the next event": nothing
   *  but the event loop changes memory or raises interrupts. */
  constantUntil(paddr: number, since: number): number {
    if (paddr < 0x04002000) return Infinity; // RDRAM, SP memory
    switch (paddr) {
      case 0x04400010: { // VI_CURRENT: until the beam moves two half-lines
        const cpf = this.cyclesPerFrame;
        const line = this.halfline() & ~1;
        const frameStart = this.cycles - (this.cycles % cpf);
        // The beam may have moved between the caller's load and now.
        if (since < frameStart + Math.ceil((line * cpf) / HALFLINES)) return 0;
        return frameStart + Math.ceil(((line + 2) * cpf) / HALFLINES);
      }
      case 0x04040010: // SP_STATUS
      case 0x04040014: // SP_DMA_FULL
      case 0x04040018: // SP_DMA_BUSY
      case 0x0410000c: // DPC_STATUS
      case 0x04300008: // MI_INTR
      case 0x0450000c: // AI_STATUS
      case 0x04600010: // PI_STATUS
      case 0x04800018: // SI_STATUS
        return Infinity;
    }
    return 0; // clocks, semaphores (reading takes them), anything else
  }

  // ---- interrupts --------------------------------------------------------------

  /**
   * An RCP device wants attention. The CPU is interrupted if the game has
   * enabled that source.
   */
  raise(bit: number): void {
    this.miIntr |= bit;
    this.onIrqChange((this.miIntr & this.miMask) !== 0);
  }

  /** Acknowledged: each device has its own register for that. */
  lower(bit: number): void {
    this.miIntr &= ~bit;
    this.onIrqChange((this.miIntr & this.miMask) !== 0);
  }

  // ---- event scheduling ----------------------------------------------------------

  /**
   * Where the beam is, in half lines from the top of the frame. Nothing moves
   * it: it follows from the time.
   */
  private halfline(): number {
    const cpf = this.cyclesPerFrame;
    return Math.floor(((this.cycles % cpf) * HALFLINES) / cpf);
  }

  /** Recompute the absolute cycle of the next VI interrupt (once per
   *  frame, when the beam reaches the VI_INTR half-line). */
  private rescheduleVi(): void {
    const cpf = this.cyclesPerFrame;
    const target = Math.min(this.vi[VI_INTR] % HALFLINES, HALFLINES - 1);
    const offset = Math.ceil((target / HALFLINES) * cpf);
    const frameStart = this.cycles - (this.cycles % cpf);
    this.nextViCycle = frameStart + offset;
    while (this.nextViCycle <= this.cycles) this.nextViCycle += cpf;
    this.scheduleEvents();
  }

  /**
   * When is the next thing due? Rather than asking every device after every
   * instruction, the CPU runs freely until the earliest event. Whatever
   * changes a device's schedule calls this.
   */
  private scheduleEvents(): void {
    this.nextEvent = Math.min(
      this.nextViCycle,
      this.timerCycle,
      this.rspCycle,
      this.aiLens.length ? this.aiBusyUntil : Infinity,
    );
    // Registers are written mid-run, so the CPU may be headed for a
    // later deadline than this: pull it in.
    if (this.nextEvent < this.deadline) {
      const now = this.cycles;
      this.deadline = Math.max(this.nextEvent, now);
      this.mem.i32[CPU_LEFT >> 2] = this.deadline - now;
    }
  }

  /** Handle everything that has come due. */
  private runEvents(): void {
    const now = this.cycles;
    if (now >= this.timerCycle) this.onTimer();
    // AI buffer completion. The next buffer starts where this one ended,
    // not where we noticed, or the sample rate would drift.
    if (this.aiLens.length && now >= this.aiBusyUntil) {
      this.aiLens.shift();
      this.raise(MI_AI);
      if (this.aiLens.length) this.aiBusyUntil += this.aiBufCycles(this.aiLens[0]);
    }
    // VI interrupt: once per frame at the armed half-line.
    if (now >= this.nextViCycle) {
      this.raise(MI_VI);
      this.nextViCycle += this.cyclesPerFrame;
    }
    if (now >= this.rspCycle) this.runRsp();
    this.scheduleEvents();
  }

  /**
   * The RSP's turn. It runs ahead by one slice, then waits until the CPU has
   * caught up with the time that took.
   */
  private runRsp(): void {
    const { rsp } = this;
    if (rsp.breakPending) rsp.finishBreak();
    if (rsp.halted) {
      this.rspCycle = Infinity;
      return;
    }
    const n = rsp.run(N64Bus.RSP_SLICE);
    // One instruction per 62.5 MHz RCP clock = 1.5 PCLK. A BREAK in this
    // slice takes effect when that time has passed.
    this.rspCycle += Math.ceil(n * 1.5);
  }

  /**
   * The sample rate the game has chosen. It can't be exact, as it is a
   * whole-number division of the video clock.
   */
  private aiFreq(): number {
    // DAC rate divides the 48.681812 MHz video clock.
    return 48681812 / ((this.aiDacRate & 0x3fff) + 1);
  }

  /** Sample rate of the aiOut ring, for the host resampler. */
  aiOutHz(): number {
    return this.aiFreq();
  }

  /** How long a buffer plays, in CPU cycles. */
  private aiBufCycles(lenBytes: number): number {
    const samples = lenBytes >>> 2; // 16-bit stereo frames
    return Math.max(1, Math.round((samples * 93750000) / this.aiFreq()));
  }

  /** Convert a DMA'd stereo buffer to mono floats for the host ring. */
  private aiPush(dram: number, len: number): void {
    const { i32 } = this.mem;
    for (let o = dram & ~7; o + 3 < (dram & ~7) + len; o += 4) {
      const pair = i32[(o & RDRAM_MASK) >> 2]; // left in the high half
      const l = pair >> 16;
      const r = (pair << 16) >> 16;
      if (this.aiOutWrite < this.aiOut.length) {
        this.aiOut[this.aiOutWrite++] = (l + r) / 65536;
      }
    }
  }

  /** PI DMA, cartridge → RDRAM. Past the end of the ROM reads 0. */
  private piCartToRdram(len: number): void {
    const cart = this.piCartAddr - 0x10000000;
    const dram = this.piDramAddr & RDRAM_MASK;
    if (cart >= 0 && cart + len <= this.rom.length && dram + len <= RDRAM_SIZE) {
      this.mem.copyIn(dram, this.romView, cart, len);
      this.ramWritten(dram, len);
      return;
    }
    for (let b = 0; b < len; b++) {
      const src = cart + b;
      this.mem.u8[((dram + b) & RDRAM_MASK) ^ 3] =
        src >= 0 && src < this.rom.length ? this.rom[src] : 0;
    }
    if (dram + len <= RDRAM_SIZE) this.ramWritten(dram, len);
    else this.ramWritten(0, RDRAM_SIZE); // it wrapped around
  }

  // ---- PIF joybus ---------------------------------------------------------------

  /**
   * Execute the command block in PIF RAM. Channels 0-3 are controller
   * ports (0/1 report a pad with no pak, 2/3 report empty), channel 4
   * is the cart EEPROM. Response-byte layout per joybus spec: each
   * transaction is [tx][rx][tx bytes...][rx bytes...]; 0x00 skips a
   * channel, 0xfe ends the block, 0xff pads. Error flags live in the
   * top bits of the rx-count byte (0x80 = device absent).
   */
  private joybus(): void {
    const p = this.pifRam;
    let ch = 0;
    let i = 0;
    while (i < 63 && ch < 5) {
      const t = p[i];
      if (t === 0xfe) break;
      if (t === 0xff) {
        i++;
        continue;
      }
      if (t === 0) {
        ch++;
        i++;
        continue;
      }
      const tx = t & 0x3f;
      const rx = p[i + 1] & 0x3f;
      const txStart = i + 2;
      const rxStart = txStart + tx;
      if (rxStart + rx > 64) break; // malformed block
      const cmd = p[txStart];
      if (ch < 4) {
        const present = ch < 2;
        if (!present) {
          p[i + 1] |= 0x80; // device not present
        } else if (cmd === 0x00 || cmd === 0xff) {
          p[rxStart] = 0x05; // standard controller ID
          p[rxStart + 1] = 0x00;
          p[rxStart + 2] = 0x02; // no controller pak
        } else if (cmd === 0x01) {
          const word = this.readPad(ch);
          p[rxStart] = (word >>> 8) & 0xff; // buttons, joybus byte 0
          p[rxStart + 1] = word & 0xff; //     buttons, joybus byte 1
          p[rxStart + 2] = (word >>> 16) & 0xff; // stick X
          p[rxStart + 3] = (word >>> 24) & 0xff; // stick Y
        } else if (cmd === 0x02 || cmd === 0x03) {
          p[i + 1] |= 0x80; // pak read/write with no pak inserted
        }
      } else {
        // Channel 4: EEPROM (4Kbit id 0x0080).
        if (cmd === 0x00 || cmd === 0xff) {
          p[rxStart] = 0x00;
          p[rxStart + 1] = 0x80;
          p[rxStart + 2] = 0x00;
        } else if (cmd === 0x04) {
          const block = p[txStart + 1] & 0x3f;
          for (let b = 0; b < 8 && b < rx; b++) p[rxStart + b] = this.eeprom[block * 8 + b];
        } else if (cmd === 0x05) {
          const block = p[txStart + 1] & 0x3f;
          for (let b = 0; b < 8 && 2 + b < tx; b++) this.eeprom[block * 8 + b] = p[txStart + 2 + b];
          this.eepromDirty = true;
          p[rxStart] = 0;
        }
      }
      i = rxStart + rx;
      ch++;
    }
  }

  // ---- 32-bit access (the CPU's native width) --------------------------------

  /**
   * Where an address leads. RDRAM comes first because it is what nearly
   * everything asks for. Registers are decoded by their top bits, as the chip
   * does; unmapped addresses read 0 here.
   */
  read32(paddr: number): number {
    const a = paddr >>> 0;
    if (a < RDRAM_SIZE) return this.mem.u32[a >> 2];
    if (a >= 0x10000000 && a + 3 < 0x10000000 + this.rom.length) {
      return this.romView.getUint32(a - 0x10000000);
    }
    if (a >= 0x04000000 && a < 0x04002000) {
      return this.mem.u32[(SPMEM_BASE + (a & 0x1fff)) >> 2];
    }
    switch (a & 0xfff00000) {
      case 0x04300000: // MI
        switch (a & 0xf) {
          case 0x0: return this.miMode >>> 0;
          case 0x4: return 0x02020102; // MI_VERSION
          case 0x8: return this.miIntr >>> 0;
          case 0xc: return this.miMask >>> 0;
        }
        return 0;
      case 0x04400000: { // VI
        const idx = (a >>> 2) & 15;
        if (idx === VI_CURRENT) {
          // While interlacing, bit 0 tells the two fields apart.
          const field = this.vi[VI_STATUS] & 0x40 ? Math.floor(this.cycles / this.cyclesPerFrame) & 1 : 0;
          return ((this.halfline() & ~1) | field) >>> 0;
        }
        return this.vi[idx] >>> 0;
      }
      case 0x04500000: // AI
        switch (a & 0x1f) {
          case 0x04: return this.aiLens.length ? 1 : 0; // remaining length (approx)
          case 0x0c: {
            // AI_STATUS: bit30 busy (dma running), bit31 full (2 queued).
            let s = 0;
            if (this.aiLens.length >= 1) s |= 0x40000000;
            if (this.aiLens.length >= 2) s |= 0x80000000;
            return s >>> 0;
          }
        }
        return 0;
      case 0x04600000: // PI
        switch (a & 0x3f) {
          case 0x00: return this.piDramAddr >>> 0;
          case 0x04: return this.piCartAddr >>> 0;
          case 0x10: return 0; // PI_STATUS: DMA completes instantly
        }
        return 0;
      case 0x04700000: // RI — nonzero RI_SELECT means RDRAM is initialized
        if ((a & 0x1f) === 0x0c) return 0x14;
        return 0;
      case 0x04800000: // SI
        if ((a & 0x1f) === 0x18) return (this.miIntr & MI_SI) ? 0x1000 : 0; // SI_STATUS.intr
        return 0;
      case 0x04000000: // SP registers → the RSP
        return this.rsp.cpuRead(a);
      case 0x04100000: // DPC registers
        return this.dpcRead((a >>> 2) & 7);
    }
    if (a >= 0x1fc007c0 && a < 0x1fc00800) {
      const m = this.pifRam;
      const o = a - 0x1fc007c0;
      return ((m[o] << 24) | (m[o + 1] << 16) | (m[o + 2] << 8) | m[o + 3]) >>> 0;
    }
    return 0;
  }

  /**
   * The same for stores. Many registers do something when written rather than
   * keep the value: start a DMA, acknowledge an interrupt.
   */
  write32(paddr: number, value: number): void {
    const a = paddr >>> 0;
    const v = value >>> 0;
    if (a < RDRAM_SIZE) {
      this.mem.u32[a >> 2] = v;
      if (this.codePages[a >>> 12]) this.onCodeWrite(a, 4);
      return;
    }
    if (a >= 0x04000000 && a < 0x04002000) {
      this.mem.u32[(SPMEM_BASE + (a & 0x1fff)) >> 2] = v;
      if (a & 0x1000) this.rsp.imemDirty = true;
      return;
    }
    switch (a & 0xfff00000) {
      case 0x04000000: // SP registers → the RSP
        this.rsp.cpuWrite(a, v);
        return;
      case 0x04100000: // DPC registers
        this.dpcWrite((a >>> 2) & 7, v);
        return;
      case 0x04300000: // MI
        switch (a & 0xf) {
          case 0x0:
            this.miMode = v;
            if (v & 0x800) this.lower(MI_DP); // clear DP interrupt
            return;
          case 0xc: {
            // MI_MASK write: bit pairs (clear, set) per source.
            for (let b = 0; b < 6; b++) {
              if (v & (1 << (b * 2))) this.miMask &= ~(1 << b);
              if (v & (2 << (b * 2))) this.miMask |= 1 << b;
            }
            this.onIrqChange((this.miIntr & this.miMask) !== 0);
            return;
          }
        }
        return;
      case 0x04400000: { // VI
        const idx = (a >>> 2) & 15;
        if (idx === VI_CURRENT) {
          this.lower(MI_VI); // writing VI_CURRENT acks the interrupt
          return;
        }
        this.vi[idx] = v;
        if (idx === VI_INTR) this.rescheduleVi();
        return;
      }
      case 0x04500000: // AI
        switch (a & 0x1f) {
          case 0x00: this.aiDramAddr = v & 0xfffff8; return;
          // The AI plays one buffer while the next one waits, so that there
          // is no gap if the game is prompt. It gets an interrupt when one
          // ends and has until the end of the other to supply more.
          case 0x04: { // AI_LEN: queue a DMA buffer
            const len = v & 0x3fff8;
            if (len === 0) return;
            this.aiPush(this.aiDramAddr, len);
            if (this.aiLens.length === 0) this.aiBusyUntil = this.cycles + this.aiBufCycles(len);
            if (this.aiLens.length < 2) this.aiLens.push(len);
            this.scheduleEvents();
            return;
          }
          case 0x08: this.aiControl = v & 1; return;
          case 0x0c: this.lower(MI_AI); return; // AI_STATUS write = ack
          case 0x10: this.aiDacRate = v & 0x3fff; return;
          case 0x14: return; // AI_BITRATE
        }
        return;
      case 0x04600000: // PI
        switch (a & 0x3f) {
          case 0x00: this.piDramAddr = v & 0xfffffe; return;
          case 0x04: this.piCartAddr = v >>> 0; return;
          case 0x08: { // PI_RD_LEN: RDRAM → cart (saves; dom2 lands in N5)
            this.raise(MI_PI);
            return;
          }
          // "Write" as the RDRAM sees it. The length register starts the
          // transfer.
          case 0x0c: { // PI_WR_LEN: cart → RDRAM
            this.piCartToRdram((v & 0xffffff) + 1);
            this.raise(MI_PI);
            return;
          }
          case 0x10: // PI_STATUS write: bit0 reset, bit1 clear interrupt
            if (v & 2) this.lower(MI_PI);
            return;
        }
        return;
      case 0x04800000: // SI
        switch (a & 0x1f) {
          case 0x00: this.siDramAddr = v & 0xfffff8; return;
          case 0x04: { // SI_PIF_ADDR_RD64B: PIF → RDRAM (runs joybus first)
            this.joybus();
            for (let b = 0; b < 64; b++) {
              this.mem.u8[((this.siDramAddr + b) & RDRAM_MASK) ^ 3] = this.pifRam[b];
            }
            this.ramWritten(this.siDramAddr & RDRAM_MASK, 64);
            this.raise(MI_SI);
            return;
          }
          case 0x10: { // SI_PIF_ADDR_WR64B: RDRAM → PIF
            for (let b = 0; b < 64; b++) {
              this.pifRam[b] = this.mem.u8[((this.siDramAddr + b) & RDRAM_MASK) ^ 3];
            }
            this.raise(MI_SI);
            return;
          }
          case 0x18: this.lower(MI_SI); return; // SI_STATUS write = ack
        }
        return;
      case 0x13f00000: // ISViewer
        if (a === 0x13ff0014) {
          const n = Math.min(v, this.isviewerBuf.length);
          let s = "";
          for (let b = 0; b < n; b++) s += String.fromCharCode(this.isviewerBuf[b]);
          this.isviewerText += s;
          if (this.isviewerText.length > 65536) this.isviewerText = this.isviewerText.slice(-65536);
          return;
        }
        if (a >= 0x13ff0020 && a < 0x13ff0020 + this.isviewerBuf.length) {
          const o = a - 0x13ff0020;
          this.isviewerBuf[o] = v >>> 24;
          this.isviewerBuf[o + 1] = (v >>> 16) & 0xff;
          this.isviewerBuf[o + 2] = (v >>> 8) & 0xff;
          this.isviewerBuf[o + 3] = v & 0xff;
          return;
        }
        return;
    }
    if (a >= 0x1fc007c0 && a < 0x1fc00800) {
      const m = this.pifRam;
      const o = a - 0x1fc007c0;
      m[o] = v >>> 24;
      m[o + 1] = (v >>> 16) & 0xff;
      m[o + 2] = (v >>> 8) & 0xff;
      m[o + 3] = v & 0xff;
      // Direct PIF access: setting the run bit in the control byte
      // (last byte) executes the command block without SI DMA.
      if (o === 60 && (v & 1)) {
        this.joybus();
        this.pifRam[63] &= ~1;
      }
      return;
    }
    // Other MMIO writes: accepted and dropped (SP/DPC arrive in N3/N4).
  }

  // ---- savestates -----------------------------------------------------------

  saveState(w: import("../shared/serialize").StateWriter): void {
    w.bytes(this.mem.u8.subarray(SPMEM_BASE, SPMEM_BASE + 0x2000));
    w.bytes(this.pifRam);
    w.bytes(this.eeprom);
    for (let i = 0; i < 16; i++) w.u32(this.vi[i]);
    w.u32(this.miMode);
    w.u32(this.miIntr);
    w.u32(this.miMask);
    w.u32(this.piDramAddr);
    w.u32(this.piCartAddr >>> 0);
    w.u32(this.siDramAddr);
    w.u32(this.aiDramAddr);
    w.u32(this.aiDacRate);
    w.u32(this.aiControl);
    w.u8(this.aiLens.length);
    for (const l of this.aiLens) w.u32(l);
    w.f64(this.aiBusyUntil);
    w.f64(this.cycles);
    w.f64(this.nextViCycle);
    w.f64(this.rspCycle);
    w.f64(this.timerCycle);
    this.rsp.saveState(w);
    this.rdp.saveState(w);
  }

  loadState(r: import("../shared/serialize").StateReader): void {
    r.bytes(this.mem.u8.subarray(SPMEM_BASE, SPMEM_BASE + 0x2000));
    r.bytes(this.pifRam);
    r.bytes(this.eeprom);
    for (let i = 0; i < 16; i++) this.vi[i] = r.u32();
    this.miMode = r.u32();
    this.miIntr = r.u32();
    this.miMask = r.u32();
    this.piDramAddr = r.u32();
    this.piCartAddr = r.u32();
    this.siDramAddr = r.u32();
    this.aiDramAddr = r.u32();
    this.aiDacRate = r.u32();
    this.aiControl = r.u32();
    const n = r.u8();
    this.aiLens = [];
    for (let i = 0; i < n; i++) this.aiLens.push(r.u32());
    this.aiBusyUntil = r.f64();
    this.deadline = r.f64();
    this.mem.i32[CPU_LEFT >> 2] = 0;
    this.nextViCycle = r.f64();
    this.rspCycle = r.f64();
    this.timerCycle = r.f64();
    this.rsp.loadState(r);
    this.rdp.loadState(r);
    this.scheduleEvents();
    this.onIrqChange((this.miIntr & this.miMask) !== 0);
    // Host-facing sample ring intentionally resets (like SNES DSP out).
    this.aiOutWrite = 0;
  }

  // ---- narrow access ----------------------------------------------------------
  // Bytes and halfwords. Registers only know whole words, so parts are cut
  // out of a word, or put into one that is read first.

  read8(paddr: number): number {
    const a = paddr >>> 0;
    if (a < RDRAM_SIZE) return this.mem.u8[a ^ 3];
    if (a >= 0x10000000 && a < 0x10000000 + this.rom.length) return this.rom[a - 0x10000000];
    if (a >= 0x04000000 && a < 0x04002000) return this.mem.u8[(SPMEM_BASE + (a & 0x1fff)) ^ 3];
    // MMIO is word-oriented; extract the byte lane.
    const w = this.read32((a & ~3) >>> 0);
    return (w >>> ((3 - (a & 3)) << 3)) & 0xff;
  }

  write8(paddr: number, value: number): void {
    const a = paddr >>> 0;
    if (a < RDRAM_SIZE) {
      this.mem.u8[a ^ 3] = value;
      if (this.codePages[a >>> 12]) this.onCodeWrite(a, 1);
      return;
    }
    if (a >= 0x04000000 && a < 0x04002000) {
      this.mem.u8[(SPMEM_BASE + (a & 0x1fff)) ^ 3] = value;
      if (a & 0x1000) this.rsp.imemDirty = true;
      return;
    }
    const shift = (3 - (a & 3)) << 3;
    const w = this.read32((a & ~3) >>> 0);
    this.write32((a & ~3) >>> 0, (w & ~(0xff << shift)) | ((value & 0xff) << shift));
  }

  read16(paddr: number): number {
    const a = paddr >>> 0;
    if (a < RDRAM_SIZE) return this.mem.u16[(a ^ 2) >> 1];
    if (a >= 0x10000000 && a < 0x10000000 + this.rom.length) {
      const o = a - 0x10000000;
      return (this.rom[o] << 8) | this.rom[o + 1];
    }
    if (a >= 0x04000000 && a < 0x04002000) {
      return this.mem.u16[((SPMEM_BASE + (a & 0x1fff)) ^ 2) >> 1];
    }
    const w = this.read32((a & ~3) >>> 0);
    return (w >>> ((2 - (a & 2)) << 3)) & 0xffff;
  }

  write16(paddr: number, value: number): void {
    const a = paddr >>> 0;
    if (a < RDRAM_SIZE) {
      this.mem.u16[(a ^ 2) >> 1] = value;
      if (this.codePages[a >>> 12]) this.onCodeWrite(a, 2);
      return;
    }
    if (a >= 0x04000000 && a < 0x04002000) {
      this.mem.u16[((SPMEM_BASE + (a & 0x1fff)) ^ 2) >> 1] = value;
      if (a & 0x1000) this.rsp.imemDirty = true;
      return;
    }
    const shift = (2 - (a & 2)) << 3;
    const w = this.read32((a & ~3) >>> 0);
    this.write32((a & ~3) >>> 0, (w & ~(0xffff << shift)) | ((value & 0xffff) << shift));
  }
}
