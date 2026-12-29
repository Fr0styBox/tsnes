/**
 * The cartridge: its ROM, and what it keeps saves in.
 *
 * The connector has only 24 lines to share between addresses and data. To read
 * from the ROM, the GBA first puts the address on them, and the cartridge
 * remembers it. Then the lines are free for the data, 16 bits at a time. After
 * each unit, the cartridge adds one to its address by itself, so a program that
 * reads on doesn't have to send a new one. That is why accesses "in sequence"
 * are so much faster than others.
 *
 * It can only count to the end of a block of 128 KB, though, because its counter
 * has 16 bits (and counts units of two bytes). So the GBA sends a new address at
 * the beginning of each block, even in the middle of a sequence.
 *
 * The counter is real, and there is a way to see it. When a DMA writes to the
 * cartridge and reads from it in turns, all of it counts as one sequence, and
 * the addresses that the DMA has in mind don't matter any more: it gets
 * whatever the counter points at. (Test ROM: hw-test's dma/burst-into-tears.)
 *
 * The first 192 bytes are a header: a jump to the program, Nintendo's logo,
 * which the BIOS compares with its own copy, and the title.
 *
 * カートリッジ。ROM と、セーブデータを保存する部品。
 *
 * コネクタには、アドレスとデータの両方に使う線が 24 本しかない。ROM を
 * 読むとき、GBA はまずアドレスを線に出し、カートリッジがそれを覚える。すると
 * 線が空くので、データを 16 ビットずつ送れる。カートリッジは 1 単位ごとに自分で
 * アドレスを 1 つ進めるため、続きを読むだけなら新しいアドレスを送る必要がない。
 * 「連続」アクセスがほかよりずっと速いのは、このため。
 *
 * ただし、数えられるのは 128 KB のブロックの終わりまで。カウンタが 16 ビット（2
 * バイト単位で数える）しかないためである。そこで GBA は、連続の途中でも、
 * ブロックの先頭では新しいアドレスを送る。
 *
 * このカウンタが実際にあることは、プログラムから確かめられる。DMA が
 * カートリッジへの書き込みと読み込みを交互に行うと、全体で 1 つの連続
 * アクセスになる。DMA 側のアドレスには意味がなくなり、カウンタが指している
 * 場所のデータが返ってくる。（テスト ROM: hw-test の dma/burst-into-tears）
 *
 * 最初の 192 バイトはヘッダーで、プログラムへのジャンプ、任天堂のロゴ（BIOS が
 * 自分の持つものと見比べる）、タイトルなどが入っている。
 */

import type { StateReader, StateWriter } from "../../shared/serialize";
import type { Timeline } from "../events";
import { EEPROM_SIZE, Eeprom, SMALL_EEPROM } from "./eeprom";
import { Flash } from "./flash";
import { CLOCK_MEMORY, Rtc } from "./rtc";
import { NO_CHIP, type SaveChip, Sram, SRAM_SIZE } from "./sram";

const MAX_ROM = 32 * 1024 * 1024;

/** How a cartridge keeps saves. / セーブデータの保存方法。 */
export type SaveType = "none" | "sram" | "flash64" | "flash128" | "eeprom";

export const SAVE_SIZE: Readonly<Record<SaveType, number>> = {
  none: 0,
  sram: SRAM_SIZE,
  flash64: 0x10000,
  flash128: 0x20000,
  eeprom: EEPROM_SIZE,
};

/**
 * The header says nothing about saves or the clock. But games use Nintendo's
 * library for them, and each part of it leaves its name and version in the ROM,
 * at an address that is a multiple of 4: "FLASH1M_V103", for example. (List:
 * GBATEK.)
 *
 * セーブや時計のことは、ヘッダーには書かれていない。しかし、ゲームは任天堂の
 * ライブラリを使っていて、その各部分が名前とバージョンを ROM に残している。
 * たとえば"FLASH1M_V103"。アドレスは 4 の倍数。（一覧は GBATEK による）
 */
const LIBRARIES: readonly [name: string, SaveType | "clock"][] = [
  ["EEPROM_V", "eeprom"],
  ["SRAM_V", "sram"],
  ["SRAM_F_V", "sram"],
  ["FLASH_V", "flash64"],
  ["FLASH512_V", "flash64"],
  ["FLASH1M_V", "flash128"],
  ["SIIRTC_V", "clock"],
];

/** What the ROM says it needs. If there are several kinds of memory, the first
 *  one counts.
 *  ROM が必要としている部品。メモリの種類が複数見つかれば、最初のものを
 *  選ぶ。 */
