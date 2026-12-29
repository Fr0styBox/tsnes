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
 * peek never perturbs. A frame is one field of the Video Interface, one pass
 * of the beam over the screen, whether or not the game has a new picture.
 */

import { CheatEngine, type Cheat } from "../shared/cheats";
import type { Machine } from "../machine";
import {
  readEnvelope,
  StateReader,
  StateWriter,
  writeEnvelope,
} from "../shared/serialize";
import { CPU_HZ, N64Bus } from "./bus";
import { GameShark, parseN64Cheat } from "./cheats";
import { VR4300 } from "./cpu/cpu";
import { CpuJit } from "./jit/cpu";
import { chooseHardware, describeHardware, type Hardware, hardwareFor, type N64Choice } from "./library";
import { simdSupported } from "./jit/rsp";
import { ViJit } from "./jit/vi";
import { N64Memory, RDRAM_SIZE, SPMEM_BASE } from "./memory";
import { PAK_BYTES } from "./pif";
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
  /** Not on the controller, but on the GameShark (cheats.ts). It has this
   *  otherwise unused bit so that movies contain it, too. */
  GameShark: 0x0040,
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
const N64_STATE_FORMAT = 0x36340006;

export class N64 implements Machine {
  readonly system = "n64" as const;
  readonly cheats = new CheatEngine();

  readonly rom: N64Rom;
  /** RDRAM and all processor state, shared with compiled code. */
  readonly mem: N64Memory;
  readonly bus: N64Bus;
  readonly cpu: VR4300;
  /** What is on the cartridge and in the controllers, and what library.ts
   *  has for this game. */
  readonly hardware: Hardware;
  readonly soldWith: Hardware;
  /** Four controllers, all of them plugged in. */
  readonly pads = new Uint32Array(4);

  private readonly gameShark = new GameShark(
    (address) => this.peek(address),
    (address, value) => this.pokeRam(address, value),
  );

  private frame = 0;
  private readonly video: VideoOutput;

  private sampleRate = 48000;
  private resamplePos = 0;

  /** The last frame showed an image that fast mode hadn't drawn, so
   *  `framebuffer` still has the picture from before. */
  pictureSkipped = false;

