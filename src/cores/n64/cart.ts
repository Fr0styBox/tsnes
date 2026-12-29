/**
 * The cartridge, as the PI sees it: a 32-bit address space with the ROM in
 * one place and, on some cartridges, memory for saves in another.
 *
 *   0x08000000   SRAM or FlashRAM ("domain 2")
 *   0x10000000   ROM ("domain 1")
 *
 * The bus is 16 bits wide and carries address and data on the same wires, in
 * turn. The console sends an address once, and the cartridge counts up by
 * itself with every halfword that is read. That keeps cartridges down to a
 * few chips, and makes a single read slow but a long run bearable, which is
 * why games copy with DMA instead of reading directly.
 *
 * Which game has what: library.ts. EEPROM isn't here, it is on the serial bus
 * together with the controllers (pif.ts).
 *
 * PI から見たカートリッジ。32 ビットのアドレス空間で、ある場所には ROM が、
 * カートリッジによっては別の場所にセーブ用のメモリがある。
 *
 *   0x08000000   SRAM か FlashRAM（"domain 2"）
 *   0x10000000   ROM（"domain 1"）
 *
 * バスの幅は 16 ビットで、アドレスとデータを同じ線で交互に送る。本体がアドレス
 * を送るのは最初の 1 回だけ。その後は、ハーフワードが読まれるたびに、
 * カートリッジが自分でアドレスを進める。このおかげで、カートリッジは数個の
 * チップで済む。1 回だけの読み込みは遅いが、長く続けて読めばそれほどでもない。
 * ゲームが直接読まずに DMA でコピーするのは、そのためだ。
 *
 * どのゲームに何があるかは、library.ts にある。EEPROM はここにはない。
 * コントローラーと同じシリアルバスにつながっている（pif.ts）。
 */

import type { StateReader, StateWriter } from "../shared/serialize";
import type { SaveType } from "./library";
import type { N64Memory } from "./memory";

const SAVE_BASE = 0x08000000;
const ROM_BASE = 0x10000000;
/** CPU cycles in a millisecond. / 1 ミリ秒あたりの CPU サイクル数。 */
const MS = 93750;
/** How long a write by the CPU takes, in its cycles.
 *  CPU の書き込みにかかる時間（CPU サイクル）。 */
const WRITE_TIME = 200;

export class Cartridge {
  private readonly romView: DataView;
  private readonly saveView: DataView;
  private readonly flash: FlashRam | null;
  /** The game has written to the save memory. / ゲームがセーブ用のメモリに書き込んだ。 */
  dirty = false;
  /** What the CPU has sent, and when that will be done.
   *  CPU が送った値と、その書き込みが終わる時刻。 */
  private sent = 0;
  busyUntil = 0;

  /** `save`: the bytes of the SRAM or FlashRAM, empty if there is none.
   *  `save`: SRAM か FlashRAM の中身。どちらもなければ空。 */
  constructor(readonly rom: Uint8Array, type: SaveType, private readonly save: Uint8Array) {
    this.romView = new DataView(rom.buffer, rom.byteOffset, rom.byteLength);
    this.saveView = new DataView(save.buffer, save.byteOffset, save.byteLength);
    const flash = type === "flash" || type === "flashOld";
    this.flash = flash ? new FlashRam(save, type === "flashOld") : null;
  }

  /** `now`: the current cycle, because erasing FlashRAM takes a while.
   *  `start`: the address that was sent, if this is further along in a run.
   *  `now`: 現在のサイクル。FlashRAM の消去には時間がかかるので必要になる。
   *  `start`: 続けて読んでいる途中なら、最初に送られたアドレス。 */
  read16(addr: number, now: number, start = addr): number {
    if (addr >= ROM_BASE) {
      const at = addr - ROM_BASE;
      if (at + 1 < this.rom.length) return this.romView.getUint16(at);
    } else if (addr >= SAVE_BASE && this.save.length) {
      if (this.flash) return this.flash.read16(addr - SAVE_BASE, start - SAVE_BASE, now);
      const at = this.sramOffset(addr);
      if (at >= 0) return this.saveView.getUint16(at);
    }
    // Nobody answers, so the wires still hold what was sent last: the lower
    // half of the address. ("Open bus".)
    // 誰も応答しないので、線には最後に送られたもの、つまりアドレスの下位 16
    // ビットが残っている（オープンバス、open bus）。
    return addr & 0xffff;
  }

