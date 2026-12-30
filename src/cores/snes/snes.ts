/**
 * The SNES console: the 65816, the S-bus, the S-PPU and the APU, which is a
 * small computer of its own.
 *
 * The rules are those of the NES core: it is deterministic, its whole state can
 * be saved, and peek() has no side effects. A frame ends when the V counter
 * wraps around.
 *
 * SNES（スーパーファミコン）本体。65816、S-bus、S-PPU、それに独立した小さな
 * コンピュータである APU からなる。
 *
 * 守るべき決まりは NES のコアと同じ。動作は決定的で、状態をすべて保存でき、
 * peek()に副作用はない。V カウンタが一周して 0 に戻ると 1 フレームが終わる。
 */

import { CheatEngine, type Cheat } from "../shared/cheats";
import type { Machine, Meters } from "../machine";
import {
  readEnvelope,
  StateReader,
  StateWriter,
  writeEnvelope,
} from "../shared/serialize";
import { SnesApu } from "./apu/apu";
import { parseSnesRom, type SnesCart } from "./cart";
import { SBus, VBLANK_LINE } from "./bus";
import { parseSnesCheat } from "./cheats";
import { SPpu } from "./ppu/ppu";
import { W65816 } from "./cpu/cpu65816";

/** SNES pad bit layout (matches the $4218 auto-read word).
 *  SNES のパッドのビット配置（自動読み取りの $4218 のワードと同じ）。 */
export const SnesButton = {
  // The order is the hardware's: a pad is a shift register that sends B first
  // and R last, followed by four zero bits that identify it as a standard
  // controller. Read as one word, the first bit is the top one.
  // 並び順はハードウェアのもの。パッドはシフトレジスタで、最初に B、最後に R を
  // 送り、そのあとに標準コントローラーであることを示す 0 のビットが 4 つ続く。1
  // ワードとして読むと、最初のビットが最上位になる。
  B: 0x8000,
  Y: 0x4000,
  Select: 0x2000,
  Start: 0x1000,
  Up: 0x0800,
  Down: 0x0400,
  Left: 0x0200,
  Right: 0x0100,
  A: 0x0080,
  X: 0x0040,
  L: 0x0020,
  R: 0x0010,
} as const;

export class Snes implements Machine {
  readonly system = "snes" as const;
  readonly screenWidth = 256;
  readonly screenHeight = 224;
  readonly framebuffer: Uint32Array;
  readonly cheats = new CheatEngine();
  /** Frames in which the game read a controller. Most games do that once each
   *  time they have worked out what happens next. A frame without it is one
   *  that the game needed more time for: a "lag frame".
   *  ゲームがコントローラーを読んだフレームの数。たいていのゲームは、次の動きを
   *  計算し終えるたびに 1 回読む。読まなかったフレームは、ゲームの処理が間に合
   *  わなかったフレームで、「ラグフレーム」と呼ばれる。 */
  private updates = 0;

  readonly cart: SnesCart;
  readonly bus: SBus;
  readonly cpu: W65816;
  readonly apu: SnesApu;
  readonly ppu: SPpu;

  private sampleRate = 48000;
  /** 32 kHz → host-rate linear resampler position.
   *  32 kHz からホストのサンプリング周波数への線形リサンプリングの現在位置。 */
  private resamplePos = 0;
  // Master clock up to which the APU has been run.
  // APU をどのマスタークロックまで実行したか。
  private apuLastMaster = 0;

  // Build the console by wiring its chips together. They know each other only
  // through these callbacks, so each can be tested alone.
  // チップどうしをつないで本体を組み立てる。チップは互いをこのコールバック
  // を通してしか知らないので、それぞれ単独でテストできる。
  constructor(romBytes: Uint8Array) {
    this.cart = parseSnesRom(romBytes);
    this.bus = new SBus(this.cart);
    this.cpu = new W65816(this.bus);
    this.bus.attachCpu(this.cpu);
    this.apu = new SnesApu();

    // The APU has a clock of its own. It catches up with the master clock
    // whenever the CPU touches the ports, and on every scanline. That keeps the
    // steps small and replays deterministic.
    // APU は独自のクロックで動く。CPU がポートにアクセスするたび、また走査線
    // ごとに、マスタークロックに追いつかせる。こうすると一度に進める量が小さく
    // 保たれ、再生も決定的になる。
    const sync = () => {
      this.apu.catchUp(this.bus.master - this.apuLastMaster);
      this.apuLastMaster = this.bus.master;
    };
    this.bus.apuRead = (addr) => {
      sync();
      return this.apu.cpuPortRead(addr);
    };
    this.bus.apuWrite = (addr, v) => {
      sync();
      this.apu.cpuPortWrite(addr, v);
    };
    this.framebuffer = new Uint32Array(this.screenWidth * this.screenHeight);
    this.framebuffer.fill(0xff000000);

    this.ppu = new SPpu(this.framebuffer);
    // The PPU can report where the beam is ($2137). Four master clocks make
    // one dot.
    // PPU は走査ビームの位置を報告できる（$2137）。マスタークロック 4 つで 1
    // ドット。
    this.ppu.getCounters = () => ({ h: this.bus.hPos >> 2, v: this.bus.vLine });
    this.bus.ppuRead = (addr) => this.ppu.read(addr);
    this.bus.ppuWrite = (addr, v) => this.ppu.write(addr, v);
    // The PPU draws a whole line at a time, at the line's start. Lines 1-224
    // are visible; line 0 is drawn blank on hardware, and from VBLANK_LINE on
    // the beam returns to the top.
    // PPU は走査線の先頭で 1 ライン分をまとめて描く。見えるのはライン 1〜224。
    // ライン 0 は実機では何も表示されず、VBLANK_LINE からはビームが画面の上へ
    // 戻る。
    this.bus.onScanline = (line) => {
      sync();
      if (line === 0) this.ppu.frameStart();
      if (line >= 1 && line < VBLANK_LINE) this.ppu.renderLine(line);
    };

    this.bus.cheats = this.cheats;
    this.cpu.reset();
  }