  /** `shared`: let other threads see the memory (memory.ts). `choice`: what
   *  should be different from the console the game expects. */
  constructor(romBytes: Uint8Array, shared = false, choice: N64Choice = {}) {
    this.rom = parseN64Rom(romBytes);
    this.soldWith = hardwareFor(this.rom);
    this.hardware = chooseHardware(this.soldWith, choice);
    this.mem = new N64Memory(shared);
    this.bus = new N64Bus(this.mem, this.rom, this.hardware);
    this.cpu = new VR4300(this.bus, this.mem);
    // RCP interrupts funnel through MI onto the CPU's IP2 line; the
    // joybus reads whatever the host latched into the pad words.
    this.bus.onIrqChange = (pending) => this.cpu.setIrq(2, pending);
    this.bus.onTimer = () => this.cpu.timerFired();
    this.bus.readPad = (ch) => (this.pads[ch & 3] & ~N64Button.GameShark) >>> 0;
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
   * Switching on, without the boot code (HLE, "high-level emulation": do
   * what a program does instead of running it).
   *
   * On the console it has three stages. IPL1 and 2 are inside the PIF. They
   * wake the hardware up and load IPL3, the first 4KB of the cartridge. Then
   * they compute a checksum over it, which has to be the one that the
   * cartridge's security chip, the CIC, says; that is the lock that kept
   * unlicensed games out. IPL3 sizes the memory, copies the first megabyte
   * of the game into it, and jumps there.
   *
   * There are a few kinds of CIC, each with an IPL3 of its own, and what they
   * leave behind differs a little (rom.ts). Registers after IPL3: see n64brew,
   * "PIF-NUS".
   */
  private hleBoot(warm = false): void {
    this.cpu.powerOn();
    this.bus.reset();
    const { cic, tv } = this.rom;
    // Two kinds of CIC want the header to give a wrong entry point.
    const entry = (this.rom.entryPC - cic.displacement) >>> 0;
    // IPL3 itself runs from SP DMEM; some code peeks at it, so keep
    // the header + boot stage resident there.
    const { data } = this.rom;
    const rom = new DataView(data.buffer, data.byteOffset, data.byteLength);
    this.mem.copyIn(SPMEM_BASE, rom, 0, 0x1000);
    const entryPhys = entry & 0x1fffffff;
    const n = Math.min(0x100000, this.rom.data.length - 0x1000);
    this.mem.copyIn(entryPhys, rom, 0x1000, n);
    const is6105 = cic.name === "6105";
    if (is6105) this.leftovers6105(rom);
    // IPL3 leaves its findings in low RDRAM, where libultra keeps them
    // as globals. They are not optional: every osPiStartDma adds
    // osRomBase to the cart address, so a zero there makes each DMA
    // read open bus and the game jumps into zeroed memory (SM64 does).
    const global = (addr: number, v: number) => this.bus.write32(addr, v);
    global(0x300, tv.type); //          osTvType: 0 PAL, 1 NTSC, 2 MPAL
    global(0x304, 0); //                osRomType: 0 cart, 1 64DD
    global(0x308, 0xb0000000); //       osRomBase: PI dom1, uncached
    global(0x30c, warm ? 1 : 0); //     osResetType: 0 cold, 1 NMI
    global(0x310, is6105 ? 6105 : cic.seed); // osCicId
    global(0x314, 0); //                osVersion
    global(0x318, RDRAM_SIZE); //       osMemSize
    const c = this.cpu;
    // Post-IPL3 GPRs (the ones games are known to consume):
    const set = (r: number, hi: number, lo: number) => {
      c.gpr[2 * r] = lo;
      c.gpr[2 * r + 1] = hi;
    };
    set(11, -1, 0xa4000040 | 0); // t3: where IPL3 runs from, in DMEM
    set(19, 0, 0); //               s3: osRomType
    set(20, 0, tv.type); //         s4: TV type
    set(21, 0, warm ? 1 : 0); //    s5: reset type
    set(22, 0, cic.seed); //        s6: what the CIC said
    set(23, 0, 0); //               s7: osVersion
    set(29, -1, 0xa4001ff0 | 0); // sp: boot stack in DMEM
    // Status: CU0|CU1|FR (0x34000000) — how IPL3 leaves it.
    c.cop0[12] = 0x34000000;
    // Cause.CE reads back 3 after the real boot sequence (observable
    // contract pinned by krom's COP0Cause test).
    c.cop0[13] = 0x30000000;
    c.cop1.fr = true;
    c.pc = entry;
    c.nextPc = (c.pc + 4) >>> 0;
    c.jit?.revalidate();
    this.gameShark.run(this.cheats.cheats, false, true);
  }

  /**
   * The 6105's boot code hides a second lock. Copiers got around the first by
   * putting a 6102 and its boot code on their cartridges, so some games look
   * for traces that only this boot code leaves.
   *
   * While the CPU loads the game, the RSP runs a small program, which the
   * boot code has unscrambled with what the PIF left in IMEM. When the game
   * is there, it has its DMA write 24 blocks of 8 bytes to the middle of
   * RDRAM, 0xff0 bytes apart. They are pieces of the boot code itself.
   *
   * Banjo-Tooie reads two of them, at 0x2fb1f4 and 0x2fe1c0, and doesn't
   * complain if they are wrong. It calculates with them. Their bits, mixed,
   * become some of the flags that tell the game how far the player has got:
   * wrong ones, and the camera of the title screen never starts to move. And
   * 0xe955ccdd minus the first, taken as a float, is what it multiplies the
   * analog stick with: 0.0125, that is 1/80, or else nonsense.
   *
   * (Found by running the boot code of such a cartridge in this emulator and
   * comparing memory. Everything here comes from the player's own ROM.)
   */
  private leftovers6105(rom: DataView): void {
    const { mem, bus } = this;
    // Its second half runs from RDRAM, because it wipes SP memory. The game
    // puts its exception vectors over most of that, but not all.
    mem.copyIn(0x4, rom, 0x554, 0x888 - 0x554);
    bus.write32(0x3f0, RDRAM_SIZE); // how the first half tells the second
    for (let i = 0; i < 24; i++) mem.copyIn(0x2fb1f0 + i * 0xff0, rom, 0x738 + i * 8, 8);
    // Wiped, with an address that was at hand.
    mem.u32.fill(0xa4002000, SPMEM_BASE >> 2, (SPMEM_BASE + 0x2000) >> 2);
    bus.rsp.imemDirty = true;
    // The RSP took this to know when the game was loaded, and kept it.
    bus.rsp.semaphore = 1;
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

  /** Fields per second: 60 or 50, not exactly, and up to the game. */
  nominalFps(): number {
    return CPU_HZ / this.bus.cyclesPerFrame;
  }

  runFrame(): void {
    this.frame++;
    this.cpu.jit?.beginFrame();
    this.bus.runField(this.cpu);
    this.scanout();
    const { cheats } = this.cheats;
    if (cheats.length === 0) return;
    const { pads } = this;
    const button = ((pads[0] | pads[1] | pads[2] | pads[3]) & N64Button.GameShark) !== 0;
    this.gameShark.run(cheats, button, false);
  }

  /** Present the frame that just ended. Doing it in one go ignores
   *  registers changed while the beam moves, which games rarely do. */
  private scanout(): void {
    this.pictureSkipped = this.bus.rdp.shownIsUndrawn();
    if (!this.pictureSkipped) this.video.scan(this.bus.vi, this.bus.field);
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
   * Side-effect-free read of RAM, SP memory and the ROM. KSEG0/KSEG1 virtual
   * addresses are accepted and stripped (plugins type 0x8011A5D9 straight
   * from a GameShark list); anything below 0x80000000 is treated as physical.
   * Hardware registers read as 0 here, as for some of them, reading is an
   * order: it takes the RSP's semaphore, for example.
   */
  peek(addr: number): number {
    let phys = addr >>> 0;
    if (phys >= 0x80000000 && phys < 0xc0000000) phys &= 0x1fffffff;
    if (phys < RDRAM_SIZE) return this.mem.u8[phys ^ 3];
    if (phys >= 0x04000000 && phys < 0x04002000) return this.mem.u8[(SPMEM_BASE + (phys & 0x1fff)) ^ 3];
    return phys >= 0x10000000 ? (this.rom.data[phys - 0x10000000] ?? 0) : 0;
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

  readonly stereo = true;

  /**
   * The sound since the last call, at the host's sample rate: left, right,
   * left, right. Games choose their own rate, commonly 22 to 44 kHz, so
   * samples are interpolated.
   */
  drainSamples(out: Float32Array): number {
    const { ai } = this.bus;
    ai.silence(this.bus.cycles);
    const { samples } = ai;
    const last = (ai.count >> 1) - 1;
    if (last < 1) return 0;
    const step = ai.hz / this.sampleRate;
    let n = 0;
    let pos = this.resamplePos;
    for (; pos < last && n + 1 < out.length; pos += step) {
      const i = Math.floor(pos);
      const f = pos - i;
      out[n++] = samples[2 * i] + (samples[2 * i + 2] - samples[2 * i]) * f;
      out[n++] = samples[2 * i + 1] + (samples[2 * i + 3] - samples[2 * i + 1]) * f;
    }
    this.resamplePos = Math.max(0, pos - last);
    // Keep the last pair, to interpolate from it to the next one.
    samples[0] = samples[2 * last];
    samples[1] = samples[2 * last + 1];
    ai.count = 2;
    return n;
  }

  get hardwareText(): string {
    return describeHardware(this.hardware);
  }

  /**
   * What must be kept when the console is switched off: the cartridge's save
   * memory, and once a game has used one, the four Controller Paks behind it.
   * (Not before, because most games don't, and because saves from before
   * there were paks here have to stay valid.)
   */
  batteryRam(): Uint8Array | null {
    const { saves, pif } = this.bus;
    const n = pif.paksUsed ? saves.length : saves.length - 4 * PAK_BYTES;
    return n > 0 ? saves.subarray(0, n) : null;
  }

  loadBattery(saved: Uint8Array): void {
    const { saves, pif } = this.bus;
    const paks = saved.length === saves.length;
    if (!paks && saved.length !== saves.length - 4 * PAK_BYTES) return;
    saves.set(saved);
    pif.paksUsed = paks;
  }

  /** Has the game saved since the last call? */
  hasSaved(): boolean {
    const { cart, pif } = this.bus;
    const saved = cart.dirty || pif.dirty;
    cart.dirty = pif.dirty = false;
    return saved;
  }

  /** Which controllers are shaking, a bit each. */
  get rumble(): number {
    return this.bus.pif.rumble;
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
    const hardware = new TextEncoder().encode(this.hardwareText);
    w.u32(hardware.length);
    w.bytes(hardware);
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
    // Its size depends on the save memory, and the game has already looked at
    // what there is.
    const hardware = new Uint8Array(r.u32());
    r.bytes(hardware);
    const other = new TextDecoder().decode(hardware);
    if (other !== this.hardwareText) {
      throw new Error(`this savestate is from a console with other save hardware (${other})`);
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
