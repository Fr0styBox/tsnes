/**
 * The Game Boy Advance (2001): the chips, and how they are connected.
 *
 * Nearly everything is on one piece of silicon: the ARM7TDMI, the picture chip,
 * the sound, four DMA channels and four timers. Next to it are 256 KB of memory,
 * the screen, and the cartridge.
 *
 *            +--------------------------------------------------+
 *            |  CPU ----- bus ------ DMA                        |
 *            |             |                                    |
 *            |   +------+--+---+-------+--------+--------+      |
 *            | BIOS   fast   picture  sound   timers   buttons  |
 *            |        RAM    + its                              |
 *            |               memory                             |
 *            +-------------+------------------+-----------------+
 *                          |                  |
 *                      large RAM          cartridge
 *
 * To read the code, begin with bus.ts: every cycle passes through there. Then
 * events.ts, for how the other chips keep up, and cpu/arm7tdmi.ts.
 *
 * ゲームボーイアドバンス（2001 年）。各チップと、そのつながり。
 *
 * ほぼすべてが 1 つのチップに入っている。ARM7TDMI、画面用のチップ（PPU）、
 * 音声、4 つの DMA チャンネル、4 つのタイマー。その外にあるのは、256 KB の
 * メモリ、液晶画面、カートリッジ。
 *
 *            +--------------------------------------------------+
 *            |  CPU ---- バス ------ DMA                        |
 *            |             |                                    |
 *            |   +------+--+---+-------+--------+--------+      |
 *            | BIOS   高速    PPU     音声   タイマー ボタン    |
 *            |        RAM   とその                              |
 *            |              メモリ                              |
 *            +-------------+------------------+-----------------+
 *                          |                  |
 *                    大容量の RAM       カートリッジ
 *
 * コードは bus.ts から読むとよい。すべてのサイクルがそこを通る。次に、ほかの
 * チップがどう歩調を合わせるかを events.ts で、それから cpu/arm7tdmi.ts を
 * 読む。
 */

import type { Machine, Meters } from "../machine";
import { type Cheat, CheatEngine } from "../shared/cheats";
import { StateReader, StateWriter } from "../shared/serialize";
import { Apu } from "./apu/apu";
import { runBios, start } from "./bios/bios";
import { buildBios, LAST_WORD_OF_START } from "./bios/program";
import { BIOS_SIZE, Bus } from "./bus";
import { Cart, type CartOptions, type SaveType } from "./cart/cart";
import { CheatDevice, parseGbaCheat } from "./cheats";
import { Arm7tdmi, Vector } from "./cpu/arm7tdmi";
import { Dma } from "./dma";
import { Timeline } from "./events";
import { describeGbaHardware, type GbaHardware, sumOfWords } from "./hardware";
import { Io } from "./io";
import { Interrupts } from "./irq";
import { GbaButton, Keypad } from "./keypad";
import { CYCLES_PER_FRAME, Ppu } from "./ppu/ppu";
import { SCREEN_HEIGHT, SCREEN_WIDTH } from "./ppu/registers";
import { Serial } from "./serial";
import { Timers } from "./timers";
import { WaitingLoops } from "./waiting";

/** 2^24 cycles per second. / 1 秒に 2^24 サイクル。 */
export const CLOCK = 16_777_216;

/** "GB", and the version of the layout of our savestates.
 *  「GB」と、ステートセーブの形式の番号。 */
const GBA_STATE_FORMAT = 0x47420001;