  frameCount(): number {
    return this.bus.frame;
  }

  meters(): Meters {
    return { updates: this.updates };
  }

  /** Same 21.477272 MHz master grid as the NES: 1364x262 clocks/frame.
   *  NES と同じ 21.477272 MHz のマスタークロックで、1 フレームは 1364x262
   *  クロック。 */
  nominalFps(): number {
    return 60.0988;
  }

  /**
   * Run until the V counter wraps. Interrupts are checked between instructions,
   * as on the real chip. A frame may run over by part of the last instruction,
   * and that surplus counts towards the next one.
   *
   * V カウンタが一周するまで実行する。割り込みは、実際のチップと同じく命令と
   * 命令の間で調べる。最後の命令の分だけフレームをはみ出すことがあり、その分は
   * 次のフレームに数える。
   */
  runFrame(): void {
    const { frame, padReads } = this.bus;
    while (this.bus.frame === frame) {
      if (!this.cpu.serviceInterrupts()) this.cpu.step();
    }
    if (this.bus.padReads !== padReads) this.updates++;
    this.cheats.applyRamFreezes((addr, value) => this.pokeRam(addr, value));
  }

  reset(): void {
    this.apu.reset();
    this.cpu.reset();
  }

  /**
   * Buttons take effect when the game next reads the pads, normally once a
   * frame during v-blank.
   *
   * ボタンの状態は、ゲームが次にパッドを読んだときに反映される。普通は 1
   * フレームに 1 回、VBlank 中。
   */
  setButtons(player: number, buttons: number): void {
    this.bus.pads[player & 1] = buttons & 0xffff;
  }

  getButtons(player: number): number {
    return this.bus.pads[player & 1];
  }

  buttonTable(): Readonly<Record<string, number>> {
    return SnesButton;
  }

  peek(addr: number): number {
    return this.bus.peek(addr & 0xffffff);
  }

  /** Gives plugins access to VRAM and CGRAM (the auto-tracker takes its icons
   *  from there). The game itself decompresses its HUD and menu tiles into
   *  VRAM, so reading them here works for any ROM, whether it is the original
   *  or a randomizer that moved its graphics.
   *  プラグインに VRAM と CGRAM を見せる（自動トラッカーはここからアイコンを
   *  取り出す）。HUD やメニューのタイルはゲーム自身が VRAM に展開するので、ここ
   *  で読めば、オリジナルの ROM でも、グラフィックの置き場所を変えた
   *  ランダマイザーでも同じように使える。 */
  gfxView(): { vram: Uint16Array; cgram: Uint16Array } {
    return { vram: this.ppu.vram, cgram: this.ppu.cgram };
  }

  /**
   * Write for cheats and plugins: straight into memory. For work RAM, this
   * costs no emulated time. Writes to SRAM go over the bus, and do.
   *
   * チートとプラグインのための書き込み。メモリに直接書く。ワーク RAM の場合、
   * エミュレーション上の時間は進まない。SRAM への書き込みはバスを通るので、時間
   * が進む。
   */
  pokeRam(addr: number, value: number): void {
    addr &= 0xffffff;
    const bank = addr >> 16;
    const off = addr & 0xffff;
    if (bank === 0x7e || bank === 0x7f) {
      this.bus.wram[((bank - 0x7e) << 16) | off] = value & 0xff;
    } else if (off < 0x2000 && (bank < 0x40 || (bank >= 0x80 && bank < 0xc0))) {
      this.bus.wram[off] = value & 0xff;
    } else if (this.cart.sramSize > 0) {
      // Allow direct SRAM pokes through the mapped windows.
      // SRAM への直接の書き込みは、マップされた領域を通して行う。
      this.bus.write(addr, value & 0xff);
    }
  }

  setSampleRate(hz: number): void {
    this.sampleRate = hz;
  }

