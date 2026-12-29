/**
 * The N64 console. Two chips do nearly everything:
 *
 *   VR4300   the CPU, a 64-bit MIPS at 93.75 MHz (cpu/, jit/cpu.ts). Runs
 *            the game's logic.
 *   RCP      everything else, at 62.5 MHz. In it are the RSP, a vector
 *            processor that turns 3D models into triangles and mixes sound
 *            (rsp.ts), the RDP, which draws the triangles (rdp/), and the
 *            interfaces to the outside: VI for the screen, AI for sound, PI
 *            for the cartridge, SI for the controllers (bus.ts, vi.ts).
 *
 * All of them share one RDRAM: a frame is the CPU writing a list of things to
 * draw, the RSP turning it into RDP commands, the RDP filling in pixels, and
 * the VI showing them, each reading what the one before left in memory.
 *
 * This file puts them together, does what the boot code would (hleBoot), and
 * runs them frame by frame.
 *
 * Same contracts as the other cores: deterministic, fully serializable,
 * peek never perturbs. The frame atom is one VI frame (fixed PCLK
 * count — the documented timing approximation).
 */

import { CheatEngine, type Cheat } from "../shared/cheats";
import type { Machine } from "../machine";
import {
  readEnvelope,
  StateReader,
  StateWriter,
  writeEnvelope,
} from "../shared/serialize";
import { N64Bus } from "./bus";
import { cheatWidth, parseN64Cheat } from "./cheats";
import { VR4300 } from "./cpu/cpu";
import { CpuJit } from "./jit/cpu";
import { simdSupported } from "./jit/rsp";
import { ViJit } from "./jit/vi";
import { N64Memory, RDRAM_SIZE, SPMEM_BASE } from "./memory";
import { parseN64Rom, type N64Rom } from "./rom";
import { VideoOutput } from "./vi";

/**
 * N64 pad bit layout — the high 16 bits of the joybus controller-state
 * response, exactly as the PIF reports them (byte 0 in bits 15-8,
 * byte 1 in bits 7-0). Keeping the wire format means the SI module can
 * hand the word straight to a polling game.
 */
export const N64Button = {
  A: 0x8000,
  B: 0x4000,
  Z: 0x2000,
  Start: 0x1000,
  Up: 0x0800,
  Down: 0x0400,
  Left: 0x0200,
  Right: 0x0100,
  L: 0x0020,
  R: 0x0010,
  CUp: 0x0008,
  CDown: 0x0004,
  CLeft: 0x0002,
  CRight: 0x0001,
} as const;

/**
 * Controller words pack the analog stick alongside the buttons so the
 * shared input/movie plumbing (which stores one number per pad per
 * frame) carries it untouched:
 *
 *   bits  0-15  buttons (N64Button, joybus order)
 *   bits 16-23  stick X, signed byte (right positive, ±~84 usable)
 *   bits 24-31  stick Y, signed byte (up positive)
 *
 * Words are kept unsigned (>>> 0) — bit 31 is stick-Y's sign bit, and
 * a negative number would round-trip badly through text movie files.
 */
export function packPad(buttons: number, stickX: number, stickY: number): number {
  return ((buttons & 0xffff) | ((stickX & 0xff) << 16) | ((stickY & 0xff) << 24)) >>> 0;
}

export function padStickX(word: number): number {
  return ((word >>> 16) & 0xff) << 24 >> 24; // sign-extend
}

export function padStickY(word: number): number {
  return ((word >>> 24) & 0xff) << 24 >> 24;
}

/** N64-only layout version ("64" + a counter), checked on load. Separate
 *  from STATE_VERSION so that N64 changes don't invalidate NES and SNES
 *  states. Bump on ANY change to what the N64 components serialize. */
const N64_STATE_FORMAT = 0x36340004;

export class N64 implements Machine {
  readonly system = "n64" as const;
  readonly cheats = new CheatEngine();

  readonly rom: N64Rom;
  /** RDRAM and all processor state, shared with compiled code. */
  readonly mem: N64Memory;
  readonly bus: N64Bus;
  readonly cpu: VR4300;
  /** Four controller ports (the host drives 0/1 today). */
  readonly pads = new Uint32Array(4);

  private frame = 0;
  private readonly video: VideoOutput;

  private sampleRate = 48000;
  private resamplePos = 0;

  /** The last frame showed an image that fast mode hadn't drawn, so
   *  `framebuffer` still has the picture from before. */
  pictureSkipped = false;