export function findLibraries(rom: Uint8Array): { saveType: SaveType; clock: boolean } {
  const words = new Int32Array(rom.buffer, rom.byteOffset, rom.length >>> 2);
  const starts = new Map<number, [name: string, SaveType | "clock"][]>();
  for (const library of LIBRARIES) {
    const start = [...library[0].slice(0, 4)].reduce((word, c, i) => word | (c.charCodeAt(0) << (8 * i)), 0);
    starts.set(start, [...(starts.get(start) ?? []), library]);
  }
  let saveType: SaveType = "none";
  let clock = false;
  for (let i = 0; i < words.length; i++) {
    const candidates = starts.get(words[i]);
    if (candidates === undefined) continue;
    for (const [name, meaning] of candidates) {
      if (String.fromCharCode(...rom.subarray(4 * i, 4 * i + name.length)) !== name) continue;
      if (meaning === "clock") clock = true;
      else if (saveType === "none") saveType = meaning;
    }
  }
  return { saveType, clock };
}

/** A ROM up to this size leaves the whole range above 0D000000 to the EEPROM. A
 *  larger one only the last 256 bytes.
 *  ROM がこのサイズ以下なら、0D000000 以降はすべて EEPROM のもの。大きい ROM
 *  では、最後の 256 バイトだけ。 */
const SMALL_ROM = 16 * 1024 * 1024;

export interface CartOptions {
  /** Instead of what is found in the ROM. / ROM から判断する代わりに使う。 */
  saveType?: SaveType;
}

export class Cart {
  readonly rom16: Uint16Array;
  readonly rom32: Int32Array;
  readonly title: string;
  /** Four letters. The last stands for the region.
   *  4 文字。最後の文字は地域を表す。 */
  readonly code: string;
  /** What was found in the ROM, and what is used. / ROM から判断したものと、実際に
   *  使うもの。 */
  readonly foundSaveType: SaveType;
  readonly saveType: SaveType;
  /** Everything that survives without power: the save, and for a clock, its
   *  16 bytes.
   *  電源がなくても残るものすべて。セーブデータと、時計があればその 16
   *  バイト。 */
  readonly battery: Uint8Array;
  /** On the lines for 0E000000. / 0E000000 の線につながっているもの。 */
  readonly save: SaveChip;
  // These two are on the ROM's lines. / この 2 つは ROM の線につながっている。
  private readonly eeprom: Eeprom | null;
  readonly rtc: Rtc | null;
  /** The counter: address of the unit that comes next in the sequence.
   *  カウンタ。連続アクセスで次に来る単位のアドレス。 */
  private counter = 0;

  constructor(image: Uint8Array, time: Timeline, options: CartOptions = {}) {
    if (image.length < 0xc0 || image.length > MAX_ROM) throw new Error("this isn't a GBA cartridge");
    // A copy, because the 32-bit view needs a length that is a multiple of 4.
    // コピーを作る。32 ビットで読むには、長さが 4 の
    // 倍数でなければならないため。
    const rom = new Uint8Array((image.length + 3) & ~3);
    rom.set(image);
    this.rom16 = new Uint16Array(rom.buffer);
    this.rom32 = new Int32Array(rom.buffer);
    this.title = text(rom.subarray(0xa0, 0xac));
    this.code = text(rom.subarray(0xac, 0xb0));

    const { saveType, clock } = findLibraries(rom);
    this.foundSaveType = saveType;
    this.saveType = options.saveType ?? saveType;
    const size = SAVE_SIZE[this.saveType];
    this.battery = new Uint8Array(size + (clock ? CLOCK_MEMORY : 0)).fill(0xff);
    const memory = this.battery.subarray(0, size);
    this.save = NO_CHIP;
    if (this.saveType === "sram") this.save = new Sram(memory);
    else if (this.saveType === "flash64" || this.saveType === "flash128") this.save = new Flash(memory);
    this.eeprom = this.saveType === "eeprom" ? new Eeprom(memory, time) : null;
    this.rtc = clock ? new Rtc(this.battery.subarray(size), time) : null;
  }

  /**
   * Put back what `battery` was in an earlier session, or a save from another
   * emulator. Theirs may be a little different: an EEPROM's may have only the 512
   * bytes of the small kind, and behind the save there may be 16 bytes for the
   * clock, or none. (Rtc finds out whether those are ours.)
   *
   * 以前のセッションでの `battery` の内容、またはほかのエミュレーターの
   * セーブデータを元に戻す。ほかのエミュレーターのものは、少し違うことがある。
   * EEPROM では小さいほうの 512 バイトだけのことがあり、また、後ろに時計のための
   * 16 バイトが付いていたり、いなかったりする。（それがこちらのものかどうかは、
   * Rtc が見分ける）
   */
  loadBattery(saved: Uint8Array): void {
    const size = SAVE_SIZE[this.saveType];
    const sizes = this.saveType === "eeprom" ? [SMALL_EEPROM, size] : [size];
    if (!sizes.some((n) => saved.length === n || saved.length === n + CLOCK_MEMORY)) return;
    if (saved.length < size) this.battery.set(saved.subarray(0, SMALL_EEPROM));
    else this.battery.set(saved.subarray(0, this.battery.length));
  }

