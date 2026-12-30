/**
 * The console: it owns all the components, connects them, and has the API that
 * the frontend and the tests use (step, run a frame, savestates).
 *
 * Determinism: given the same ROM, the same reset and the same controller bytes
 * for each frame, a Nes always produces bit-identical framebuffers and state.
 * Nothing in src/cores reads the time of day or uses random numbers; all timing
 * comes from clock.cpuCycles. TAS replay and the savestate tests depend on
 * this.
 *
 * NES（ファミコン）の本体。すべての部品を持ち、互いにつなぎ、フロントエンドと
 * テストが使う API（1 命令の実行、1 フレームの実行、ステートセーブ）を提供
 * する。
 *
 * 決定性: ROM、リセット、フレームごとのコントローラーのバイトが同じなら、
 * フレームバッファも内部の状態も、いつも 1 ビットも違わず同じになる。src/cores
 * の中では、現在時刻も乱数も使わない。タイミングはすべて clock.cpuCycles から
 * 決まる。TAS の再生とステートセーブのテストは、これを前提にしている。
 */

import { Apu } from "./apu/apu";
import { Bus } from "./bus";
import { CheatEngine, type Cheat } from "../shared/cheats";
import { parseCheat } from "./cheats";
import { createMapper, type MapperOptions } from "./cart/factory";
import type { RomImage } from "./cart/ines";
import type { Clock, Mapper } from "./cart/mapper";
import { Button, Controller } from "./controller";
import { Cpu } from "./cpu/cpu";
import type { Machine, Meters } from "../machine";
import { Ppu } from "./ppu/ppu";
import {
  readEnvelope,
  StateReader,
  StateWriter,
  writeEnvelope,
} from "../shared/serialize";

/** Version of the NES part of a savestate ("NE" + a counter), checked on load.
 *  It is separate so that NES changes don't invalidate SNES states. Raise it on
 *  any change to what the NES components serialize.
 *  ステートセーブのうち、NES の部分のバージョン（"NE" + 番号）。読み込むときに
 *  確認する。NES の変更で SNES のステートまで使えなくならないように、別にして
 *  ある。NES の部品が保存する内容を少しでも変えたら、番号を上げること。 */
const NES_STATE_FORMAT = 0x4e450001;

export class Nes implements Machine {
  readonly system = "nes" as const;
  readonly screenWidth = 256;
  readonly screenHeight = 240;
  readonly clock: Clock = { cpuCycles: 0 };
  readonly mapper: Mapper;
  readonly ppu: Ppu;
  readonly apu: Apu;
  readonly controllers: readonly [Controller, Controller];
  readonly bus: Bus;
  readonly cpu: Cpu;
  readonly cheats = new CheatEngine();
  /** Frames in which the game read a controller. Most games do that once each
   *  time they have worked out what happens next. A frame without it is one
   *  that the game needed more time for: a "lag frame".
   *  ゲームがコントローラーを読んだフレームの数。たいていのゲームは、次の動きを
   *  計算し終えるたびに 1 回読む。読まなかったフレームは、ゲームの処理が間に合
   *  わなかったフレームで、「ラグフレーム」と呼ばれる。 */
  private updates = 0;

  constructor(
    readonly rom: RomImage,
    opts: MapperOptions = {},
  ) {
    // Build the console from its chips. The mapper comes first because the
    // PPU and the bus both read the cartridge through it.
    // チップを組み合わせて本体を作る。PPU もバスも、マッパーを通して
    // カートリッジを読むので、マッパーを最初に作る。
    this.mapper = createMapper(rom, this.clock, opts);
    this.ppu = new Ppu(this.mapper);
    this.apu = new Apu();
    this.controllers = [new Controller(), new Controller()];
    this.bus = new Bus(
      this.clock,
      this.ppu,
      this.apu,
      this.mapper,
      this.controllers,
    );
    this.cpu = new Cpu(this.bus);
    this.bus.attachCpu(this.cpu);
    this.bus.cheats = this.cheats;

    // Power-on: run the CPU's 7-cycle reset sequence. The PPU and APU advance
    // along with it, so nestest's first line reads CYC:7, PPU 0,21.
    // 電源投入: CPU の 7 サイクルのリセット手順を実行する。その間に PPU と APU
    // も進むので、nestest の最初の行は CYC:7、PPU 0,21 になる。
    this.cpu.reset();
  }

  /** Soft reset (the console's RESET button). RAM survives.
   *  ソフトリセット（本体の RESET ボタン）。RAM の内容は残る。 */
  reset(): void {
    this.ppu.reset();
    this.apu.reset();
    this.cpu.reset();
  }

  /** Execute one CPU instruction (or interrupt sequence).
   *  CPU の 1 命令（または割り込みの手順）を実行する。 */
  stepInstruction(): void {
    this.cpu.step();
  }

