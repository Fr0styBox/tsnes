/**
 * EXI, the external interface: three serial channels, each for up to three
 * devices. Channel 0 has memory card slot A and a chip with the clock and the
 * settings (settings.ts); channel 1 has slot B. Of the other places, one had
 * the modem or network adapter, which don't exist here.
 *
 * A program selects a device, sends a command, and then reads or writes up to
 * 4 bytes at a time, or any number by DMA. The line has only one direction at
 * a time as far as programs are concerned, so a device knows by counting what
 * the next byte means.
 *
 * This file has the channels, which know nothing about what is said on them.
 * card.ts and settings.ts are the devices.
 *
 * EXI（外部インターフェース）。シリアルのチャンネルが 3 つあり、それぞれに最大
 * 3 台のデバイスをつなげる。チャンネル 0 には、メモリーカードのスロット A と、
 * 時計と設定を持つチップ（settings.ts）がある。チャンネル 1 にはスロット B が
 * ある。残りの場所の 1 つにはモデムやネットワークアダプタが入ったが、ここには
 * ない。
 *
 * プログラムは、デバイスを選択し、コマンドを送り、その後で一度に 4 バイトまで、
 * あるいは DMA で好きなバイト数を読み書きする。プログラムから見ると、データは
 * 一度に一方向にしか流れない。そのためデバイスは、バイト数を数えて、次のバイト
 * の意味を判断する。
 *
 * このファイルにあるのはチャンネルだけで、そこを流れるデータの意味は知らない。
 * デバイスは card.ts と settings.ts にある。
 */

import type { Serializable, StateReader, StateWriter } from "../../shared/serialize";
import { MemoryCard } from "./card";
import { cardId } from "../card-files";
import { CLOCK, type Device, Event, Irq, type Machine } from "./machine";
import { SettingsChip } from "./settings";

/** Something at the end of a serial line. / シリアル線の先につながったもの。 */
export interface SerialDevice {
  /** The program turns to it: a command follows.
   *  プログラムに選択された。次にコマンドが来る。 */
  select(): void;
  /** ... and away from it: the command is complete.
   *  選択が解除された。コマンドはここまで。 */
  deselect(): void;
  put(b: number): void;
  get(): number;
}

/** Registers, 5 words for each channel. / レジスタ。1 チャンネルにつき 5 ワード。 */
const STATUS = 0;
const ADDRESS = 1; // for DMA: where in RAM, and how many bytes / DMA 用: RAM の場所とバイト数
const LENGTH = 2;
const CONTROL = 3; // 1: start; 2: DMA; 4: write; bits 4 and 5: bytes - 1
                   // 1: 開始、2: DMA、4: 書き込み、ビット 4 と 5: バイト数 - 1
const DATA = 4; //    without DMA: up to 4 bytes, the first one on top / DMA なし: 最大 4 バイト、先頭が最上位

/** Status has "allowed" and, one bit higher, "has happened" for three
 *  interrupts: the device wants something, a transfer is done, a card was
 *  taken out.
 *  ステータスには、3 種類の割り込みについて「許可」のビットがあり、その 1 つ
 *  上のビットが「発生した」を表す。デバイスからの要求、転送の完了、カードが抜か
 *  れたことの 3 つ。 */
const ASKED = 0x2;
const DONE = 0x8;
const HAPPENED = 0x80a;
/** Which device is selected: a bit each.
 *  どのデバイスが選択されているか。1 台につき 1 ビット。 */
const SELECT = 0x380;
/** There is a card in the slot. / スロットにカードがある。 */
const PRESENT = 0x1000;

export class ExternalInterface implements Device, Serializable {
  readonly width = 4;
  private readonly regs = new Uint32Array(15);
  readonly settings: SettingsChip;
  /** In slot A and B. / スロット A と B。 */
  readonly cards: [MemoryCard | null, MemoryCard | null] = [null, null];
  /** When each channel's transfer and each card's work will be done.
   *  各チャンネルの転送と、各カードの処理が終わる時刻。 */
  private readonly transfers = [Infinity, Infinity, Infinity];
  private readonly works = [Infinity, Infinity];

  constructor(private readonly m: Machine) {
    this.settings = new SettingsChip(() => m.now / CLOCK);
    m.events.handle(Event.Exi, () => this.finish());
  }

  /** Put a card in, or take it out. Only while the console is off: there is
   *  no interrupt for it. `data` is used as it is, not copied.
   *  カードを挿す、または抜く。本体の電源が切れている間だけ。抜き差しを知らせる
   *  割り込みはない。`data` はコピーせずに、そのまま使う。 */
  insert(slot: 0 | 1, data: Uint8Array | null): void {
    this.place(slot, data);
    if (data) this.settings.setCardId(slot, cardId(data));
  }
  private place(slot: 0 | 1, data: Uint8Array | null): void {
    this.cards[slot] = data && new MemoryCard(data, (cycles) => {
      this.works[slot] = this.m.now + cycles;
      this.schedule();
    });
  }

  read(reg: number): number {
    const i = reg >> 2;
    const v = this.regs[i] ?? 0;
    return i % 5 === STATUS && this.cards[i / 5] ? v | PRESENT : v;
  }

