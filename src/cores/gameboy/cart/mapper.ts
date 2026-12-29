/**
 * What all cartridges have in common.
 *
 * The console gives a cartridge two windows of its 64 KB:
 *
 *   $0000-$7FFF  ROM, 32 KB
 *   $A000-$BFFF  RAM on the cartridge, 8 KB, often with a battery for saves
 *
 * Nearly every game is bigger than that. So there is a chip on the board, a
 * "memory bank controller" (MBC), that decides which part of the ROM shows
 * up. Usually the lower half of the window stays on the first 16 KB, where a
 * game keeps what it always needs, and the upper half can be switched.
 *
 * How does a program talk to that chip? By writing to ROM. Writing there makes
 * no sense otherwise, so the MBC watches for it: the address says which of its
 * registers is meant, the value goes in. Mappers on the NES work the same way,
 * but only one thing is switched here. There is no separate bus for graphics.
 * Tiles are copied to video memory by the program.
 *
 * すべてのカートリッジに共通の部分。
 *
 * ゲーム機は、64 KB のアドレス空間のうち 2 つの窓をカートリッジに割り当てて
 * いる。
 *
 *   $0000〜$7FFF  ROM、32 KB
 *   $A000〜$BFFF  カートリッジの RAM、8 KB。セーブ用に電池が付いていることが
 *                 多い
 *
 * ほとんどのゲームは、これより大きい。そこで、基板に
 * 「メモリバンクコントローラー」（memory bank controller、MBC）というチップを載
 * せ、ROM のどの部分が見えるかを決めさせる。たいてい、窓の前半には最初の 16 KB
 * が固定されていて、ゲームは常に必要なものをそこに置く。後半は切り替えられる。
 *
 * プログラムは、このチップにどうやって指示を出すのか。ROM に書き込む。ROM への
 * 書き込みは、ほかに意味がない。MBC はそれを見張っていて、アドレスでどの
 * レジスタかを判断し、値を受け取る。NES のマッパーも同じ仕組みだが、こちらで
 * 切り替えるものは 1 つしかない。グラフィックス用のバスはなく、タイルは
 * プログラムが VRAM にコピーする。
 */

import type { StateReader, StateWriter } from "../../shared/serialize";
import type { GameBoyRom } from "./header";

/** The console's time in clocks of 4.19 MHz, the same in every speed. The
 *  cartridge itself never sees it, but a clock chip needs something to stand
 *  for its own crystal.
 *  ゲーム機の時刻。4.19 MHz のクロック単位で、CPU の速度が変わっても同じ。
 *  カートリッジ自身には見えないが、時計のチップには、自前の水晶振動子の代わりに
 *  なるものが必要。 */
export interface Clock {
  now: number;
}

/** The two halves of the ROM window are this big.
 *  ROM の窓の前半と後半は、それぞれこの大きさ。 */
export const ROM_BANK = 0x4000;
const RAM_BANK = 0x2000;

export class Mapper {
  protected readonly rom: Uint8Array;
  readonly ram: Uint8Array;

  /** Where in the ROM the two halves of its window begin. Worked out whenever
   *  a register changes, so that a read costs just an addition.
   *  窓の前半と後半が、ROM のどこから始まるか。レジスタが変わったときに計算して
   *  おくので、読み込みは足し算 1 回で済む。 */
  protected low = 0;
  protected high = ROM_BANK;
  /** The same for RAM. / RAM の同じもの。 */
  protected ramStart = 0;
  /** RAM answers only when it is switched on. That protects saves: while the
   *  console is being switched off, the CPU may do anything for a moment.
   *  RAM は、オンにしている間だけ応答する。セーブデータを守るため。電源が切れる
   *  瞬間、CPU は何をするかわからない。 */
  protected ramOn = false;

  /** Is the motor in the cartridge running?
   *  カートリッジのモーターが回っているか。 */
  rumble = false;

  constructor(rom: GameBoyRom, ramSize = rom.ramSize) {
    this.rom = rom.bytes;
    this.ram = new Uint8Array(ramSize);
  }

  /** Beginning of a bank. A bigger number than there are banks starts over,
   *  because the ROM simply isn't connected to the highest bits.
   *  バンクの先頭。存在しない大きな番号は、最初に戻って数える。ROM が上位の
   *  ビットにつながっていないため。 */
  protected romBank(bank: number): number {
    const banks = Math.max(2, Math.ceil(this.rom.length / ROM_BANK));
    const wired = 2 ** Math.ceil(Math.log2(banks));
    return (bank & (wired - 1)) * ROM_BANK;
  }

  protected ramBank(bank: number): number {
    const banks = Math.max(1, this.ram.length / RAM_BANK);
    return (bank & (banks - 1)) * RAM_BANK;
  }

  // ---- what the bus calls / バスから呼ばれるもの -----------------------------

  readRom(addr: number): number {
    // Beyond the end of the file nothing answers, and the lines float high.
    // ファイルの終わりより後ろは何も応答せず、配線は High のままになる。
    return this.rom[addr < ROM_BANK ? this.low + addr : this.high + addr - ROM_BANK] ?? 0xff;
  }

  /** A write to ROM: a message for the MBC. Without one, nothing happens.
   *  ROM への書き込み。MBC への指示になる。MBC がなければ何も起きない。 */
  writeRom(_addr: number, _value: number): void {}

  /** `addr` counts from $A000. / `addr` は $A000 から数える。 */
  readRam(addr: number): number {
    if (!this.ramOn || this.ram.length === 0) return 0xff;
    return this.ram[(this.ramStart + addr) % this.ram.length];
  }

  writeRam(addr: number, value: number): void {
    if (this.ramOn && this.ram.length) this.ram[(this.ramStart + addr) % this.ram.length] = value;
  }

  /** RAM as it is, also while it is switched off, for debuggers and cheats.
   *  RAM の中身。オフになっていても見える。デバッガとチート用。 */
  peekRam(addr: number): number {
    return this.ram.length ? this.ram[(this.ramStart + addr) % this.ram.length] : 0xff;
  }

  pokeRam(addr: number, value: number): void {
    if (this.ram.length) this.ram[(this.ramStart + addr) % this.ram.length] = value;
  }

  // ---- saves / セーブデータ ----------------------------------------------------

  /** What the battery keeps. / 電池で保持される内容。 */
  battery(): Uint8Array {
    return this.ram;
  }

  /** What time it really is, in seconds since 1970. Only a cartridge with a
   *  clock cares (mbc3.ts).
   *  実際の時刻。1970 年からの秒数。使うのは、時計のあるカートリッジだけ
   *  （mbc3.ts）。 */
  setWallClock(_now: number): void {}

  loadBattery(saved: Uint8Array): void {
    // Other emulators may put something behind the RAM.
    // ほかのエミュレーターは、RAM の後ろに何か付け足すことがある。
    if (saved.length >= this.ram.length) this.ram.set(saved.subarray(0, this.ram.length));
  }

  // ---- savestate / ステートセーブ ------------------------------------------------

  saveState(w: StateWriter): void {
    w.bytes(this.ram);
    w.u32(this.low);
    w.u32(this.high);
    w.u32(this.ramStart);
    w.bool(this.ramOn);
    w.bool(this.rumble);
  }

  loadState(r: StateReader): void {
    r.bytes(this.ram);
    this.low = r.u32();
    this.high = r.u32();
    this.ramStart = r.u32();
    this.ramOn = r.bool();
    this.rumble = r.bool();
  }
}
