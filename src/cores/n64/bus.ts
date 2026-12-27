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
 * the VI beam (VI_CURRENT + the VI interrupt line) and AI buffer
 * consumption, both derived from the PCLK cycle counter the CPU
 * advances via tick().
 */

import { Rdp } from "./rdp";
import { Rsp } from "./rsp";

// VI register word-indices (offsets from 0x04400000).
export const VI_STATUS = 0; // aka VI_CONTROL: bits 0-1 = pixel format
export const VI_ORIGIN = 1;
export const VI_WIDTH = 2;
export const VI_INTR = 3; //   half-line that fires the VI interrupt
export const VI_CURRENT = 4; // current half-line; writing clears the IRQ
export const VI_V_SYNC = 6;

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
  readonly spMem = new Uint8Array(0x2000); // DMEM + IMEM, contiguous
  readonly pifRam = new Uint8Array(64);
  readonly vi = new Uint32Array(16);
  /** 4Kbit EEPROM behind the PIF (save-type detection lands in N5;
   *  the joybus protocol is implemented here). */
  readonly eeprom = new Uint8Array(512);
  eepromDirty = false;

  // MI (MIPS interface — the interrupt concentrator).
  miMode = 0;
  miIntr = 0;
  miMask = 0;
  /** Wired to the CPU's IP2 line by the machine. */
  onIrqChange: (pending: boolean) => void = () => {};
  /** Packed controller word per channel (see packPad in n64.ts). */
  readPad: (ch: number) => number = () => 0;

  // PI (cart DMA).
  piDramAddr = 0;
  piCartAddr = 0;

  // SI (PIF DMA).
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

  /** PCLK cycles, advanced by the CPU via tick(). */
  cycles = 0;
  /** One NTSC frame in PCLK (93.75 MHz / 60). */
  readonly cyclesPerFrame = 1562500;
  /** Next cycle at which a scheduled event (VI beam, AI buffer) fires. */
  private nextEvent = Infinity;
  /** Absolute cycle of the next VI interrupt. */
  private nextViCycle = 0;

  /** The RSP lives behind the SP registers; it executes in bounded
   *  slices from the event loop while un-halted. */
  readonly rsp: Rsp = new Rsp(this);
  /** The RDP consumes DPC command buffers and draws into RDRAM. */
  readonly rdp: Rdp = new Rdp(this);

  /** Big-endian word view over RDRAM — DataView reads BE natively,
   *  which makes the hottest path (instruction fetch) one call. */
  private readonly rdramView: DataView;

  constructor(
    readonly rdram: Uint8Array,
    readonly rom: Uint8Array,
  ) {
    this.rdramView = new DataView(rdram.buffer, rdram.byteOffset, rdram.byteLength);
    this.vi[VI_INTR] = 256; // hardware reset default
    this.vi[VI_V_SYNC] = 0x20d;
    this.rescheduleVi();
  }

  /** Instructions per RSP slice — a compromise between concurrency
   *  fidelity (CPU and RSP genuinely overlap) and interpreter speed. */
  private static readonly RSP_SLICE = 2048;

  rspWoke(): void {
    // Run a first slice immediately (most tasks finish in one), then
    // keep slices scheduled while the RSP stays busy.
    this.rsp.run(N64Bus.RSP_SLICE);
    this.scheduleEvents();
  }

  dpcRead(reg: number): number {
    return this.rdp.regRead(reg);
  }

  dpcWrite(reg: number, v: number): void {
    this.rdp.regWrite(reg, v);
  }

  tick(n: number): void {
    this.cycles += n;
    if (this.cycles >= this.nextEvent) this.runEvents();
  }

  // ---- interrupts --------------------------------------------------------------

  raise(bit: number): void {
    this.miIntr |= bit;
    this.onIrqChange((this.miIntr & this.miMask) !== 0);
  }

  lower(bit: number): void {
    this.miIntr &= ~bit;
    this.onIrqChange((this.miIntr & this.miMask) !== 0);
  }

  // ---- event scheduling ----------------------------------------------------------

  private halfline(): number {
    const frac = (this.cycles % this.cyclesPerFrame) / this.cyclesPerFrame;
    return Math.floor(frac * HALFLINES);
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

  private scheduleEvents(): void {
    this.nextEvent = Math.min(
      this.nextViCycle,
      this.aiLens.length ? this.aiBusyUntil : Infinity,
      // While the RSP runs, take an event every ~slice worth of PCLK
      // so CPU and RSP interleave.
      this.rsp.halted ? Infinity : this.cycles + 1024,
    );
  }

  private runEvents(): void {
    // AI buffer completion.
    if (this.aiLens.length && this.cycles >= this.aiBusyUntil) {
      this.aiLens.shift();
      this.raise(MI_AI);
      if (this.aiLens.length) {
        this.aiBusyUntil = this.cycles + this.aiBufCycles(this.aiLens[0]);
      }
    }
    // VI interrupt: once per frame at the armed half-line.
    if (this.cycles >= this.nextViCycle) {
      this.raise(MI_VI);
      this.nextViCycle += this.cyclesPerFrame;
    }
    // RSP: keep executing slices while un-halted.
    if (!this.rsp.halted) this.rsp.run(N64Bus.RSP_SLICE);
    this.scheduleEvents();
  }

  private aiFreq(): number {
    // DAC rate divides the 48.681812 MHz video clock.
    return 48681812 / ((this.aiDacRate & 0x3fff) + 1);
  }

  /** Sample rate of the aiOut ring, for the host resampler. */
  aiOutHz(): number {
    return this.aiFreq();
  }

  private aiBufCycles(lenBytes: number): number {
    const samples = lenBytes >>> 2; // 16-bit stereo frames
    return Math.max(1, Math.round((samples * 93750000) / this.aiFreq()));
  }

  /** Convert a DMA'd stereo buffer to mono floats for the host ring. */
  private aiPush(dram: number, len: number): void {
    const m = this.rdram;
    for (let o = dram & ~7; o + 3 < (dram & ~7) + len; o += 4) {
      const l = ((m[o] << 8) | m[o + 1]) << 16 >> 16;
      const r = ((m[o + 2] << 8) | m[o + 3]) << 16 >> 16;
      if (this.aiOutWrite < this.aiOut.length) {
        this.aiOut[this.aiOutWrite++] = (l + r) / 65536;
      }
    }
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

  read32(paddr: number): number {
    const a = paddr >>> 0;
    if (a < this.rdram.length - 3) {
      return this.rdramView.getUint32(a);
    }
    if (a >= 0x10000000 && a < 0x10000000 + this.rom.length) {
      const m = this.rom;
      const o = a - 0x10000000;
      return ((m[o] << 24) | (m[o + 1] << 16) | (m[o + 2] << 8) | m[o + 3]) >>> 0;
    }
    if (a >= 0x04000000 && a < 0x04002000) {
      const m = this.spMem;
      const o = a & 0x1fff;
      return ((m[o] << 24) | (m[o + 1] << 16) | (m[o + 2] << 8) | m[o + 3]) >>> 0;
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
        if (idx === VI_CURRENT) return (this.halfline() & ~1) >>> 0;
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

  write32(paddr: number, value: number): void {
    const a = paddr >>> 0;
    const v = value >>> 0;
    if (a < this.rdram.length - 3) {
      this.rdramView.setUint32(a, v);
      return;
    }
    if (a >= 0x04000000 && a < 0x04002000) {
      const m = this.spMem;
      const o = a & 0x1fff;
      m[o] = v >>> 24;
      m[o + 1] = (v >>> 16) & 0xff;
      m[o + 2] = (v >>> 8) & 0xff;
      m[o + 3] = v & 0xff;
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
          case 0x0c: { // PI_WR_LEN: cart → RDRAM
            const len = (v & 0xffffff) + 1;
            const cart = this.piCartAddr - 0x10000000;
            for (let b = 0; b < len; b++) {
              const src = cart + b;
              this.rdram[(this.piDramAddr + b) & (this.rdram.length - 1)] =
                src >= 0 && src < this.rom.length ? this.rom[src] : 0;
            }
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
              this.rdram[(this.siDramAddr + b) & (this.rdram.length - 1)] = this.pifRam[b];
            }
            this.raise(MI_SI);
            return;
          }
          case 0x10: { // SI_PIF_ADDR_WR64B: RDRAM → PIF
            for (let b = 0; b < 64; b++) {
              this.pifRam[b] = this.rdram[(this.siDramAddr + b) & (this.rdram.length - 1)];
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
    w.bytes(this.spMem);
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
    this.rsp.saveState(w);
    this.rdp.saveState(w);
  }

  loadState(r: import("../shared/serialize").StateReader): void {
    r.bytes(this.spMem);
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
    this.cycles = r.f64();
    this.nextViCycle = r.f64();
    this.rsp.loadState(r);
    this.rdp.loadState(r);
    this.scheduleEvents();
    this.onIrqChange((this.miIntr & this.miMask) !== 0);
    // Host-facing sample ring intentionally resets (like SNES DSP out).
    this.aiOutWrite = 0;
  }

  // ---- narrow access ----------------------------------------------------------

  read8(paddr: number): number {
    const a = paddr >>> 0;
    if (a < this.rdram.length) return this.rdram[a];
    if (a >= 0x10000000 && a < 0x10000000 + this.rom.length) return this.rom[a - 0x10000000];
    if (a >= 0x04000000 && a < 0x04002000) return this.spMem[a & 0x1fff];
    // MMIO is word-oriented; extract the byte lane.
    const w = this.read32((a & ~3) >>> 0);
    return (w >>> ((3 - (a & 3)) << 3)) & 0xff;
  }

  write8(paddr: number, value: number): void {
    const a = paddr >>> 0;
    if (a < this.rdram.length) {
      this.rdram[a] = value & 0xff;
      return;
    }
    if (a >= 0x04000000 && a < 0x04002000) {
      this.spMem[a & 0x1fff] = value & 0xff;
      return;
    }
    const shift = (3 - (a & 3)) << 3;
    const w = this.read32((a & ~3) >>> 0);
    this.write32((a & ~3) >>> 0, (w & ~(0xff << shift)) | ((value & 0xff) << shift));
  }

  read16(paddr: number): number {
    const a = paddr >>> 0;
    if (a < this.rdram.length) return (this.rdram[a] << 8) | this.rdram[a + 1];
    if (a >= 0x10000000 && a < 0x10000000 + this.rom.length) {
      const o = a - 0x10000000;
      return (this.rom[o] << 8) | this.rom[o + 1];
    }
    if (a >= 0x04000000 && a < 0x04002000) {
      const o = a & 0x1fff;
      return (this.spMem[o] << 8) | this.spMem[o + 1];
    }
    const w = this.read32((a & ~3) >>> 0);
    return (w >>> ((2 - (a & 2)) << 3)) & 0xffff;
  }

  write16(paddr: number, value: number): void {
    const a = paddr >>> 0;
    if (a < this.rdram.length) {
      this.rdram[a] = (value >>> 8) & 0xff;
      this.rdram[a + 1] = value & 0xff;
      return;
    }
    if (a >= 0x04000000 && a < 0x04002000) {
      const o = a & 0x1fff;
      this.spMem[o] = (value >>> 8) & 0xff;
      this.spMem[o + 1] = value & 0xff;
      return;
    }
    const shift = (2 - (a & 2)) << 3;
    const w = this.read32((a & ~3) >>> 0);
    this.write32((a & ~3) >>> 0, (w & ~(0xffff << shift)) | ((value & 0xffff) << shift));
  }
}
