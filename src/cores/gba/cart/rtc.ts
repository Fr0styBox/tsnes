/**
 * The clock in some cartridges, a Seiko S-3511A. It has its own battery and
 * keeps running while the console is off. In Pokémon Ruby and Sapphire, berries
 * grow by it, and the tide comes and goes.
 *
 * == Four pins ==
 *
 * The cartridge connector has no line for such things. So the ROM chip has four
 * extra pins, and three registers for them, right in the middle of its address
 * range:
 *
 *   080000C4  the pins themselves, bits 0-3
 *   080000C6  their directions: 1, the GBA sets the pin; 0, it listens
 *   080000C8  bit 0: the registers can be read. Otherwise the ROM is there
 *
 * == Three wires ==
 *
 * The clock is connected to three of them: 0 is SCK, 1 is SIO, 2 is CS. While CS
 * (chip select) is 1, the chip listens. Each time SCK goes from 0 to 1, a bit
 * passes over SIO, in whichever direction it is going at the moment. The game
 * makes SCK go up and down itself, by writing to the register. It is slow, but
 * it takes no more than three wires.
 *
 * First comes a command of 8 bits: 0 1 1 0, three bits for the register, and
 * whether to read (1). Then its bytes follow, each with the lowest bit first.
 * Numbers are in BCD, where 59 is stored as 59h, because the chip was made for
 * showing them on a display.
 *
 *   0  reset: 1 January 2000, 0:00
 *   1  status. Bit 6: 24 hours instead of 12. Bit 7: the battery was empty
 *   2  year, month, day, weekday, hour, minute, second
 *   3  hour, minute, second
 *
 * The chip can also wake the console at a certain time. That is missing here.
 *
 * == What time is it? ==
 *
 * The emulator has to be deterministic, so it may not look at a clock of the
 * computer. Instead it is told what time it is (`setTime`), and counts the
 * console's cycles from there. If nobody tells it, as in a movie, the console was
 * switched on at the beginning of the year 2000.
 *
 * If a game sets the clock, what we remember is how far it is from the right
 * time. That stays with the save, in 16 bytes behind it.
 *
 * 一部のカートリッジに入っている時計。セイコーの S-3511A。専用の電池があり、
 * 本体の電源を切っていても動き続ける。『ポケットモンスター ルビー・サファイア』
 * では、これに合わせてきのみが育ち、潮が満ち引きする。
 *
 * == 4 本のピン ==
 *
 * カートリッジのコネクタには、こういうもののための線がない。そこで ROM の
 * チップに 4 本のピンを追加し、そのレジスタ 3 つを ROM のアドレス範囲の中に
 * 置いてある。
 *
 *   080000C4  ピンの値。ビット 0-3
 *   080000C6  向き。1 なら GBA が値を出し、0 なら読む側になる
 *   080000C8  ビット 0: レジスタを読めるようにする。0 なら ROM が見える
 *
 * == 3 本の線 ==
 *
 * 時計は、そのうち 3 本につながっている。0 が SCK、1 が SIO、2 が CS。CS（チップ
 * セレクト）が 1 の間、チップは信号を受け付ける。SCK が 0 から 1 になるたびに、
 * SIO を 1 ビットが通る。どちら向きかは、そのときによる。SCK の上げ下げも、
 * ゲームがレジスタに書いて行う。遅いが、線は 3 本で済む。
 *
 * 最初に 8 ビットのコマンドが来る。0 1 1 0、レジスタを選ぶ 3 ビット、読むなら 1。
 * そのあとに中身のバイトが、それぞれ下位ビットから順に続く。数は、59 を 59h と
 * 表す BCD。もともと表示器に出すためのチップなので、この形になっている。
 *
 *   0  リセット: 2000 年 1 月 1 日 0:00
 *   1  ステータス。ビット 6: 12 時間制ではなく 24 時間制。ビット 7: 電池が
 *      切れていた
 *   2  年、月、日、曜日、時、分、秒
 *   3  時、分、秒
 *
 * 決まった時刻に本体を起こす機能もあるが、ここにはない。
 *
 * == いま何時か ==
 *
 * エミュレーターは決定的でなければならないので、コンピューターの時計を見ることは
 * できない。その代わり、時刻を教わり（`setTime`）、そこからは本体のサイクルを
 * 数える。ムービーのように誰も教えない場合は、2000 年の始まりに電源が入ったことに
 * なる。
 *
 * ゲームが時計を合わせたときは、正しい時刻との差を覚えておく。この差は、
 * セーブデータの後ろの 16 バイトに入れて、一緒に保存する。
 */