  /** Empties the DSP's 32 kHz stereo buffer into mono samples at the host's
   *  rate (linear resampling). The frontend has no stereo output.
   *  DSP の 32 kHz ステレオのバッファを取り出し、ホストのサンプリング周波数の
   *  モノラルに変換する（線形リサンプリング）。フロントエンドはステレオ出力に
   *  対応していない。 */
  drainSamples(out: Float32Array): number {
    const src = this.apu.dsp.out;
    const frames = this.apu.dsp.outWrite >> 1;
    if (frames === 0) return 0;
    // How far to move through the 32 kHz input for each output sample: 0.667
    // at 48 kHz.
    // 出力 1 サンプルごとに、32 kHz の入力をどれだけ進めるか。48 kHz なら
    // 0.667。
    const step = 32000 / this.sampleRate;
    let n = 0;
    let pos = this.resamplePos;
    while (pos < frames - 1 && n < out.length) {
      const i = Math.floor(pos);
      const f = pos - i;
      // Linear interpolation: a weighted average of the two nearest inputs.
      // 線形補間。最も近い 2 つの入力の加重平均をとる。
      const mono0 = (src[i * 2] + src[i * 2 + 1]) * 0.5;
      const mono1 = (src[i * 2 + 2] + src[i * 2 + 3]) * 0.5;
      out[n++] = mono0 + (mono1 - mono0) * f;
      pos += step;
    }
    // What we overshot by carries over, so the pitch stays exact however the
    // samples are divided into calls.
    // 行きすぎた分は次に持ち越すので、呼び出しごとにサンプルがどう分かれても
    // 音程はずれない。
    this.resamplePos = pos - (frames - 1);
    // Keep the last frame for interpolation continuity.
    // 補間がつながるように、最後のフレームを残しておく。
    src[0] = src[(frames - 1) * 2];
    src[1] = src[(frames - 1) * 2 + 1];
    this.apu.dsp.outWrite = 2;
    return n;
  }

  /**
   * Save RAM that a battery on the cartridge keeps alive; the frontend stores
   * it between sessions.
   *
   * カートリッジの電池で保持されるセーブ用 RAM。フロントエンドが次に起動する
   * ときまで保存しておく。
   */
  batteryRam(): Uint8Array | null {
    return this.cart.hasBattery ? this.cart.sram : null;
  }

  loadBattery(saved: Uint8Array): void {
    const ram = this.batteryRam();
    if (ram?.length === saved.length) ram.set(saved);
  }

  parseCheatInput(input: string, label?: string): Cheat {
    return parseSnesCheat(input, label);
  }

  statusText(): string {
    return `${this.cart.mapping}${this.cart.sramSize ? " + sram" : ""}${this.cart.fastRom ? " fast" : ""}`;
  }

  /**
   * The complete machine, chip by chip. loadState() must read the same fields
   * in the same order.
   *
   * 本体のすべての状態をチップごとに書き出す。loadState()は同じフィールドを同じ
   * 順に読まなければならない。
   */
  saveState(): Uint8Array {
    const w = new StateWriter();
    writeEnvelope(w);
    this.saveCpu(w);
    this.bus.saveState(w);
    this.ppu.saveState(w);
    this.apu.saveState(w);
    w.f64(this.apuLastMaster);
    this.cheats.saveState(w);
    return w.finish();
  }

  loadState(data: Uint8Array): void {
    const r = new StateReader(data);
    readEnvelope(r);
    this.loadCpu(r);
    this.bus.loadState(r);
    this.ppu.loadState(r);
    this.apu.loadState(r);
    this.apuLastMaster = r.f64();
    this.cheats.loadState(r);
    r.expectEnd();
    // Audio waiting to be played belongs to the timeline we just left.
    // 再生待ちの音声は、読み込む前の時間の流れに属するものなので捨てる。
    this.resamplePos = 0;
    this.apu.dsp.outWrite = 0;
  }

  private saveCpu(w: StateWriter): void {
    const c = this.cpu;
    w.u16(c.a);
    w.u16(c.x);
    w.u16(c.y);
    w.u16(c.s);
    w.u16(c.d);
    w.u8(c.dbr);
    w.u8(c.pbr);
    w.u16(c.pc);
    w.u8(c.p);
    w.bool(c.e);
    w.bool(c.waiting);
    w.bool(c.stopped);
    w.bool(c.nmiPending);
    w.bool(c.irqLine);
  }

  private loadCpu(r: StateReader): void {
    const c = this.cpu;
    c.a = r.u16();
    c.x = r.u16();
    c.y = r.u16();
    c.s = r.u16();
    c.d = r.u16();
    c.dbr = r.u8();
    c.pbr = r.u8();
    c.pc = r.u16();
    c.p = r.u8();
    c.e = r.bool();
    c.waiting = r.bool();
    c.stopped = r.bool();
    c.nmiPending = r.bool();
    c.irqLine = r.bool();
  }
}
