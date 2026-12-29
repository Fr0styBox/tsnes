/**
 * Cartridge mapper base class.
 *
 * The NES gives a cartridge two windows: the CPU's $4020-$FFFF (in practice
 * $6000-$7FFF for work/save RAM and $8000-$FFFF for program ROM) and the PPU's
 * $0000-$1FFF (pattern tables). The cartridge also controls how the PPU's
 * $2000-$2FFF nametable region maps onto the 2 KiB of VRAM inside the console
 * ("CIRAM"). A mapper is the hardware in the cartridge that decides, at any
 * moment, which physical ROM/RAM bytes those windows show. The range goes from
 * NROM, which has no such hardware and always shows the same memory, to MMC3
 * with its fine-grained banking and scanline IRQ counter.
 *
 * Emulation approach: banking is precomputed into offset tables (`prgMap`: four
 * 8 KiB CPU slots, `chrMap`: eight 1 KiB PPU slots), so an access costs one
 * shift, one mask and one add. That matters because every CHR fetch during
 * rendering goes through here.
 *
 * カートリッジのマッパーの基底クラス。
 *
 * NES（ファミコン）は、カートリッジに 2 つの窓を割り当てている。1 つは CPU の
 * $4020〜$FFFF（実際には、$6000〜$7FFF が作業用やセーブ用の RAM、$8000〜$FFFF
 * がプログラム ROM）、もう 1 つは PPU の $0000〜$1FFF（パターンテーブル）。
 * さらにカートリッジは、PPU の $2000〜$2FFF のネームテーブル領域が、本体内蔵の
 * 2 KiB の VRAM（"CIRAM"）にどう対応するかも決める。マッパーとは、カートリッジ
 * 側にあって、これらの窓に物理 ROM/RAM のどのバイトが見えるかを、その時々で
 * 決めるハードウェアのこと。何もせず、いつも同じメモリが見える NROM から、
 * 細かいバンク切り替えと走査線 IRQ カウンタを持つ MMC3 まで、さまざまなものが
 * ある。
 *
 * エミュレーションの方法: バンクの割り当てを、あらかじめオフセットの表にして
 * おく（`prgMap`: CPU 側の 8 KiB のスロット 4 個、`chrMap`: PPU 側の 1 KiB の
 * スロット 8 個）。こうすると、1 回のアクセスはシフト、マスク、加算が 1 回ずつ
 * で済む。描画中の CHR の読み込みはすべてここを通るので、この速さが重要になる。
 */

import type { RomImage } from "./ines";
import type { StateReader, StateWriter, Serializable } from "../../shared/serialize";

export const enum MirrorMode {
  Vertical,
  Horizontal,
  SingleA,
  SingleB,
  FourScreen,
}

/**
 * Which 1 KiB physical VRAM page each of the four logical nametables ($2000,
 * $2400, $2800, $2C00) shows, per mirroring mode.
 *
 * The names describe the mirror axis, which is the opposite of the scroll
 * direction they enable. "Vertical mirroring" gives two distinct nametables
 * side by side (left/right), with copies of them above and below, which suits a
 * horizontally scrolling game like Super Mario Bros. "Horizontal mirroring"
 * stacks two distinct nametables vertically, for vertical scrollers like Ice
 * Climber.
 *
 * 4 つの論理的なネームテーブル（$2000、$2400、$2800、$2C00）に、物理 VRAM の
 * どの 1 KiB のページが見えるか。ミラーリングのモードごとの表。
 *
 * 名前はミラーの軸を表すので、スクロールに向く方向とは逆になる。「垂直
 * ミラーリング」では、別々のネームテーブルが左右に 2 つ並び、上下はそのコピーに
 * なる。「スーパーマリオブラザーズ」のような横スクロールのゲームに向く。「水平
 * ミラーリング」では、別々のネームテーブルが上下に 2 つ並ぶので、
 * 「アイスクライマー」のような縦スクロールのゲームに向く。
 */
const NT_LAYOUT: readonly (readonly number[])[] = [
  [0, 1, 0, 1], // Vertical / 垂直
  [0, 0, 1, 1], // Horizontal / 水平
  [0, 0, 0, 0], // SingleA  (AxROM bank bit low) / SingleA（AxROM のバンクビットが 0）
  [1, 1, 1, 1], // SingleB  (AxROM bank bit high) / SingleB（AxROM のバンクビットが 1）
  [0, 1, 2, 3], // FourScreen (cart supplies 2 KiB extra VRAM)
                // 4 画面（カートリッジが VRAM を 2 KiB 追加する）
];