  /**
   * The CPU reads. If its last write is still on the way, it gets that back,
   * from whatever address: the wires are the same. (A Bug's Life counts on
   * it.) That ends the write.
   *
   * CPU による読み込み。直前の書き込みがまだ途中なら、アドレスに関係なく、書い
   * た値がそのまま返ってくる。同じ線を使っているからだ。（A Bug's Life はこれを
   * 前提にしている。）これで書き込みは終わる。
   */
  read32(addr: number, now: number): number {
    if (now < this.busyUntil) {
      this.busyUntil = 0;
      return this.sent;
    }
    const at = addr - ROM_BASE;
    if (at >= 0 && at + 3 < this.rom.length) return this.romView.getUint32(at);
    return ((this.read16(addr, now) << 16) | this.read16(addr + 2, now, addr)) >>> 0;
  }

  /** The CPU writes here to give FlashRAM its commands. It doesn't wait until
   *  a write is done, and another one before that gets lost.
   *  CPU がここに書き込むのは、FlashRAM にコマンドを送るため。CPU は書き込みが
   *  終わるのを待たない。終わる前に次の書き込みをすると、それは失われる。 */
  write32(addr: number, value: number, now: number): void {
    if (now < this.busyUntil) return;
    this.busyUntil = now + WRITE_TIME;
    this.sent = value;
    if (addr < SAVE_BASE || addr >= ROM_BASE) return;
    if (this.flash) {
      if (this.flash.write32(addr - SAVE_BASE, value, now)) this.dirty = true;
      return;
    }
    const at = this.sramOffset(addr);
    if (at < 0) return;
    this.saveView.setUint32(at, value);
    this.dirty = true;
  }

  /** SRAM chips hold 32KB. The one game with three has them 256KB apart.
   *  SRAM チップの容量は 32KB。3 個積んだゲームが 1 つだけあり、256KB 間隔で並
   *  んでいる。 */
  private sramOffset(addr: number): number {
    const at = (addr & 0x7ffe) + ((addr >>> 18) & 3) * 0x8000;
    return at + 3 < this.save.length ? at : -1;
  }

  /** DMA into RDRAM. / RDRAM への DMA。 */
  copyOut(mem: N64Memory, to: number, addr: number, length: number, now: number): void {
    const at = addr - ROM_BASE;
    if (at >= 0 && at + length <= this.rom.length) {
      mem.copyIn(to, this.romView, at, length);
      return;
    }
    for (let i = 0; i < length; i++) {
      const half = this.read16(addr + (i & ~1), now, addr);
      mem.u8[(to + i) ^ 3] = i & 1 ? half : half >> 8;
    }
  }

  /** DMA from RDRAM: writes a save, or FlashRAM's page buffer.
   *  RDRAM からの DMA。セーブか、FlashRAM のページバッファに書き込む。 */
  copyIn(mem: N64Memory, from: number, addr: number, length: number): void {
    if (addr < SAVE_BASE || addr >= ROM_BASE) return;
    for (let i = 0; i < length; i++) {
      const byte = mem.u8[(from + i) ^ 3];
      if (this.flash) {
        this.flash.writePage(addr - SAVE_BASE + i, byte);
      } else {
        const at = this.sramOffset(addr + i);
        if (at < 0) continue;
        this.save[at + ((addr + i) & 1)] = byte;
        this.dirty = true;
      }
    }
  }

  saveState(w: StateWriter): void {
    w.bytes(this.save);
    w.u32(this.sent);
    w.f64(this.busyUntil);
    this.flash?.saveState(w);
  }

  loadState(r: StateReader): void {
    r.bytes(this.save);
    this.sent = r.u32();
    this.busyUntil = r.f64();
    this.flash?.loadState(r);
    this.dirty = true; // what is stored is probably older / 保存してあるデータのほうが、おそらく古い
  }
}

/**
 * FlashRAM: 1024 pages of 128 bytes. Flash memory can be read like any other,
 * but writing can only turn ones into zeros. To get ones back, 16KB have to
 * be erased together, which takes most of a tenth of a second. Hence commands,
 * written to 0x08010000, and a mode for what reading from 0x08000000 gives:
 *
 *   F0  read the memory          E1  read who made the chip
 *   D2  read the status          B4  fill the page buffer
 *   4B  choose a sector to erase, or 3C the whole chip; then 78 to do it
 *   A5  write the page buffer to a page
 *
 * FlashRAM: 128 バイトのページが 1024 個ある。フラッシュメモリは、読むのはほか
 * のメモリと変わらないが、書き込みでは 1 を 0 にしかできない。1 に戻すには 16KB
 * をまとめて消去する必要があり、0.1 秒近くかかる。そのため、0x08010000 に
 * 書き込むコマンドと、0x08000000 を読むと何が返るかを決めるモードがある。
 *
 *   F0  メモリを読む             E1  チップのメーカーを読む
 *   D2  ステータスを読む         B4  ページバッファに書く
 *   4B  消去するセクタを選ぶ。3C ならチップ全体。その後、78 で消去する
 *   A5  ページバッファを 1 ページに書き込む
 */