/**
 * When the CPU is about to execute a game's first instruction, the BIOS has been
 * running for a while, and the picture chip is somewhere in the middle of a
 * picture: line 126. Programs that count
 * cycles can tell, so with our own BIOS, which begins with the game, we set the
 * clock to where it would be. The picture is a little ahead of the timers'
 * divider, because it was switched on earlier.
 *
 * (Test ROMs: alyosha's ppu/start_up*, irq/IRQ_sub_2 and Interactions/Halt_IRQ
 * for the picture. For the divider, timer/timer: it can only tell where a group
 * of 64 cycles begins, not how many of them have passed.)
 *
 * CPU がゲームの最初の命令を実行しようとするとき、実機では BIOS がしばらく
 * 動いた後で、PPU は画面の途中（走査線 126）を描いている。サイクルを数える
 * プログラムには、この違いがわかる。自作の BIOS はゲームの開始と同時に
 * 始まるので、時計を実機での時刻に合わせておく。画面の方がタイマーの分周器より
 * 少し進んでいるのは、先にオンになったため。
 *
 * （テスト ROM: 画面については alyosha の ppu/start_up*、irq/IRQ_sub_2、
 * Interactions/Halt_IRQ。分周器については timer/timer。後者でわかるのは、64
 * サイクルの区切りがどこにあるかだけで、それまでに何回過ぎたかはわからない）
 */
const START_OF_GAME = 156_056;
const PICTURE_AHEAD = 17;

export interface GbaOptions extends CartOptions {
  /** Nintendo's BIOS, 16 KB. Without it, ours is used (bios/).
   *  任天堂の BIOS（16 KB）。なければ自作のものを使う（bios/）。 */
  bios?: Uint8Array;
}

/** For the status bar. / ステータスバー用。 */
const SAVE_NAMES: Readonly<Record<SaveType, string>> = {
  none: "no saves",
  sram: "SRAM",
  flash64: "flash 64 KB",
  flash128: "flash 128 KB",
  eeprom: "EEPROM",
};

/** From 1970, where computers begin to count seconds, to 2000, where this clock
 *  does.
 *  コンピューターが秒を数え始める 1970 年から、この時計が数え始める 2000 年
 *  まで。 */
const UNTIL_2000 = 946_684_800;

export class Gba implements Machine {
  readonly system = "gba";
  readonly screenWidth = SCREEN_WIDTH;
  readonly screenHeight = SCREEN_HEIGHT;

  readonly time = new Timeline();
  readonly irq = new Interrupts(this.time);
  readonly dma = new Dma(this.time, this.irq);
  readonly timers = new Timers(this.time, this.irq);
  readonly keypad = new Keypad(this.irq);
  readonly ppu = new Ppu(this.time, this.irq, this.dma);
  readonly apu = new Apu(this.time, this.dma, CLOCK);
  readonly serial = new Serial(this.time, this.irq);
  readonly io = new Io(this.ppu, this.apu, this.dma, this.timers, this.keypad, this.irq, this.serial);
  readonly cart: Cart;
  readonly bus: Bus;
  readonly cpu: Arm7tdmi;
  private readonly waiting: WaitingLoops;
  /** Which BIOS this is: the sum of its words, or 0 for ours. A program may be in
   *  the middle of it when a savestate is made, so the state only fits the same
   *  one.
   *  どの BIOS か。全ワードの合計で表し、自作のものは 0。ステートセーブを作る
   *  とき、プログラムが BIOS の途中にいることもあるので、同じ BIOS でしか
   *  読み込めない。 */
  readonly biosSum: number;
  readonly hardware: GbaHardware;
  readonly soldWith: { readonly saveType: SaveType };
  readonly cheats = new CheatEngine();
  private readonly cheatDevice = new CheatDevice({
    read: (address) => this.bus.peek(address),
    write: (address, value, size) => this.bus.poke(address, value, size),
    patch: (address, value) => this.cart.patch(address, value),
  });
  /** Frames in which the game read the buttons. Most games do that once each
   *  time they have worked out what happens next, so a frame without it is one
   *  that the game needed more time for: a "lag frame".
   *  ゲームがボタンを読んだフレームの数。たいていのゲームは、次の動きを計算し終える
   *  たびに 1 回読む。読まなかったフレームは、ゲームの処理が間に合わなかった
   *  フレームで、「ラグフレーム」と呼ばれる。 */
  private updates = 0;
  /** A savestate from the moment the console was switched on.
   *  電源が入った瞬間のステートセーブ。 */
  private readonly atPowerOn: Uint8Array;

