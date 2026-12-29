/**
 * The chip with everything the console remembers when it's off: the time, and
 * 64 bytes of settings, called SRAM. A battery keeps it alive. The boot ROM
 * and a serial port for developers are reached through the same chip, so they
 * are here, too.
 *
 * SRAM, as games use it:
 *
 *   00  checksum of 0C-13, and the same of the inverted numbers
 *   0C  seconds to add to the clock (setting the time changes only this)
 *   10  picture position, 12 language (in Europe), 13 flags: 04 is stereo
 *   14  for each memory card slot: 12 bytes that identify the card in it
 *   3A  a checksum for each of these
 *
 * A command is 4 bytes: bit 31 says if it's to write, and the rest is an address,
 * times 64. What follows goes to that address and the ones after it.
 *
 *   20000000   the clock: seconds since 2000, 4 bytes
 *   20000100   SRAM, its first byte; 20000140 is the second, and so on
 *   20010000   the serial port: text for a developer's screen
 *
 * 電源が切れていても本体が覚えていることを、すべて持っているチップ。時刻と、
 * SRAM と呼ばれる 64 バイトの設定がある。電池で動き続ける。ブート ROM と開発者
 * 用のシリアルポートも同じチップを通して使うので、ここに含めている。
 *
 * ゲームから見た SRAM:
 *
 *   00  0C〜13 のチェックサムと、反転した数値による同じもの
 *   0C  時計に足す秒数（時刻を合わせると、ここだけが変わる）
 *   10  画面の位置、12 言語（欧州）、13 フラグ: 04 はステレオ
 *   14  メモリーカードのスロットごとに、中のカードを識別する 12 バイト
 *   3A  そのそれぞれのチェックサム
 *
 * コマンドは 4 バイト。ビット 31 は書き込みかどうかを示し、残りは 64 倍した
 * アドレス。その後に続くデータは、そのアドレスから順に入る。
 *
 *   20000000   時計: 2000 年からの秒数、4 バイト
 *   20000100   SRAM の最初のバイト。20000140 が 2 番目、以下同様
 *   20010000   シリアルポート: 開発者の画面に出す文字
 */

import type { Serializable, StateReader, StateWriter } from "../../shared/serialize";
import type { SerialDevice } from "./exi";

const CARD_IDS = 0x14;
export const CARD_ID_BYTES = 12;
const CARD_CHECKS = 0x3a;

/** Seconds from 2000 to the time when this machine is switched on, unless
 *  somebody sets it: always the same, as games use the clock for their random
 *  numbers, and tests have to be repeatable.
 *  2000 年から、この本体の電源を入れた時点までの秒数。ほかから設定されなけれ
 *  ば、いつも同じ値になる。ゲームは時計を乱数に使うので、テストの結果を毎回同じ
 *  にするため。 */
const TIME = 0x2a000000;

export class SettingsChip implements SerialDevice, Serializable {
  readonly sram = new Uint8Array(64);
  /** Counts up with each change, for whoever stores them.
   *  変更のたびに増える。設定を保存する側のためのもの。 */
  changes = 0;
  /** When it was switched on, in seconds since 2000, local time.
   *  電源を入れた時刻。2000 年からの秒数で、現地時間。 */
  time = TIME;
  /** What the program printed. / プログラムが出力した文字。 */
  onText: (text: string) => void = () => {};

  /** What it was asked for, and how far that has come.
   *  受け取ったコマンドと、その進み具合。 */
  private command = 0;
  private bytes = 0; //    of the command, 4 when it's complete / コマンドのバイト数、4 でそろう
  private position = 0; // bytes read or written since / その後に読み書きしたバイト数

  /** `seconds` since power on. / `seconds`: 電源投入からの秒数。 */
  constructor(private readonly seconds: () => number) {
    this.sram[0x13] = 0x2c; // stereo, and the first start is over / ステレオ、初回の起動は済んでいる
    // Without a valid checksum, a game would take all of this for garbage.
    // チェックサムが正しくないと、ゲームはこれをすべて壊れたデータとみなす。
    let sum = 0;
    let inverse = 0;
    for (let i = 0x0c; i < 0x14; i += 2) {
      const v = (this.sram[i] << 8) | this.sram[i + 1];
      sum += v;
      inverse += v ^ 0xffff;
    }
    const view = new DataView(this.sram.buffer);
    view.setUint16(0, sum);
    view.setUint16(2, inverse);
    for (const slot of [0, 1]) this.setCardId(slot, new Uint8Array(CARD_ID_BYTES));
  }

  /** Seconds between this clock and the time that the player has set.
   *  この時計と、プレイヤーが設定した時刻との差（秒）。 */
  get timeOffset(): number {
    return new DataView(this.sram.buffer).getInt32(0x0c);
  }

  /** Games refuse a card if this isn't what the card says about itself. On a
   *  real console, unlocking the card brings it here.
   *  カードが自分について答える値とこれが違うと、ゲームはカードを受け付けない。
   *  実機では、カードのロックを解除したときにここに入る。 */
  setCardId(slot: number, id: Uint8Array): void {
    this.sram.set(id, CARD_IDS + CARD_ID_BYTES * slot);
    this.sram[CARD_CHECKS + slot] = ~id.reduce((sum, b) => sum + b, 0);
  }

  select(): void {
    this.command = this.bytes = this.position = 0;
  }
  deselect(): void {}

  /** The first four bytes are the command: where, and if it's to write.
   *  最初の 4 バイトがコマンドで、場所と、書き込みかどうかを示す。 */
  put(b: number): void {
    if (this.bytes < 4) {
      this.command = ((this.command << 8) | b) >>> 0;
      this.bytes++;
      return;
    }
    const what = this.command & 0x7fffffff;
    if (what === 0x20010000) this.onText(String.fromCharCode(b));
    else if (isSram(what)) {
      const i = (((what - 0x20000100) >> 6) + this.position++) & 63;
      if (this.sram[i] !== b) this.changes++;
      this.sram[i] = b;
    }
  }

  /** The next byte of what the command asked for.
   *  コマンドで求められたデータの、次のバイト。 */
  get(): number {
    const what = this.command & 0x7fffffff;
    const i = this.position++;
    if (what === 0x20000000) return ((this.time + Math.floor(this.seconds())) >>> (24 - 8 * (i & 3))) & 255;
    if (isSram(what)) return this.sram[(((what - 0x20000100) >> 6) + i) & 63];
    return 0; // the serial port is always ready; there is no boot ROM
              // シリアルポートはいつも準備ができている。ブート ROM はない
  }

  saveState(w: StateWriter): void {
    w.bytes(this.sram);
    w.f64(this.time);
    for (const v of [this.command, this.bytes, this.position]) w.u32(v);
  }
  /** What changed the settings doesn't matter to whoever stores them, so this counts as
   *  a change, too.
   *  設定を保存する側にとって、何が設定を変えたかは関係ない。そこで、これも変更として
   *  数える。 */
  loadState(r: StateReader): void {
    r.bytes(this.sram);
    this.time = r.f64();
    this.command = r.u32();
    this.bytes = r.u32();
    this.position = r.u32();
    this.changes++;
  }
}

const isSram = (what: number): boolean => what >= 0x20000100 && what < 0x20001100;
