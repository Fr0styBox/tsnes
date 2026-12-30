/**
 * The console: puts the parts together, and is what the rest of the emulator
 * sees of it.
 *
 * It is both consoles, the Game Boy and the Game Boy Color. The second one is
 * the first with more of everything: work and video memory, colours, a second
 * speed. Its designers kept all of the old behaviour, down to the oddities,
 * because it had to run the old games. So the differences are single
 * conditions, `if (this.color)`, right where the hardware differs.
 *
 * Start with bus.ts. model.ts tells the two apart and says what state the boot
 * ROM leaves.
 *
 * 本体。部品を組み合わせたもので、エミュレーターのほかの部分からは、これが
 * ゲーム機として見える。
 *
 * ゲームボーイとゲームボーイカラーの両方を兼ねている。カラーは、ワーク RAM、
 * VRAM、色、2 つ目の速度など、あらゆるものを初代に足したゲーム機。古いゲームが
 * 動くように、以前の動作は奇妙な部分まで残された。そのため、違いはどれも、
 * ハードウェアが違うその場所での `if (this.color)` という条件 1 つで済む。
 *
 * bus.ts から読み始めるとよい。model.ts は 2 つの本体を見分け、ブート ROM が終
 * わったときの状態を用意する。
 */

import type { Machine, Meters } from "../machine";
import { type Cheat, CheatEngine } from "../shared/cheats";
import { readEnvelope, StateReader, StateWriter, writeEnvelope } from "../shared/serialize";
import { Apu } from "./apu/apu";
import { Bus } from "./bus";
import { type Cartridge, createCartridge } from "./cart/factory";
import { type GameBoyRom, parseGameBoyRom } from "./cart/header";
import type { Clock } from "./cart/mapper";
import { parseGameBoyCheat } from "./cheats";
import { Cpu } from "./cpu/cpu";
import { Interrupts } from "./interrupts";
import { GameBoyButton, Joypad } from "./joypad";
import { describeGameBoy, isOldGame, type Model, modelFor, skipBootRom } from "./model";
import type { Shades } from "./ppu/palette";
import { SCREEN_H, SCREEN_W } from "./ppu/pipeline";
import { PICTURE_CLOCKS, Ppu } from "./ppu/ppu";
import { Serial } from "./serial";
import { Timer } from "./timer";

/** Clocks per second, in every speed.
 *  1 秒間のクロック数。CPU の速度が変わっても同じ。 */
export const CLOCK_HZ = 4194304;

/** Version of the savestates ("GB" and a number). Raise it with every change
 *  to what any part of this core saves.
 *  ステートセーブのバージョン（"GB"と番号）。このコアのどこかで保存する内容が変
 *  わったら、必ず増やす。 */
const GAMEBOY_STATE_FORMAT = 0x47420001;

export class GameBoy implements Machine {
  readonly system = "gameboy" as const;
  readonly screenWidth = SCREEN_W;
  readonly screenHeight = SCREEN_H;
  readonly stereo = true;
  readonly cheats = new CheatEngine();

  readonly rom: GameBoyRom;
  readonly model: Model;
  readonly clock: Clock = { now: 0 };
  readonly irq = new Interrupts();
  readonly timer = new Timer(this.irq);
  readonly joypad = new Joypad(this.irq);
  readonly serial: Serial;
  readonly ppu: Ppu;
  readonly apu: Apu;
  readonly cartridge: Cartridge;
  readonly bus: Bus;
  readonly cpu: Cpu;

  /** Frames in which the game looked at the buttons. Most games do that once
   *  each time they have worked out what happens next. A frame without it is one
   *  that the game needed more time for: a "lag frame". (Some look in the handler
   *  of the VBlank interrupt, which comes no matter how far they are; Pokémon
   *  does. Then lag doesn't show here.)
   *  ゲームがボタンの状態を見たフレームの数。たいていのゲームは、次の動きを計算し
   *  終えるたびに 1 回見る。見なかったフレームは、ゲームの処理が間に合わなかった
   *  フレームで、「ラグフレーム」と呼ばれる。（「ポケットモンスター」のように、
   *  VBlank 割り込みのハンドラで見るゲームもある。この割り込みは処理の進み具合に
   *  関係なく来るので、ラグはここに現れない。） */
  private updates = 0;