import type { StateReader, StateWriter } from "../../shared/serialize";
import type { Timeline } from "../events";

// The pins / ピン
const SCK = 1;
const SIO = 2;
const CS = 4;

const enum Register {
  Reset,
  Status,
  DateTime,
  Time,
}
/** How many bytes they have. / それぞれのバイト数。 */
const LENGTH = [0, 1, 7, 3, 0, 0, 0, 0];

const HOURS_24 = 0x40;
/** Bits of the status that can be written. The others are always 0.
 *  ステータスのうち、書き込めるビット。ほかは常に 0。 */
const STATUS_BITS = 0x6a;
const PM = 0x80;

const CYCLES_PER_SECOND = 2 ** 24;
const DAY = 24 * 60 * 60;
/** The year has two digits, so the clock starts again after 100 years.
 *  年は 2 桁なので、100 年で元に戻る。 */
const CENTURY = 36525 * DAY;
const MONTHS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
/** 1 January 2000 was a Saturday. Sunday is 0.
 *  2000 年 1 月 1 日は土曜日。日曜日を 0 とする。 */
const FIRST_WEEKDAY = 6;

/** What is stored with the save. / セーブデータと一緒に保存する内容。 */
export const CLOCK_MEMORY = 16;
const MARK = 0x43525354; // "TSRC"
const MARK_AT = 0;
const STATUS_AT = 4;
const WEEKDAY_AT = 5;
const DIFFERENCE_AT = 8;

const toBcd = (n: number) => (Math.floor(n / 10) << 4) | (n % 10);
const fromBcd = (n: number) => 10 * (n >>> 4) + (n & 0xf);
const daysInMonth = (year: number, month: number) => (month === 1 && year % 4 === 0 ? 29 : MONTHS[month]);

/** The clock itself: what time it is, and how to set it.
 *  時計そのもの。いまの時刻と、その合わせ方。 */
class Calendar {
  private readonly view: DataView;

  /** Seconds from the beginning of 2000 to the console's start.
   *  2000 年の始まりから、本体の起動までの秒数。 */
  start = 0;

  constructor(memory: Uint8Array, private readonly time: Timeline) {
    this.view = new DataView(memory.buffer, memory.byteOffset, CLOCK_MEMORY);
  }

  /** Nobody has used this memory yet, or the save is from another emulator.
   *  このメモリがまだ使われていないか、セーブデータがほかのエミュレーターの
   *  もの。 */
  private get unused(): boolean {
    return this.view.getUint32(MARK_AT, true) !== MARK;
  }

  private prepare(): void {
    if (!this.unused) return;
    for (let i = 0; i < CLOCK_MEMORY; i++) this.view.setUint8(i, 0);
    this.view.setUint32(MARK_AT, MARK, true);
    this.view.setUint8(STATUS_AT, HOURS_24);
  }

  get status(): number {
    return this.unused ? HOURS_24 : this.view.getUint8(STATUS_AT);
  }

  set status(value: number) {
    this.prepare();
    this.view.setUint8(STATUS_AT, value & STATUS_BITS);
  }

  /** What a clock would show that nobody has set.
   *  誰も合わせていない時計なら、こう表示する。 */
  get right(): number {
    return this.start + Math.floor(this.time.now / CYCLES_PER_SECOND);
  }

  /** The console doesn't run at exactly the right speed. But a clock that
   *  jumps back and forth by a second would be worse than one that is a second
   *  late.
   *  本体の動く速さは、正確に実際の時間どおりではない。それでも、1 秒ずつ
   *  前後に飛ぶ時計より、1 秒遅れた時計のほうがよい。 */
  setTime(now: number): void {
    if (Math.abs(now - this.right) >= 2) this.start += Math.floor(now) - this.right;
  }

  /** Seconds since the beginning of 2000, as this clock sees it.
   *  この時計での、2000 年の始まりからの秒数。 */
  private get seconds(): number {
    const seconds = this.right + (this.unused ? 0 : this.view.getFloat64(DIFFERENCE_AT, true));
    return ((seconds % CENTURY) + CENTURY) % CENTURY;
  }

  private set seconds(value: number) {
    this.prepare();
    this.view.setFloat64(DIFFERENCE_AT, value - this.right, true);
  }