  /** Does the EEPROM listen at this address? / EEPROM が応答するアドレスか。 */
  private isEeprom(address: number): boolean {
    if (address >>> 24 !== 0x0d) return false;
    return 2 * this.rom16.length <= SMALL_ROM || (address & 0x01ffff00) === 0x01ffff00;
  }

  /** For cheats: change a byte of the ROM. (It is our own copy.)
   *  チート用。ROM の 1 バイトを変える。（ここにあるのは自分用のコピー） */
  patch(address: number, value: number): void {
    const offset = address & 0x01ffffff;
    if (offset >= 2 * this.rom16.length) return;
    const shift = 8 * (offset & 1);
    this.rom16[offset >>> 1] = (this.rom16[offset >>> 1] & ~(0xff << shift)) | (value << shift);
  }

  /** What is at an address, without anybody noticing.
   *  誰にも気づかれずに、あるアドレスの中身を読む。 */
  peek16(address: number): number {
    const offset = address & 0x01ffffff;
    const i = offset >>> 1;
    // Nobody answers behind the end of the ROM. The lines still have the
    // address on them, which is counted in units of two bytes.
    // ROM の終わりより後ろでは、誰も答えない。線にはアドレスが残っていて、
    // それは 2 バイト単位で数えたもの。
    return i < this.rom16.length ? this.rom16[i] : i & 0xffff;
  }

  /** An instruction, or two halves of one. Always from the address it should
   *  be from, so there is no need to look at the counter.
   *  1 つの命令、または半分ずつ 2 つ。必ず本来のアドレスから読むので、
   *  カウンタを見る必要はない。 */
  fetch32(address: number): number {
    const i = (address & 0x01ffffff) >>> 2;
    if (i < this.rom32.length) return this.rom32[i];
    return this.peek16(address) | (this.peek16(address + 2) << 16);
  }

  /** `restart`: the access isn't in sequence, and the address is sent.
   *  `restart`: 連続アクセスではなく、アドレスを送る。 */
  read16(address: number, restart: boolean): number {
    if (restart) this.counter = address;
    let value = this.peek16(this.counter);
    if (this.eeprom !== null && this.isEeprom(address)) value = this.eeprom.read(restart);
    else if (this.rtc !== null) {
      const offset = this.counter & 0x01fffffe;
      if (Rtc.at(offset)) value = this.rtc.read(offset, value);
    }
    this.count();
    return value;
  }

  read32(address: number, restart: boolean): number {
    const low = this.read16(address, restart);
    return low | (this.read16(address + 2, false) << 16);
  }

  /** ROM can't be written to, but the counter doesn't know. And there may be other
   *  things on its lines.
   *  ROM には書き込めないが、カウンタはそのことを知らない。また、同じ線に
   *  ほかの部品がつながっていることもある。 */
  write16(address: number, value: number, restart: boolean): void {
    if (restart) this.counter = address;
    if (this.eeprom !== null && this.isEeprom(address)) this.eeprom.write(value, restart);
    else if (this.rtc !== null) {
      const offset = this.counter & 0x01fffffe;
      if (Rtc.at(offset)) this.rtc.write(offset, value);
    }
    this.count();
  }

  write32(address: number, value: number, restart: boolean): void {
    this.write16(address, value & 0xffff, restart);
    this.write16(address + 2, value >>> 16, false);
  }

  private count(): void {
    this.counter = (this.counter & ~0x1ffff) | ((this.counter + 2) & 0x1ffff);
  }

  saveState(w: StateWriter): void {
    w.u32(this.counter);
    w.u32(this.battery.length);
    w.bytes(this.battery);
    this.save.saveState?.(w);
    this.eeprom?.saveState(w);
    this.rtc?.saveState(w);
  }

  loadState(r: StateReader): void {
    this.counter = r.u32();
    if (r.u32() !== this.battery.length) throw new Error("this savestate was made with another kind of save memory");
    r.bytes(this.battery);
    this.save.loadState?.(r);
    this.eeprom?.loadState(r);
    this.rtc?.loadState(r);
  }
}

/** Is this file a GBA cartridge? One byte of the header is always 96h, and there
 *  is a checksum over the title and the rest.
 *  このファイルは GBA のカートリッジか。ヘッダーの 1 バイトは必ず 96h で、
 *  タイトルなどのチェックサムもある。 */
export function looksLikeGba(bytes: Uint8Array): boolean {
  if (bytes.length < 0xc0 || bytes[0xb2] !== 0x96) return false;
  let sum = 0x19;
  for (let i = 0xa0; i <= 0xbd; i++) sum += bytes[i];
  return (sum & 0xff) === 0;
}

function text(bytes: Uint8Array): string {
  return String.fromCharCode(...bytes).replace(/\0.*$/s, "").trim();
}
