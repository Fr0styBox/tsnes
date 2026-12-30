/**
 * Saves in flash memory: 64 or 128 KB that need no battery. Pokémon uses the
 * larger one.
 *
 * Reading is as easy as with SRAM. Writing isn't, for two reasons.
 *
 * First, a bit can be turned from 1 to 0, but not back. That is only possible
 * for a whole sector of 4 KB at a time: "erasing" sets all its bits to 1. So a
 * game that wants to change one byte erases a sector, and writes all of it
 * again.
 *
 * Second, a program that has crashed must not destroy saves by accident. So the
 * chip only listens after a knock that nobody gives by chance: AAh to address
 * 5555h, 55h to 2AAAh, and then a command to 5555h.
 *
 *   90h        "Who are you?": addresses 0 and 1 give the maker and the model
 *   F0h        back to the data
 *   80h        erase. It takes another knock, and then
 *                10h to 5555h: everything, or 30h to a sector: that one
 *   A0h        the next byte written is stored
 *   B0h        the next byte is the number of the bank, for the 128 KB: the GBA
 *              has only 16 address lines here, and sees one half at a time
 *
 * A real chip needs a while for each of these, 20 microseconds for a byte and
 * much longer for a sector. Games look at the address until the new value is
 * there. With us, it is there at once. Every model takes a different time, so
 * there is no right number.
 *
 * フラッシュメモリによるセーブ。64 または 128 KB で、電池がいらない。
 * 『ポケットモンスター』は大きいほうを使う。
 *
 * 読むのは SRAM と同じく簡単だが、書くのは簡単ではない。理由は 2 つある。
 *
 * 1 つ目。ビットを 1 から 0 にはできるが、逆はできない。1 に戻すには、4 KB の
 * セクタをまるごと「消去」する必要があり、これで全ビットが 1 になる。1 バイト
 * だけ変えたい場合でも、ゲームはセクタを消去して、全部を書き直す。
 *
 * 2 つ目。暴走したプログラムが、誤ってセーブデータを壊してはならない。そこで、
 * 偶然には起こらない合図のあとでだけ書き込みを受け付ける。アドレス 5555h に
 * AAh、2AAAh に 55h を書き、それから 5555h にコマンドを書く。
 *
 *   90h        「あなたは誰？」。アドレス 0 と 1 から、メーカーと型番が読める
 *   F0h        データに戻る
 *   80h        消去。もう一度合図をして、そのあと
 *                5555h に 10h: 全体。セクタに 30h: そのセクタだけ
 *   A0h        次に書かれたバイトを記録する
 *   B0h        次のバイトがバンクの番号になる（128 KB 用）。ここにつながる
 *              アドレス線は 16 本しかなく、一度に見えるのは半分だけ
 *
 * 本物のチップでは、どれにも時間がかかる。1 バイトに 20 マイクロ秒、セクタなら
 * ずっと長い。ゲームは、新しい値が読めるようになるまで、そのアドレスを
 * 見続ける。ここではすぐに終わる。かかる時間は型番ごとに違うので、「正しい値」は
 * ない。
 */

import type { StateReader, StateWriter } from "../../shared/serialize";
import type { SaveChip } from "./sram";

const BANK = 0x10000;
const SECTOR = 0x1000;

const KNOCK_1 = 0x5555;
const KNOCK_2 = 0x2aaa;

const enum Command {
  EraseAll = 0x10,
  EraseSector = 0x30,
  Erase = 0x80,
  Identify = 0x90,
  Store = 0xa0,
  SelectBank = 0xb0,
  Data = 0xf0,
}

/** What the chip expects next. / チップが次に待っているもの。 */
const enum Expecting {
  Knock1,
  Knock2,
  Command,
  Byte,
  Bank,
}

export class Flash implements SaveChip {
  private expecting = Expecting.Knock1;
  /** 80h was the last command. / 直前のコマンドが 80h だった。 */
  private erasing = false;
  private identifying = false;
  private bank = 0;
  /** Maker and model. Games know a list of them. Panasonic's 64 KB, and
   *  Macronix's 128 KB.
   *  メーカーと型番。ゲームは、その一覧を持っている。64 KB はパナソニック、128
   *  KB は Macronix のもの。 */
  private readonly identity: readonly [number, number];

  constructor(private readonly data: Uint8Array) {
    this.identity = data.length > BANK ? [0xc2, 0x09] : [0x32, 0x1b];
  }

  read(address: number): number {
    address &= BANK - 1;
    if (this.identifying && address < 2) return this.identity[address];
    return this.data[this.bank + address];
  }

  write(address: number, value: number): void {
    address &= BANK - 1;
    const { expecting } = this;
    this.expecting = Expecting.Knock1;
    switch (expecting) {
      case Expecting.Knock1:
        if (address === KNOCK_1 && value === 0xaa) this.expecting = Expecting.Knock2;
        else if (value === Command.Data) this.reset();
        break;
      case Expecting.Knock2:
        if (address === KNOCK_2 && value === 0x55) this.expecting = Expecting.Command;
        break;
      case Expecting.Command: this.command(address, value); break;
      case Expecting.Byte:
        // Only from 1 to 0 / 1 から 0 への変更だけ
        this.data[this.bank + address] &= value;
        break;
      case Expecting.Bank:
        if (address === 0) this.bank = (value * BANK) & (this.data.length - 1);
        break;
    }
  }

  private command(address: number, value: number): void {
    const { erasing } = this;
    this.erasing = false;
    if (erasing) {
      if (value === Command.EraseAll && address === KNOCK_1) this.data.fill(0xff);
      else if (value === Command.EraseSector) {
        const sector = this.bank + (address & ~(SECTOR - 1));
        this.data.fill(0xff, sector, sector + SECTOR);
      }
      return;
    }
    if (address !== KNOCK_1) return;
    switch (value) {
      case Command.Identify: this.identifying = true; break;
      case Command.Data: this.reset(); break;
      case Command.Erase: this.erasing = true; break;
      case Command.Store: this.expecting = Expecting.Byte; break;
      case Command.SelectBank: this.expecting = Expecting.Bank; break;
    }
  }

  private reset(): void {
    this.identifying = false;
    this.erasing = false;
  }

  saveState(w: StateWriter): void {
    w.u8(this.expecting);
    w.bool(this.erasing);
    w.bool(this.identifying);
    w.u32(this.bank);
  }

  loadState(r: StateReader): void {
    this.expecting = r.u8();
    this.erasing = r.bool();
    this.identifying = r.bool();
    this.bank = r.u32();
  }
}