/** Shared cycle counter, owned by Nes. It lets mappers see CPU time.
 *  共用のサイクルカウンタ。持ち主は Nes。マッパーはこれで CPU の時刻を知る。 */
export interface Clock {
  cpuCycles: number;
}

export abstract class Mapper implements Serializable {
  readonly rom: RomImage;
  protected clock: Clock;

  /** PRG ROM offsets for the four 8 KiB slots at $8000/$A000/$C000/$E000.
   *  $8000/$A000/$C000/$E000 にある 8 KiB のスロット 4 個の、PRG ROM 内の
   *  オフセット。 */
  protected prgMap = new Int32Array(4);
  /** CHR offsets for the eight 1 KiB slots at $0000..$1C00.
   *  $0000〜$1C00 にある 1 KiB のスロット 8 個の、CHR 内のオフセット。 */
  protected chrMap = new Int32Array(8);

  protected prg: Uint8Array;
  /** CHR ROM, or CHR RAM when the cart has none (chrIsRam).
   *  CHR ROM。カートリッジにない場合は CHR RAM（chrIsRam）。 */
  protected chr: Uint8Array;
  protected chrIsRam: boolean;

  /** 8 KiB work/save RAM at $6000-$7FFF (battery-backed on some boards).
   *  $6000〜$7FFF にある 8 KiB の作業用/セーブ用 RAM（基板によっては電池で保持
   *  される）。 */
  prgRam: Uint8Array;
  protected prgRamEnabled = true;

  /**
   * Console-internal VRAM (CIRAM). It is inside the NES, but its address line
   * A10 is wired through the cartridge connector, and that is how carts control
   * mirroring. Modelling it here keeps that logic in one place. Four-screen
   * carts add 2 KiB of their own.
   *
   * 本体内蔵の VRAM（CIRAM）。NES の中にあるが、アドレス線 A10 はカートリッジの
   * コネクタを経由している。カートリッジがミラーリングを制御できるのは、この
   * ため。ここに置くと、その処理を 1 か所にまとめられる。4 画面のカートリッジ
   * は、自前の VRAM を 2 KiB 追加する。
   */
  protected ciram: Uint8Array;
  protected mirror: MirrorMode;

  constructor(rom: RomImage, clock: Clock) {
    this.rom = rom;
    this.clock = clock;
    this.prg = rom.prg;
    this.chrIsRam = rom.chr.length === 0;
    this.chr = this.chrIsRam ? new Uint8Array(rom.chrRamSize || 8192) : rom.chr;
    this.prgRam = new Uint8Array(Math.max(rom.prgRamSize, 8192));
    this.ciram = new Uint8Array(rom.mirroring === "fourScreen" ? 4096 : 2048);
    this.mirror =
      rom.mirroring === "fourScreen"
        ? MirrorMode.FourScreen
        : rom.mirroring === "vertical"
          ? MirrorMode.Vertical
          : MirrorMode.Horizontal;
  }

  // ---- banking helpers / バンク切り替えの補助関数 -------------------------

  /** Map an 8 KiB CPU slot (0-3 → $8000/$A000/$C000/$E000). Negative banks
   *  count back from the end of ROM, e.g. -1 = last bank.
   *  CPU 側の 8 KiB のスロットにバンクを割り当てる（0〜3 →
   *  $8000/$A000/$C000/$E000）。負のバンク番号は ROM の末尾から数える。たとえば
   *  -1 は最後のバンク。 */
  protected mapPrg8k(slot: number, bank: number): void {
    const count = this.prg.length >> 13;
    bank = ((bank % count) + count) % count;
    this.prgMap[slot] = bank << 13;
  }

  protected mapPrg16k(slot16: number, bank: number): void {
    this.mapPrg8k(slot16 * 2, bank * 2);
    this.mapPrg8k(slot16 * 2 + 1, bank * 2 + 1);
  }

  protected mapPrg32k(bank: number): void {
    for (let i = 0; i < 4; i++) this.mapPrg8k(i, bank * 4 + i);
  }

  protected mapChr1k(slot: number, bank: number): void {
    const count = this.chr.length >> 10;
    bank = ((bank % count) + count) % count;
    this.chrMap[slot] = bank << 10;
  }