  /** `shared`: let other threads see the memory (memory.ts). */
  constructor(romBytes: Uint8Array, shared = false) {
    this.rom = parseN64Rom(romBytes);
    this.mem = new N64Memory(shared);
    this.bus = new N64Bus(this.mem, this.rom.data);
    this.cpu = new VR4300(this.bus, this.mem);
    // RCP interrupts funnel through MI onto the CPU's IP2 line; the
    // joybus reads whatever the host latched into the pad words.
    this.bus.onIrqChange = (pending) => this.cpu.setIrq(2, pending);
    this.bus.onTimer = () => this.cpu.timerFired();
    this.bus.readPad = (ch) => this.pads[ch & 3];
    this.video = new VideoOutput(this.mem);
    if (simdSupported()) this.video.jit = new ViJit(this.mem);
    // Generated code uses SIMD only for graphics and sound, but where there
    // is no SIMD, WebAssembly is too old for the rest as well.
    if (simdSupported()) this.cpu.jit = new CpuJit(this.cpu, this.bus, this.mem);
    this.hleBoot();
  }

  // The VI decides output size at runtime; the host re-checks after
  // every presented frame (Machine contract).
  get screenWidth(): number {
    return this.video.width;
  }

  get screenHeight(): number {
    return this.video.height;
  }

  readonly displayAspect = 4 / 3;

  get framebuffer(): Uint32Array {
    return this.video.pixels;
  }

  /**
   * HLE of the PIF/IPL boot: on real hardware IPL3 (from the cart,
   * checksummed against the CIC) copies the first megabyte of game
   * code into RDRAM and jumps to the header's entry point. We do the
   * copy and synthesize the documented post-IPL3 register state
   * (n64brew "PIF-NUS" boot notes; CIC-6102 values — per-CIC seeds in
   * s6/entry displacement are a N5 refinement with CIC detection).
   */
  private hleBoot(warm = false): void {
    this.cpu.powerOn();
    // IPL3 itself runs from SP DMEM; some code peeks at it, so keep
    // the header + boot stage resident there.
    const { data } = this.rom;
    const rom = new DataView(data.buffer, data.byteOffset, data.byteLength);
    this.mem.copyIn(SPMEM_BASE, rom, 0, 0x1000);
    const entryPhys = this.rom.entryPC & 0x1fffffff;
    const n = Math.min(0x100000, this.rom.data.length - 0x1000);
    this.mem.copyIn(entryPhys, rom, 0x1000, n);
    // IPL3 leaves its findings in low RDRAM, where libultra keeps them
    // as globals. They are not optional: every osPiStartDma adds
    // osRomBase to the cart address, so a zero there makes each DMA
    // read open bus and the game jumps into zeroed memory (SM64 does).
    const global = (addr: number, v: number) => this.bus.write32(addr, v);
    global(0x300, 1); //                osTvType: 0 PAL, 1 NTSC, 2 MPAL
    global(0x304, 0); //                osRomType: 0 cart, 1 64DD
    global(0x308, 0xb0000000); //       osRomBase: PI dom1, uncached
    global(0x30c, warm ? 1 : 0); //     osResetType: 0 cold, 1 NMI
    global(0x310, 0x3f); //             osCicId (the 6102 seed)
    global(0x314, 0); //                osVersion
    global(0x318, RDRAM_SIZE); //       osMemSize
    const c = this.cpu;
    // Post-IPL3 GPRs (the ones games are known to consume):
    const set = (r: number, hi: number, lo: number) => {
      c.gpr[2 * r] = lo;
      c.gpr[2 * r + 1] = hi;
    };
    set(11, -1, 0xa4000040 | 0); // t3: where IPL3 runs from, in DMEM
    set(20, 0, 1); //               s4: TV type (1 = NTSC)
    set(21, 0, warm ? 1 : 0); //    s5: reset type
    set(22, 0, 0x3f); //            s6: CIC-6102 seed
    set(29, -1, 0xa4001ff0 | 0); // sp: boot stack in DMEM
    // Status: CU0|CU1|FR (0x34000000) — how IPL3 leaves it.
    c.cop0[12] = 0x34000000;
    // Cause.CE reads back 3 after the real boot sequence (observable
    // contract pinned by krom's COP0Cause test).
    c.cop0[13] = 0x30000000;
    c.cop1.fr = true;
    c.pc = this.rom.entryPC >>> 0;
    c.nextPc = (c.pc + 4) >>> 0;
    c.jit?.revalidate();
  }

  /**
   * Fast mode: allow leaving out up to this many pictures in a row, 0 for
   * none. The game runs at the same speed and sounds the same, but moves
   * less smoothly. Not exact, so never use it for a movie.
   */
  skipPictures(max: number): void {
    this.bus.rdp.maySkip = max;
  }

  frameCount(): number {
    return this.frame;
  }

  /** NTSC VI field rate; refined against real VI timing in N2. */
  nominalFps(): number {
    return 60;
  }