  constructor(rom: Uint8Array, options: GbaOptions = {}) {
    if (options.bios && options.bios.length !== BIOS_SIZE) throw new Error("a GBA BIOS has 16 KB");
    this.biosSum = options.bios ? sumOfWords(options.bios) : 0;
    this.cart = new Cart(rom, this.time, options);
    this.soldWith = { saveType: this.cart.foundSaveType };
    this.hardware = { saveType: this.cart.saveType, bios: options.bios ? "original" : "own" };
    this.bus = new Bus(this.time, this.irq, this.dma, this.io, this.ppu, this.cart, options.bios ?? buildBios());
    this.cpu = new Arm7tdmi(this.bus);
    this.bus.connect(this.cpu);
    this.waiting = new WaitingLoops(this.cpu, this.bus, this.time, this.irq);
    this.cpu.onLoop = () => this.waiting.jumpedBack();
    this.dma.connect(this.bus);
    this.io.connect(this.bus);
    this.timers.onOverflow = (timer) => this.apu.timerOverflow(timer);

    if (options.bios) {
      this.cpu.jump(Vector.Reset);
    } else {
      this.cpu.onTrap = (trap) => runBios(this.cpu, trap);
      this.bus.prepare(LAST_WORD_OF_START);
      this.io.started = 1;
      start(this.cpu);
      this.time.now = START_OF_GAME;
      this.ppu.startWithGame(PICTURE_AHEAD);
    }
    this.apu.clearOutput();
    this.atPowerOn = this.saveState();
  }

  get framebuffer(): Uint32Array {
    return this.ppu.framebuffer;
  }

  /** The space between the screen's dots is covered in black, as on the Game
   *  Boy Color.
   *  画面のドットの隙間は、ゲームボーイカラーと同じように、黒で覆われている。 */
  readonly lcdGap = 0xff000000;

  frameCount(): number {
    return this.ppu.frame;
  }

  meters(): Meters {
    return { updates: this.updates };
  }

  nominalFps(): number {
    return CLOCK / CYCLES_PER_FRAME; // 59.7275
  }

  /** Until the picture is complete. The last instruction may take a little
   *  longer than that. What it uses is missing in the next frame.
   *  1 画面が完成するまで。最後の命令は少しはみ出すことがある。その分だけ、
   *  次のフレームが短くなる。 */
  runFrame(): void {
    const { ppu } = this;
    const { frame } = ppu;
    this.cheatDevice.patchRom(this.cheats.cheats);
    // Plugins and cheats look at registers, too, but not in here.
    // プラグインやチートもレジスタを読むが、この間には読まない。
    const { reads } = this.keypad;
    while (ppu.frame === frame) this.step();
    if (this.keypad.reads !== reads) this.updates++;
    this.cheatDevice.run(this.cheats.cheats);
  }

  /** One instruction, or a piece of sleep.
   *  1 命令、または眠っている時間の一区切り。 */
  step(): void {
    const { cpu, irq } = this;
    if (irq.halted) {
      this.sleep();
      return;
    }
    // Nearly always, `active` is false. / ほとんどの場合、`active` は false。
    if (irq.active && irq.arrived() && cpu.acceptsInterrupts) cpu.interrupt();
    else cpu.step();
  }

  /** The CPU is halted. DMA and everything else go on.
   *  CPU は止まっている。DMA やほかの部品は動き続ける。 */
  private sleep(): void {
    if (this.dma.ready !== 0) this.bus.runDma();
    else if (!this.irq.pending) this.time.skip();
    else {
      this.time.advance(Math.max(this.irq.wakeUpTime - this.time.now, 0));
      this.bus.wakeUp();
    }
  }

  /** There is no such button on this console. So this switches it off and on
   *  again. What has a battery goes on: saves, and the clock.
   *  この本体にリセットボタンはない。そこで、電源を入れ直す。電池のある
   *  もの（セーブデータと時計）はそのまま続く。 */
  reset(): void {
    const { rtc } = this.cart;
    const battery = this.cart.battery.slice();
    const now = rtc?.now ?? 0;
    const { frame } = this.ppu;
    const { held } = this.keypad;
    const { cheats } = this.cheats;
    this.loadState(this.atPowerOn);
    this.cart.battery.set(battery);
    rtc?.setTime(now);
    this.ppu.frame = frame;
    this.keypad.press(held);
    this.cheats.cheats = cheats;
    this.cheats.refresh();
  }