  /** Year, month, day, weekday, hour, minute, second.
   *  年、月、日、曜日、時、分、秒。 */
  read(out: Uint8Array): void {
    const { seconds } = this;
    let day = Math.floor(seconds / DAY);
    const weekday = this.weekday(day);
    // Four years have 1461 days, and the first of them is the leap year.
    // 4 年は 1461 日で、その最初の年がうるう年。
    let year = 4 * Math.floor(day / 1461);
    day %= 1461;
    for (let length = 366; day >= length; length = 365) {
      day -= length;
      year++;
    }
    let month = 0;
    for (; day >= daysInMonth(year, month); month++) day -= daysInMonth(year, month);

    out[0] = toBcd(year);
    out[1] = toBcd(month + 1);
    out[2] = toBcd(day + 1);
    out[3] = weekday;
    const hour = Math.floor(seconds / 3600) % 24;
    out[4] = toBcd(this.status & HOURS_24 ? hour : hour % 12) | (hour >= 12 ? PM : 0);
    out[5] = toBcd(Math.floor(seconds / 60) % 60);
    out[6] = toBcd(seconds % 60);
  }

  writeDateTime(from: Uint8Array): void {
    const year = fromBcd(from[0]);
    let day = 365 * year + Math.floor((year + 3) / 4);
    const month = Math.min(fromBcd(from[1]), 12);
    for (let i = 0; i + 1 < month; i++) day += daysInMonth(year, i);
    day += Math.max(fromBcd(from[2]), 1) - 1;
    this.seconds = day * DAY + this.timeOfDay(from);
    // The chip doesn't know which weekday it is. It counts on from what it is told.
    // チップは、その日が何曜日かを知らない。教わった曜日から数えていくだけ。
    const shift = (from[3] - this.weekday(day) + 14) % 7;
    this.view.setUint8(WEEKDAY_AT, (this.view.getUint8(WEEKDAY_AT) + shift) % 7);
  }

  /** Only the last three of the seven. / 7 つのうち、最後の 3 つだけ。 */
  writeTime(from: Uint8Array): void {
    this.seconds = Math.floor(this.seconds / DAY) * DAY + this.timeOfDay(from);
  }

  private timeOfDay(from: Uint8Array): number {
    let hour = fromBcd(from[4] & 0x3f);
    if (!(this.status & HOURS_24) && from[4] & PM) hour += 12;
    return 3600 * hour + 60 * fromBcd(from[5] & 0x7f) + fromBcd(from[6] & 0x7f);
  }

  private weekday(day: number): number {
    return (FIRST_WEEKDAY + day + (this.unused ? 0 : this.view.getUint8(WEEKDAY_AT))) % 7;
  }

  reset(): void {
    this.status = 0;
    this.seconds = 0;
    this.view.setUint8(WEEKDAY_AT, 0);
  }
}

/** The bits before there is a command. / コマンドがそろうまでのビット数。 */
const COMMAND_BITS = 8;

/** The pins, and the clock behind them. / ピンと、その先にある時計。 */
export class Rtc {
  private readonly calendar: Calendar;

  // The registers in the ROM chip / ROM のチップにあるレジスタ
  private pins = 0;
  private directions = 0;
  private readable = false;

  /** The lines as the clock saw them last. / 時計が最後に見た線の状態。 */
  private lines = 0;
  /** What the clock puts on SIO. / 時計が SIO に出している値。 */
  private output = 0;
  /** Bits since CS went to 1. / CS が 1 になってからのビット数。 */
  private count = 0;
  /** Bits of the command, the first one highest.
   *  コマンドのビット。最初に来たものが最上位。 */
  private command = 0;
  /** Date and time. The status is in the first byte, the time in the last three.
   *  日付と時刻。ステータスは最初のバイト、時刻は最後の 3 バイトに入れる。 */
  private readonly bytes = new Uint8Array(7);

  constructor(memory: Uint8Array, time: Timeline) {
    this.calendar = new Calendar(memory, time);
  }

  /** What time it is, in seconds since the beginning of 2000.
   *  いまの時刻。2000 年の始まりからの秒数。 */
  setTime(now: number): void {
    this.calendar.setTime(now);
  }

  get now(): number {
    return this.calendar.right;
  }