  /** `model`: which console, if not the one the game was made for.
   *  `model`: ゲームが想定するものと違う本体で動かすとき、その本体。 */
  constructor(bytes: Uint8Array, model?: Model) {
    this.rom = parseGameBoyRom(bytes);
    this.model = model ?? modelFor(this.rom);
    const color = this.model === "color";
    const old = isOldGame(this.rom, this.model);

    this.cartridge = createCartridge(this.rom, this.clock);
    this.serial = new Serial(this.irq, color && !old);
    this.ppu = new Ppu(this.irq, color);
    this.ppu.pipeline.oldGame = this.ppu.pipeline.priorityByX = old;
    this.apu = new Apu(color);
    this.bus = new Bus(
      this.clock, this.irq, this.timer, this.serial, this.joypad, this.ppu, this.apu,
      this.cartridge.mapper, this.cheats, color, old,
    );
    this.cpu = new Cpu(this.bus);
    skipBootRom(this.rom, this.model, this);
  }

  // ==========================================================================
  // Running / 実行
  // ==========================================================================

  /** One instruction. / 命令 1 つ。 */
  step(): void {
    this.cpu.step();
  }

  /** Until the next VBlank. (While the LCD is off, there are none; see
   *  offClock() in ppu.ts.)
   *  次の VBlank まで。（LCD がオフの間、VBlank はない。ppu.ts の offClock()を
   *  参照。） */
  runFrame(): void {
    const { frame } = this.ppu;
    const { padReads } = this.bus;
    while (this.ppu.frame === frame) this.step();
    if (this.bus.padReads !== padReads) this.updates++;
    this.cheats.applyRamFreezes((addr, value) => this.pokeRam(addr, value));
  }

  /** 59.7 pictures per second. The LCD doesn't care about the 60 Hz that TV
   *  sets need, so the clock was chosen to be a power of two.
   *  1 秒に 59.7 枚。液晶には、テレビのように 60 Hz に合わせる必要がない。
   *  そのため、クロックには 2 のべき乗が選ばれた。 */
  nominalFps(): number {
    return CLOCK_HZ / PICTURE_CLOCKS;
  }

  frameCount(): number {
    return this.ppu.frame;
  }

  meters(): Meters {
    return { updates: this.updates };
  }

  /** The Game Boy has no reset button. Switch it off and on again, with what
   *  the battery keeps.
   *  ゲームボーイにはリセットボタンがない。電池で保持される内容を残して、電源を
   *  入れ直す。 */
  reset(): void {
    const fresh = new GameBoy(this.rom.bytes, this.model);
    fresh.cartridge.mapper.loadBattery(this.cartridge.mapper.battery().slice());
    fresh.ppu.frame = this.ppu.frame;
    fresh.cheats.cheats = this.cheats.cheats;
    this.loadState(fresh.saveState());
  }

  // ==========================================================================
  // Controls, picture, sound / 操作、映像、音声
  // ==========================================================================

  /** One player only: the second one has a Game Boy of their own.
   *  プレイヤーは 1 人だけ。2 人目は自分のゲームボーイを持っている。 */
  setButtons(player: number, buttons: number): void {
    if (player === 0) this.joypad.setButtons(buttons);
  }

  getButtons(player: number): number {
    return player === 0 ? this.joypad.buttons : 0;
  }

  buttonTable(): Readonly<Record<string, number>> {
    return GameBoyButton;
  }

  get framebuffer(): Uint32Array {
    return this.ppu.screen;
  }

  /** Between the dots of the first Game Boy's screen you see what is behind
   *  the crystals, the same as in a light dot. The Color has a black mask.
   *  初代ゲームボーイの画面では、ドットの間に、液晶の後ろにある板が見える。
   *  明るいドットと同じ色。カラーでは、黒いマスクになっている。 */
  get lcdGap(): number {
    return this.model === "color" ? 0xff000000 : this.ppu.blankColor;
  }