  setButtons(_player: number, buttons: number): void {
    this.keypad.press(buttons);
  }

  getButtons(): number {
    return this.keypad.held;
  }

  buttonTable(): Readonly<Record<string, number>> {
    return GbaButton;
  }

  peek(address: number): number {
    return this.bus.peek(address);
  }

  /** Both kinds of RAM, and saves if they are in SRAM.
   *  2 種類の RAM と、SRAM にあるセーブデータ。 */
  pokeRam(address: number, value: number): void {
    const { largeRam, fastRam } = this.bus;
    switch (address >>> 24) {
      case 0x02:
        largeRam[address & (largeRam.length - 1)] = value;
        break;
      case 0x03:
        fastRam[address & (fastRam.length - 1)] = value;
        break;
      case 0x0e:
      case 0x0f:
        if (this.cart.saveType === "sram") this.cart.save.write(address, value & 0xff);
        break;
    }
  }

  gfxView(): null {
    return null;
  }

  get hardwareText(): string {
    return describeGbaHardware(this.hardware);
  }

  statusText(): string {
    const parts = [SAVE_NAMES[this.cart.saveType]];
    if (this.cart.rtc) parts.push("clock");
    if (this.hardware.bios === "original") parts.push("Nintendo's BIOS");
    return parts.join(" + ");
  }

  parseCheatInput(input: string, label?: string): Cheat {
    return parseGbaCheat(input, label);
  }

  // ---- saves and the clock / セーブデータと時計 ----------------------------------------

  batteryRam(): Uint8Array | null {
    return this.cart.battery.length > 0 ? this.cart.battery : null;
  }

  loadBattery(saved: Uint8Array): void {
    this.cart.loadBattery(saved);
  }

  setWallClock(now: number, ahead = 0): void {
    this.cart.rtc?.setTime(now + ahead - UNTIL_2000);
  }

  // ---- sound / 音声 ----------------------------------------------------------------

  readonly stereo = true;

  setSampleRate(hz: number): void {
    this.apu.setSampleRate(hz);
  }

  drainSamples(out: Float32Array): number {
    return this.apu.drainSamples(out);
  }

  // ---- savestates / ステートセーブ ----------------------------------------------------

  saveState(): Uint8Array {
    const w = new StateWriter();
    w.u32(GBA_STATE_FORMAT);
    w.u32(this.biosSum);
    this.time.saveState(w);
    this.irq.saveState(w);
    this.dma.saveState(w);
    this.timers.saveState(w);
    this.keypad.saveState(w);
    this.serial.saveState(w);
    this.ppu.saveState(w);
    this.apu.saveState(w);
    this.io.saveState(w);
    this.cart.saveState(w);
    this.bus.saveState(w);
    this.cpu.saveState(w);
    this.cheats.saveState(w);
    return w.finish();
  }

  loadState(data: Uint8Array): void {
    const r = new StateReader(data);
    if (r.u32() !== GBA_STATE_FORMAT) throw new Error("this savestate is from another version");
    if (r.u32() !== this.biosSum) throw new Error("this savestate was made with another BIOS");
    this.time.loadState(r);
    this.irq.loadState(r);
    this.dma.loadState(r);
    this.timers.loadState(r);
    this.keypad.loadState(r);
    this.serial.loadState(r);
    this.ppu.loadState(r);
    this.apu.loadState(r);
    this.io.loadState(r);
    this.cart.loadState(r);
    this.bus.loadState(r);
    this.cpu.loadState(r);
    this.cheats.loadState(r);
    r.expectEnd();
    this.waiting.forget();
    this.cheatDevice.patchRom(this.cheats.cheats);
  }
}