  /** Is one of the three registers at this place in the ROM?
   *  ROM のこの場所は、3 つのレジスタのどれかか。 */
  static at(offset: number): boolean {
    return offset >= 0xc4 && offset < 0xca;
  }

  /** `rom`: what is there otherwise. / `rom`: 本来そこにある値。 */
  read(offset: number, rom: number): number {
    if (!this.readable) return rom;
    switch (offset) {
      case 0xc4: return (this.pins & this.directions) | (this.output & ~this.directions);
      case 0xc6: return this.directions;
      default: return 1;
    }
  }

  write(offset: number, value: number): void {
    switch (offset) {
      case 0xc4: this.pins = value & 0xf; break;
      case 0xc6: this.directions = value & 0xf; break;
      case 0xc8: this.readable = (value & 1) !== 0; return;
    }
    this.see(this.pins & this.directions);
  }

  /** The lines may have changed. / 線の状態が変わったかもしれない。 */
  private see(lines: number): void {
    const before = this.lines;
    this.lines = lines;
    if (!(lines & CS)) {
      this.output = 0;
      return;
    }
    if (!(before & CS)) {
      this.count = 0;
      this.command = 0;
      return;
    }
    const rises = (lines & ~before & SCK) !== 0;
    const falls = (before & ~lines & SCK) !== 0;
    if (this.count < COMMAND_BITS) {
      if (rises) this.receiveCommand((lines & SIO) >>> 1);
    } else if (this.reading) {
      // The clock changes the bit while SCK falls, so that it is steady when SCK
      // rises.
      // SCK が下がるときに次のビットに替える。上がるときには安定している。
      if (falls) this.send();
    } else if (rises) this.receive((lines & SIO) >>> 1);
  }

  private get reading(): boolean {
    return (this.command & 1) !== 0;
  }

  private get register(): Register {
    return (this.command >>> 1) & 7;
  }

  private receiveCommand(bit: number): void {
    this.command = (this.command << 1) | bit;
    if (++this.count < COMMAND_BITS) return;
    if (this.command >>> 4 !== 0b0110) {
      // Not for us. Wait until CS goes to 0. A command that has no bytes does
      // nothing more.
      // 自分宛てではない。CS が 0 になるまで待つ。中身のないコマンドなら、この
      // あと何も起きない。
      this.command = 0b01101111;
      return;
    }
    if (this.register === Register.Reset) this.calendar.reset();
    // All at once, so that the time doesn't change while it is being read
    // 読んでいる途中で時刻が変わらないように、まとめて取っておく
    if (this.register === Register.Status) this.bytes[0] = this.calendar.status;
    else this.calendar.read(this.bytes);
  }

  /** Where the bit is that comes next. The time is the end of the date and time.
   *  次のビットの場所。時刻は、日付と時刻の後ろの部分にあたる。 */
  private get place(): number {
    return this.count - COMMAND_BITS + (this.register === Register.Time ? 4 * 8 : 0);
  }

  private get finished(): boolean {
    return this.count - COMMAND_BITS >= 8 * LENGTH[this.register];
  }

  private send(): void {
    if (this.finished) return;
    const { place } = this;
    this.output = ((this.bytes[place >>> 3] >>> (place & 7)) & 1) << 1;
    this.count++;
  }

  private receive(bit: number): void {
    if (this.finished) return;
    const { place, bytes } = this;
    const mask = 1 << (place & 7);
    bytes[place >>> 3] = (bytes[place >>> 3] & ~mask) | (bit ? mask : 0);
    this.count++;
    if (!this.finished) return;
    switch (this.register) {
      case Register.Status: this.calendar.status = bytes[0]; break;
      case Register.DateTime: this.calendar.writeDateTime(bytes); break;
      case Register.Time: this.calendar.writeTime(bytes); break;
    }
  }

  saveState(w: StateWriter): void {
    w.f64(this.calendar.start);
    w.u8(this.pins);
    w.u8(this.directions);
    w.bool(this.readable);
    w.u8(this.lines);
    w.u8(this.output);
    w.u8(this.count);
    w.u8(this.command);
    w.bytes(this.bytes);
  }

  loadState(r: StateReader): void {
    this.calendar.start = r.f64();
    this.pins = r.u8();
    this.directions = r.u8();
    this.readable = r.bool();
    this.lines = r.u8();
    this.output = r.u8();
    this.count = r.u8();
    this.command = r.u8();
    r.bytes(this.bytes);
  }
}