  setShades(shades: Shades): void {
    this.ppu.setShades(shades);
  }

  get hardware(): { model: Model } {
    return { model: this.model };
  }

  get soldWith(): { model: Model } {
    return { model: modelFor(this.rom) };
  }

  get hardwareText(): string {
    return describeGameBoy(this.model);
  }

  setSampleRate(hz: number): void {
    this.apu.setSampleRate(hz);
  }

  drainSamples(out: Float32Array): number {
    return this.apu.drainSamples(out);
  }

  /** The motor in some cartridges, as if it were in player 1's controller.
   *  一部のカートリッジにあるモーター。プレイヤー 1 のコントローラーにあるもの
   *  として扱う。 */
  get rumble(): number {
    return this.cartridge.mapper.rumble ? 1 : 0;
  }

  // ==========================================================================
  // Memory, saves, cheats / メモリ、セーブデータ、チート
  // ==========================================================================

  /**
   * An address as the CPU has it, 16 bits, looks at whatever bank is switched
   * on. Bits 16-19 can name a bank instead: $3D123 is $D123 in the Color's RAM
   * bank 3, $18000 is the second bank of video memory.
   *
   * CPU と同じ 16 ビットのアドレスなら、今選ばれているバンクを見る。ビット 16〜
   * 19 でバンクを指定することもできる。$3D123 はカラーの RAM のバンク 3 にある
   * $D123、$18000 は VRAM の 2 つ目のバンク。
   */
  peek(addr: number): number {
    return this.bus.peek(addr & 0xffff, addr > 0xffff ? (addr >> 16) & 0xf : -1);
  }

  pokeRam(addr: number, value: number): void {
    this.bus.poke(addr & 0xffff, value & 0xff, addr > 0xffff ? (addr >> 16) & 0xf : -1);
  }

  gfxView(): null {
    return null;
  }

  batteryRam(): Uint8Array | null {
    return this.cartridge.battery ? this.cartridge.mapper.battery() : null;
  }

  loadBattery(saved: Uint8Array): void {
    if (this.cartridge.battery) this.cartridge.mapper.loadBattery(saved);
  }

  setWallClock(now: number): void {
    this.cartridge.mapper.setWallClock(now);
  }

  parseCheatInput(input: string, label?: string): Cheat {
    return parseGameBoyCheat(input, label);
  }

  statusText(): string {
    return `${this.model === "color" ? "Color" : "Game Boy"}, ${this.cartridge.description}`;
  }

  // ==========================================================================
  // Savestates / ステートセーブ
  // ==========================================================================

  saveState(): Uint8Array {
    const w = new StateWriter();
    writeEnvelope(w);
    w.u32(GAMEBOY_STATE_FORMAT);
    w.bool(this.model === "color");
    w.f64(this.clock.now);
    // Every part writes its own fields. loadState() goes through them in the
    // same order.
    // それぞれの部品が、自分のフィールドを書く。loadState()も同じ順番でたどる。
    this.cpu.saveState(w);
    this.irq.saveState(w);
    this.timer.saveState(w);
    this.serial.saveState(w);
    this.joypad.saveState(w);
    this.ppu.saveState(w);
    this.apu.saveState(w);
    this.cartridge.mapper.saveState(w);
    this.bus.saveState(w);
    this.cheats.saveState(w);
    return w.finish();
  }

  loadState(data: Uint8Array): void {
    const r = new StateReader(data);
    readEnvelope(r);
    if (r.u32() !== GAMEBOY_STATE_FORMAT) {
      throw new Error("this Game Boy savestate was made by a different version of the emulator");
    }
    if (r.bool() !== (this.model === "color")) {
      throw new Error("this savestate is from the other kind of Game Boy (see Settings)");
    }
    this.clock.now = r.f64();
    this.cpu.loadState(r);
    this.irq.loadState(r);
    this.timer.loadState(r);
    this.serial.loadState(r);
    this.joypad.loadState(r);
    this.ppu.loadState(r);
    this.apu.loadState(r);
    this.cartridge.mapper.loadState(r);
    this.bus.loadState(r);
    this.cheats.loadState(r);
    r.expectEnd();
  }
}