  write(reg: number, v: number): void {
    const { regs } = this;
    const i = reg >> 2;
    if (i >= 15) return;
    const channel = Math.floor(i / 5);
    if (i % 5 === STATUS) {
      const before = regs[i];
      const last = this.selected(channel);
      // 27F5: all that can be written. "Has happened" is taken back by ones.
      // 27F5: 書き込めるビットのすべて。「発生した」は 1 を書くと消える。
      regs[i] = (v & 0x27f5) | (before & HAPPENED & ~v);
      if ((before ^ v) & SELECT) {
        last?.deselect();
        this.selected(channel)?.select();
      }
      this.update();
    } else {
      regs[i] = v;
      if (i % 5 === CONTROL && v & 1) this.start(channel);
    }
  }

  /** The device that is selected on this channel.
   *  このチャンネルで選択されているデバイス。 */
  private selected(channel: number): SerialDevice | null {
    const which = (this.regs[5 * channel + STATUS] & SELECT) >> 7;
    if (which === 1 && channel < 2) return this.cards[channel];
    return which === 2 && channel === 0 ? this.settings : null;
  }

  /** Bytes go one way or the other. With DMA, that takes as long as on the real
   *  line. Without, it's up to 4 bytes, which are done right away.
   *  バイトをどちらかの方向に送る。DMA なら、実機の線と同じだけ時間がかかる。
   *  DMA なしなら 4 バイトまでで、すぐに終わる。 */
  private start(channel: number): void {
    const at = 5 * channel;
    const { regs } = this;
    const device = this.selected(channel);
    const control = regs[at + CONTROL];
    const writing = (control >> 2) & 3;
    const dma = (control & 2) !== 0;
    const count = dma ? regs[at + LENGTH] : ((control >> 4) & 3) + 1;
    // With no device there, the line stays at 1.
    // デバイスがなければ、線は 1 のまま。
    const get = (): number => (device ? device.get() : 0xff);
    if (dma) {
      const { mem } = this.m;
      if (writing) for (const b of mem.load(regs[at + ADDRESS], count)) device?.put(b);
      else mem.store(regs[at + ADDRESS], Uint8Array.from({ length: count }, get));
      // The line's speed is 27/32 MHz, doubled up to 5 times: 576 cycles for
      // a bit, halved as often.
      // 線の速さは 27/32 MHz で、これを 5 回まで倍にできる。1 ビットに 576
      // サイクルかかり、速さを倍にするたびに半分になる。
      const speed = Math.min((regs[at + STATUS] >> 4) & 7, 5);
      this.transfers[channel] = this.m.now + ((8 * 576) >> speed) * count;
      this.schedule();
      return;
    }
    if (writing) {
      for (let i = 0; i < count; i++) device?.put((regs[at + DATA] >>> (24 - 8 * i)) & 255);
    } else {
      let v = 0;
      for (let i = 0; i < count; i++) v |= get() << (24 - 8 * i);
      regs[at + DATA] = v;
    }
    this.end(channel);
  }

  /** All channels and cards share one event: for whatever is done first.
   *  すべてのチャンネルとカードが、1 つのイベントを共有する。最初に終わるものの
   *  時刻に合わせる。 */
  private schedule(): void {
    this.m.events.at(Event.Exi, Math.min(...this.transfers, ...this.works));
  }

  /** Something is done, or several things at the same time.
   *  何かが終わった。同時にいくつか終わることもある。 */
  private finish(): void {
    const { now } = this.m;
    this.transfers.forEach((time, channel) => {
      if (time > now) return;
      this.transfers[channel] = Infinity;
      this.end(channel);
    });
    this.works.forEach((time, slot) => {
      if (time > now) return;
      this.works[slot] = Infinity;
      if (this.cards[slot]?.done()) this.regs[5 * slot + STATUS] |= ASKED;
    });
    this.update();
    this.schedule();
  }

  /** A transfer is over. / 転送が終わった。 */
  private end(channel: number): void {
    this.regs[5 * channel + CONTROL] &= ~1;
    this.regs[5 * channel + STATUS] |= DONE;
    this.update();
  }

  /** All three channels share an interrupt.
   *  3 つのチャンネルが 1 つの割り込みを共有する。 */
  private update(): void {
    let on = false;
    for (let c = 0; c < 3; c++) {
      const s = this.regs[5 * c + STATUS];
      on ||= (s & (s << 1) & HAPPENED) !== 0;
    }
    this.m.irq(Irq.Exi, on);
  }

  saveState(w: StateWriter): void {
    w.array(this.regs);
    for (const time of [...this.transfers, ...this.works]) w.f64(time);
    this.settings.saveState(w);
    for (const card of this.cards) {
      w.u32(card?.data.length ?? 0);
      card?.saveState(w);
    }
  }
  loadState(r: StateReader): void {
    r.array(this.regs);
    for (let i = 0; i < 3; i++) this.transfers[i] = r.f64();
    for (let i = 0; i < 2; i++) this.works[i] = r.f64();
    this.settings.loadState(r);
    for (const slot of [0, 1] as const) {
      // The state decides which cards there are.
      // どのカードが挿さっているかは、ステートのほうで決まる。
      const bytes = r.u32();
      if (bytes !== (this.cards[slot]?.data.length ?? 0)) this.place(slot, bytes ? new Uint8Array(bytes) : null);
      this.cards[slot]?.loadState(r);
    }
  }
}