const enum Mode { Memory, Id, Status, Page }
/** Status bits: program and erase are busy, or have succeeded.
 *  ステータスのビット。書き込み中か消去中か、それが成功したか。 */
const PROGRAMMING = 1;
const ERASING = 2;
const SUCCESS = 0x0c;
const READY = 0x80;
const SECTOR = 0x4000;

class FlashRam {
  private mode = Mode.Memory;
  /** What 78 would erase: a sector, all (-1) or nothing (-2).
   *  78 で消去する対象。セクタ、全体（-1）、なし（-2）のどれか。 */
  private toErase = -2;
  private readonly page = new Uint8Array(128).fill(0xff);
  private busy = 0;
  private busyUntil = 0;

  /**
   * `old`: the first chips are wired so that an address counts halfwords.
   * Games ask for the maker's code and then send the right addresses, but
   * some know only the kind that was around when they were made.
   *
   * `old`: 最初のころのチップは、アドレスがハーフワード単位になるように配線され
   * ている。ゲームはメーカーのコードを調べて、それに合ったアドレスを送る。
   * ただし、作られた当時にあった種類しか知らないゲームもある。
   */
  constructor(private readonly bytes: Uint8Array, private readonly old: boolean) {}

  read16(at: number, start: number, now: number): number {
    switch (this.mode) {
      case Mode.Status:
        return now < this.busyUntil ? this.busy | SUCCESS : SUCCESS | READY;
      case Mode.Id: // Macronix MX29L1100, or MX29L1101 / Macronix MX29L1100、または MX29L1101
        return [0x1111, 0x8001, 0x00c2, this.old ? 0x001e : 0x001d][((at - start) >> 1) & 3];
      case Mode.Page:
        return (this.page[at & 0x7e] << 8) | this.page[(at & 0x7e) + 1];
    }
    // From the start on the chip counts by itself, so only that is scaled.
    // 最初のアドレスから先は、チップが自分で数える。そのため、2 倍にするのは
    // 最初のアドレスだけ。
    const o = (this.old ? 2 * start + (at - start) : at) & 0x1fffe;
    return (this.bytes[o] << 8) | this.bytes[o + 1];
  }

  writePage(at: number, byte: number): void {
    if (this.mode === Mode.Page) this.page[at & 0x7f] = byte;
  }

  /** Returns true if the memory has changed. / メモリが変化したら true を返す。 */
  write32(at: number, value: number, now: number): boolean {
    if (at !== 0x10000 || now < this.busyUntil) return false;
    const { bytes, page } = this;
    switch (value >>> 24) {
      case 0xf0: this.mode = Mode.Memory; return false;
      case 0xe1: this.mode = Mode.Id; return false;
      case 0xd2: this.mode = Mode.Status; return false;
      case 0xb4: this.mode = Mode.Page; return false;
      case 0x3c: this.toErase = -1; return false;
      case 0x4b: this.toErase = ((value & 0x3ff) >> 7) * SECTOR; return false;
      case 0x78:
        if (this.toErase === -2) return false;
        if (this.toErase === -1) bytes.fill(0xff);
        else bytes.fill(0xff, this.toErase, this.toErase + SECTOR);
        this.toErase = -2;
        this.start(ERASING, now + 85 * MS);
        return true;
      case 0xa5: {
        const to = (value & 0x3ff) * 128;
        for (let i = 0; i < 128; i++) bytes[to + i] &= page[i];
        page.fill(0xff);
        this.start(PROGRAMMING, now + 3.5 * MS);
        return true;
      }
    }
    return false;
  }

  private start(what: number, until: number): void {
    this.mode = Mode.Status;
    this.busy = what;
    this.busyUntil = until;
  }

  saveState(w: StateWriter): void {
    w.u8(this.mode);
    w.f64(this.toErase);
    w.bytes(this.page);
    w.u8(this.busy);
    w.f64(this.busyUntil);
  }

  loadState(r: StateReader): void {
    this.mode = r.u8();
    this.toErase = r.f64();
    r.bytes(this.page);
    this.busy = r.u8();
    this.busyUntil = r.f64();
  }
}