  /** Run until the PPU finishes the current frame.
   *  PPU が今のフレームを描き終わるまで実行する。 */
  runFrame(): void {
    const frame = this.ppu.frame;
    const { padReads } = this.bus;
    while (this.ppu.frame === frame) {
      this.cpu.step();
    }
    if (this.bus.padReads !== padReads) this.updates++;
    // RAM freezes, in the style of the Pro Action Replay (PAR), write their
    // bytes again once per frame.
    // プロアクションリプレイ（PAR）方式の RAM 固定は、フレームごとに 1 回、値を
    // 書き直す。
    this.cheats.applyRamFreezes((addr, value) => {
      this.bus.ram[addr & 0x7ff] = value;
    });
  }

  /** Convenience for tests: run approximately n CPU cycles.
   *  テスト用: CPU をおよそ n サイクル実行する。 */
  runCycles(n: number): void {
    const end = this.clock.cpuCycles + n;
    while (this.clock.cpuCycles < end) {
      this.cpu.step();
    }
  }

  /** Buttons held from now on; the game sees them when it next strobes $4016.
   *  これ以降、押したままになるボタン。ゲームに見えるのは、次に $4016 で
   *  ストローブしたとき。 */
  setButtons(player: number, buttons: number): void {
    this.controllers[player & 1].buttons = buttons & 0xff;
  }

  getButtons(player: number): number {
    return this.controllers[player & 1].buttons;
  }

  buttonTable(): Readonly<Record<string, number>> {
    return Button;
  }

  /** The PPU's 256x240 ABGR output, updated as each frame renders.
   *  PPU が出力する 256x240 の ABGR 画像。フレームを描くにつれて更新される。 */
  get framebuffer(): Uint32Array {
    return this.ppu.framebuffer;
  }

  /** NTSC PPU grid: 341x262 dots (minus the odd-frame skip) at 21.477272/4 MHz.
   *  NTSC の PPU のドット数は 341x262（奇数フレームで省かれるドットを引く）、速
   *  さは 21.477272/4 MHz。 */
  nominalFps(): number {
    return 60.0988;
  }

  // ---- Machine interface / Machine インターフェース ---------------------

  frameCount(): number {
    return this.ppu.frame;
  }

  meters(): Meters {
    return { updates: this.updates };
  }

  peek(addr: number): number {
    return this.bus.peek(addr & 0xffff);
  }

  /** Plugin-facing write: internal RAM and cartridge PRG-RAM only.
   *  プラグイン用の書き込み。書けるのは、内蔵 RAM とカートリッジの PRG-RAM
   *  だけ。 */
  pokeRam(addr: number, value: number): void {
    addr &= 0xffff;
    if (addr < 0x2000) this.bus.ram[addr & 0x7ff] = value & 0xff;
    else if (addr >= 0x6000 && addr < 0x8000) {
      this.mapper.prgRam[addr & 0x1fff] = value & 0xff;
    }
  }

  /** The graphics view for plugins has the shape of the SNES (VRAM/CGRAM). The
   *  NES PPU has no equivalent, so trackers fall back to text.
   *  プラグイン用のグラフィックスビューは、SNES（スーパーファミコン）の
   *  VRAM/CGRAM に合わせた形をしている。NES の PPU には相当するものがないので、
   *  トラッカーは代わりに文字で表示する。 */
  gfxView(): null {
    return null;
  }

  setSampleRate(hz: number): void {
    this.apu.setSampleRate(hz);
  }

  drainSamples(out: Float32Array): number {
    return this.apu.drainSamples(out);
  }

  /** Save RAM on the cartridge, if a battery keeps it alive.
   *  カートリッジのセーブ用 RAM。電池で内容が保たれるものだけ。 */
  batteryRam(): Uint8Array | null {
    return this.rom.battery ? this.mapper.prgRam : null;
  }

  loadBattery(saved: Uint8Array): void {
    const ram = this.batteryRam();
    if (ram?.length === saved.length) ram.set(saved);
  }

  parseCheatInput(input: string, label?: string): Cheat {
    return parseCheat(input, label);
  }

  statusText(): string {
    return `mapper ${this.rom.mapperId}`;
  }

  // ---- savestates / ステートセーブ ------------------------------------------

  saveState(): Uint8Array {
    const w = new StateWriter();
    writeEnvelope(w);
    w.u32(NES_STATE_FORMAT);
    // Every chip writes its own fields. loadState() must go through them in
    // the same order.
    // 各チップが自分のフィールドを書く。loadState()も、同じ順序で読まなければ
    // ならない。
    w.f64(this.clock.cpuCycles);
    this.cpu.saveState(w);
    this.ppu.saveState(w);
    this.apu.saveState(w);
    this.bus.saveState(w);
    this.mapper.saveState(w);
    this.controllers[0].saveState(w);
    this.controllers[1].saveState(w);
    this.cheats.saveState(w);
    return w.finish();
  }

  loadState(data: Uint8Array): void {
    const r = new StateReader(data);
    readEnvelope(r);
    if (r.u32() !== NES_STATE_FORMAT) {
      throw new Error("this NES savestate was made by a different version of the emulator");
    }
    this.clock.cpuCycles = r.f64();
    this.cpu.loadState(r);
    this.ppu.loadState(r);
    this.apu.loadState(r);
    this.bus.loadState(r);
    this.mapper.loadState(r);
    this.controllers[0].loadState(r);
    this.controllers[1].loadState(r);
    this.cheats.loadState(r);
    r.expectEnd();
  }
}