  protected mapChr2k(slot2: number, bank: number): void {
    this.mapChr1k(slot2 * 2, bank * 2);
    this.mapChr1k(slot2 * 2 + 1, bank * 2 + 1);
  }

  protected mapChr4k(slot4: number, bank: number): void {
    for (let i = 0; i < 4; i++) this.mapChr1k(slot4 * 4 + i, bank * 4 + i);
  }

  protected mapChr8k(bank: number): void {
    for (let i = 0; i < 8; i++) this.mapChr1k(i, bank * 8 + i);
  }

  // ---- CPU bus ($4020-$FFFF window) / CPU のバス（$4020〜$FFFF の窓） -----

  /** Returns -1 for "nothing here" → the bus substitutes open-bus data.
   *  「ここには何もない」なら-1 を返す → バスがオープンバスの値で置き換える。 */
  cpuRead(addr: number): number {
    if (addr >= 0x8000) {
      return this.prg[this.prgMap[(addr >> 13) & 3] | (addr & 0x1fff)];
    }
    if (addr >= 0x6000) {
      return this.prgRamEnabled ? this.prgRam[addr & 0x1fff] : -1;
    }
    return -1;
  }

  cpuWrite(addr: number, value: number): void {
    if (addr >= 0x8000) {
      this.writeRegister(addr, value);
    } else if (addr >= 0x6000 && this.prgRamEnabled) {
      this.prgRam[addr & 0x1fff] = value;
    }
  }

  /** $8000-$FFFF writes hit mapper registers, not ROM.
   *  $8000〜$FFFF への書き込みは、ROM ではなくマッパーのレジスタに届く。 */
  protected abstract writeRegister(addr: number, value: number): void;

  // ---- PPU bus / PPU のバス -----------------------------------------------

  ppuRead(addr: number): number {
    if (addr < 0x2000) {
      return this.chr[this.chrMap[addr >> 10] | (addr & 0x3ff)];
    }
    return this.ciram[this.ntIndex(addr)];
  }

  ppuWrite(addr: number, value: number): void {
    if (addr < 0x2000) {
      if (this.chrIsRam) this.chr[this.chrMap[addr >> 10] | (addr & 0x3ff)] = value;
    } else {
      this.ciram[this.ntIndex(addr)] = value;
    }
  }

  /** $2000-$3EFF → physical CIRAM offset via the active mirroring.
   *  $2000〜$3EFF → 現在のミラーリングに応じた、CIRAM 内の物理オフセット。 */
  private ntIndex(addr: number): number {
    const logical = (addr >> 10) & 3;
    return (NT_LAYOUT[this.mirror][logical] << 10) | (addr & 0x3ff);
  }

  // ---- signals / 信号 -----------------------------------------------------

  /** Level of the cart's IRQ output (used by MMC3 and similar mappers).
   *  カートリッジの IRQ 出力のレベル（MMC3 などが使う）。 */
  irqAsserted(): boolean {
    return false;
  }

  /**
   * The PPU calls this when pattern-table address line A12 rises after having
   * been low for several cycles ("filtered rise"). MMC3 clocks its scanline
   * counter with this signal; the other mappers ignore it.
   *
   * パターンテーブルのアドレス線 A12 が、数サイクルの間 Low だった後に
   * 立ち上がると、PPU がこれを呼ぶ（「フィルタを通った立ち上がり」）。MMC3 は
   * この信号で走査線カウンタを進める。ほかのマッパーは無視する。
   */
  notifyA12Rise(): void {}

  abstract reset(): void;

  // ---- savestates / ステートセーブ ----------------------------------------

  saveState(w: StateWriter): void {
    w.bytes(this.prgRam);
    w.bytes(this.ciram);
    if (this.chrIsRam) w.bytes(this.chr);
    w.u8(this.mirror);
    w.bool(this.prgRamEnabled);
    w.i32s(this.prgMap);
    w.i32s(this.chrMap);
  }

  loadState(r: StateReader): void {
    r.bytes(this.prgRam);
    r.bytes(this.ciram);
    if (this.chrIsRam) r.bytes(this.chr);
    this.mirror = r.u8();
    this.prgRamEnabled = r.bool();
    r.i32s(this.prgMap);
    r.i32s(this.chrMap);
  }
}