  runFrame(): void {
    this.frame++;
    this.cpu.jit?.beginFrame();
    // Absolute, not relative to where the last frame stopped: frames
    // stay in step with the VI beam however far blocks overshoot.
    this.bus.runUntil(this.frame * this.bus.cyclesPerFrame, this.cpu);
    this.scanout();
    // GameShark freezes. 16-bit codes (81/A1) write big-endian pairs;
    // the shared engine carries one value per cheat, so width is
    // re-derived from the code text (see cheats.ts) — hence iterating
    // here instead of going through applyRamFreezes' byte writer.
    for (const c of this.cheats.cheats) {
      if (!c.enabled || !c.isRamFreeze) continue;
      if (cheatWidth(c) === 2) {
        this.pokeRam(c.address, (c.value >> 8) & 0xff);
        this.pokeRam(c.address + 1, c.value & 0xff);
      } else {
        this.pokeRam(c.address, c.value & 0xff);
      }
    }
  }

  /** Present the frame that just ended. Doing it in one go ignores
   *  registers changed while the beam moves, which games rarely do. */
  private scanout(): void {
    this.pictureSkipped = this.bus.rdp.shownIsUndrawn();
    if (!this.pictureSkipped) this.video.scan(this.bus.vi, (this.frame - 1) & 1);
  }

  /** Soft reset: on hardware the NMI restarts IPL; HLE reboots. RDRAM
   *  survives (it does on the console too). */
  reset(): void {
    this.hleBoot(true);
  }

  setButtons(player: number, buttons: number): void {
    this.pads[player & 3] = buttons >>> 0;
  }

  getButtons(player: number): number {
    return this.pads[player & 3];
  }

  buttonTable(): Readonly<Record<string, number>> {
    return N64Button;
  }

  /**
   * Side-effect-free read. KSEG0/KSEG1 virtual addresses are accepted
   * and stripped (plugins type 0x8011A5D9 straight from a GameShark
   * list); anything below 0x80000000 is treated as physical. All the
   * N1-scope bus reads are pure, so routing through it is safe.
   */
  peek(addr: number): number {
    let phys = addr >>> 0;
    if (phys >= 0x80000000 && phys < 0xc0000000) phys &= 0x1fffffff;
    return this.bus.read8(phys);
  }

  /** Plugin/cheat writes land in RDRAM only. */
  pokeRam(addr: number, value: number): void {
    let phys = addr >>> 0;
    if (phys >= 0x80000000 && phys < 0xc0000000) phys &= 0x1fffffff;
    if (phys < RDRAM_SIZE) this.bus.write8(phys, value);
  }

  gfxView(): null {
    return null;
  }

  setSampleRate(hz: number): void {
    this.sampleRate = hz;
  }

  /** Drain the AI's mono stream at host rate (linear resample; the AI
   *  DAC rate is game-programmed, commonly 22-44 kHz). */
  drainSamples(out: Float32Array): number {
    const src = this.bus.aiOut;
    const frames = this.bus.aiOutWrite;
    if (frames < 2) return 0;
    const step = this.bus.aiOutHz() / this.sampleRate;
    let n = 0;
    let pos = this.resamplePos;
    while (pos < frames - 1 && n < out.length) {
      const i = Math.floor(pos);
      const f = pos - i;
      out[n++] = src[i] + (src[i + 1] - src[i]) * f;
      pos += step;
    }
    this.resamplePos = pos - (frames - 1);
    // Keep the last sample for interpolation continuity.
    src[0] = src[frames - 1];
    this.bus.aiOutWrite = 1;
    return n;
  }

  batteryRam(): Uint8Array | null {
    // 4Kbit EEPROM behind the PIF; SRAM/FlashRAM detection lands in N5.
    return this.bus.eeprom;
  }

  parseCheatInput(input: string, label?: string): Cheat {
    return parseN64Cheat(input, label);
  }

  statusText(): string {
    return `${this.rom.gameCode} v1.${this.rom.version} (${this.rom.byteOrder}) ${this.screenWidth}x${this.screenHeight}`;
  }

  saveState(): Uint8Array {
    const w = new StateWriter();
    writeEnvelope(w);
    w.u32(N64_STATE_FORMAT);
    w.u32(this.frame);
    for (let i = 0; i < 4; i++) w.u32(this.pads[i]);
    w.bytes(this.mem.u8.subarray(0, RDRAM_SIZE));
    this.cpu.saveState(w);
    this.bus.saveState(w);
    this.cheats.saveState(w);
    return w.finish();
  }

  loadState(data: Uint8Array): void {
    const r = new StateReader(data);
    readEnvelope(r);
    if (r.u32() !== N64_STATE_FORMAT) {
      throw new Error("this N64 savestate was made by a different version of the emulator");
    }
    this.frame = r.u32();
    for (let i = 0; i < 4; i++) this.pads[i] = r.u32();
    r.bytes(this.mem.u8.subarray(0, RDRAM_SIZE));
    this.cpu.loadState(r);
    this.bus.loadState(r);
    this.cheats.loadState(r);
    r.expectEnd();
    this.video.reset();
    this.scanout(); // rebuild the presented frame from the loaded VI state
  }
}
