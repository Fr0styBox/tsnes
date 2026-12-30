/**
 * DMA: four channels that copy memory without the CPU.
 *
 * A copying loop on the CPU spends most of its time fetching its own
 * instructions. A DMA channel gets a source, a destination and a count, and
 * then does nothing but read and write. There is only one bus, though, so the
 * CPU has to stand still in the meantime. (The exception is in bus.ts, at
 * `idle`.)
 *
 *   DMAxSAD, DMAxDAD   source and destination
 *   DMAxCNT_L          how many units of 16 or 32 bits. 0 means the maximum.
 *   DMAxCNT_H          bits 5-6   destination: 0 up, 1 down, 2 stay, 3 up, and
 *                                 back to the start for each repetition
 *                      bits 7-8   source: 0 up, 1 down, 2 stay
 *                      bit  9     repeat: stay ready for the next start signal
 *                      bit  10    units of 32 bits instead of 16
 *                      bits 12-13 when to start, see below
 *                      bit  14    interrupt when finished
 *                      bit  15    on
 *
 * == When it starts ==
 *
 *   0  at once
 *   1  when the picture is finished (V-blank): time to change what is on screen
 *   2  after each line of the picture (H-blank). With "repeat", this can
 *      give every line different scroll positions or colors: wavy water,
 *      gradients, the curved ground of racing games.
 *   3  special. Channels 1 and 2: the sound wants more samples. Channel 3: once
 *      per line, to capture pictures from the cartridge.
 *
 * Channel 0 has the highest priority. If it wants to start while another one is
 * working, that one pauses, and continues afterwards.
 *
 * == Registers behind the registers ==
 *
 * A channel works with copies of source, destination and count, made in the
 * moment it is switched on. The program can't see these copies. It can already
 * write new addresses for the next transfer while one is under way.
 *
 * DMA。CPU を使わずにメモリをコピーする 4 つのチャンネル。
 *
 * CPU でコピーのループを回すと、時間の大半は自分の命令を読むことに費やされる。
 * DMA チャンネルは、転送元、転送先、個数を受け取ったら、あとは読んで
 * 書くことしかしない。ただし、バスは 1 つしかないので、その間 CPU は
 * 止まっている。（例外については bus.ts の `idle` を参照）
 *
 *   DMAxSAD, DMAxDAD   転送元と転送先
 *   DMAxCNT_L          16 または 32 ビット単位の個数。0 は最大値を表す。
 *   DMAxCNT_H          ビット 5〜6   転送先: 0 増える、1 減る、2 そのまま、
 *                                    3 増え、繰り返すたびに最初へ戻る
 *                      ビット 7〜8   転送元: 0 増える、1 減る、2 そのまま
 *                      ビット 9      繰り返し: 次の開始の合図を待つ
 *                      ビット 10     16 ビットではなく 32 ビット単位
 *                      ビット 12〜13 いつ始めるか（下を参照）
 *                      ビット 14     終わったら割り込み
 *                      ビット 15     オン
 *
 * == いつ始まるか ==
 *
 *   0  すぐに
 *   1  画面を描き終えたとき（VBlank）。画面の内容を変えるのによい時間
 *   2  走査線を 1 本描くごとに（HBlank）。「繰り返し」と組み合わせると、ライン
 *      ごとにスクロール位置や色を変えられる。揺れる水面、グラデーション、
 *      レースゲームの丸い地面などに使う。
 *   3  特別。チャンネル 1 と 2 は、音声が次のサンプルを求めたとき。チャンネル
 *      3 は 1 ラインに 1 回で、カートリッジの映像を取り込むためのもの。
 *
 * 優先順位はチャンネル 0 が最も高い。別のチャンネルの転送中に 0 が始まると、
 * そちらは一時停止し、あとで続きをする。
 *
 * == レジスタの裏のレジスタ ==
 *
 * チャンネルは、オンになった瞬間に転送元、転送先、個数のコピーを作り、それで
 * 働く。コピーはプログラムから見えない。そのため、転送中でも、次の転送の
 * アドレスを書いておける。
 */

import type { StateReader, StateWriter } from "../shared/serialize";
import { Access } from "./cpu/arm7tdmi";
import { Event, type Timeline } from "./events";
import { type Interrupts, Irq } from "./irq";

/** When a channel starts: bits 12-13.
 *  チャンネルがいつ始まるか（ビット 12〜13）。 */
export const enum Start {
  Now = 0,
  VBlank = 1,
  HBlank = 2,
  Special = 3,
}

const REPEAT = 0x0200;
const WORDS = 0x0400;
const INTERRUPT = 0x4000;
const ON = 0x8000;

/** Cycles between the signal to start and the moment the channel asks for the
 *  bus.
 *  開始の合図から、チャンネルがバスを要求するまでのサイクル数。 */
const START_DELAY = 2;
/** The signal for capturing comes this much later than the line. (Test ROM:
 *  hw-test's ppu/status-irq-dma.)
 *  映像の取り込みの合図は、走査線の始まりよりこれだけ遅れる。（テスト ROM:
 *  hw-test の ppu/status-irq-dma） */
const CAPTURE_DELAY = 3;
/** And the signal from the sound comes this much later than the timer's overflow,
 *  which has to pass through the sound chip first. (Test ROMs: alyosha's
 *  fifo_dma/fifo_2 to fifo_6.)
 *  音声からの合図は、タイマーのオーバーフローよりこれだけ遅れる。先に音声の回路を
 *  通るため。（テスト ROM: alyosha の fifo_dma/fifo_2〜fifo_6） */
const SOUND_DELAY = 1;

/** What DMA needs from the bus: accesses that take their usual time.
 *  DMA がバスに求めるもの。普段どおりの時間がかかるアクセス。 */
export interface BusDma {
  load32(address: number, access: Access): number;
  load16(address: number, access: Access): number;
  store32(address: number, value: number, access: Access): void;
  store16(address: number, value: number, access: Access): void;
  /** The 32 data lines, with whatever was last on them.
   *  32 本のデータ線と、最後に乗っていたもの。 */
  dataLines: number;
}

class Channel {
  // What the program wrote. / プログラムが書いた値。
  source = 0;
  destination = 0;
  count = 0;
  control = 0;

  // The copies it works with. / 転送で使うコピー。
  from = 0;
  to = 0;
  left = 0;
  /** What was read last. If the next read fails, this is written again.
   *  最後に読んだ値。次の読み込みに失敗すると、これがもう一度書かれる。 */
  latch = 0;
  /** Has it used the cartridge since it got the bus? If so, the next access
   *  there continues where the last one was.
   *  バスを受け取ってから、カートリッジを使ったか。使っていれば、次の
   *  アクセスは前回の続きになる。 */
  inSequence = false;

  constructor(readonly index: number) {}

  get start(): Start {
    return (this.control >>> 12) & 3;
  }

  /** The largest count, plus one: channel 3 can do four times as many.
   *  最大の個数に 1 を足したもの。チャンネル 3 は 4 倍まで転送できる。 */
  get maximum(): number {
    return this.index === 3 ? 0x10000 : 0x4000;
  }

  /** Channels 1 and 2 waiting for the sound are a special case: always four
   *  units of 32 bits, always to the same address.
   *  音声を待つチャンネル 1 と 2 は特別。いつも 32 ビットを 4 個、同じ
   *  アドレスに書く。 */
  get feedsSound(): boolean {
    return this.start === Start.Special && (this.index === 1 || this.index === 2);
  }

  reloadCount(): void {
    this.left = this.feedsSound ? 4 : this.count & (this.maximum - 1) || this.maximum;
  }
}

export class Dma {
  private readonly channels = [new Channel(0), new Channel(1), new Channel(2), new Channel(3)];
  /** Channels that want the bus now, a bit for each. The bus looks at this
   *  before every access of the CPU.
   *  今バスを求めているチャンネル。1 つにつき 1 ビット。バスは、CPU の
   *  アクセスのたびにここを見る。 */
  ready = 0;
  /** Channel 3 is copying line by line.
   *  チャンネル 3 が走査線ごとのコピーをしている。 */
  private capturing = false;
  private bus!: BusDma;

  constructor(private readonly time: Timeline, private readonly irq: Interrupts) {
    for (let i = 0; i < 4; i++) time.on(Event.DmaStart0 + i, () => void (this.ready |= 1 << i));
  }

  connect(bus: BusDma): void {
    this.bus = bus;
  }

  // ---- starting / 開始 -------------------------------------------------------------

  /** Something happened that channels may be waiting for: V-blank or H-blank.
   *  チャンネルが待っていたかもしれない出来事: VBlank か HBlank。 */
  signal(start: Start): void {
    for (const channel of this.channels) {
      if (channel.control & ON && channel.start === start) this.begin(channel);
    }
  }

  /** One of the two sound buffers is half empty. `address` is where it is
   *  filled, and tells which channel is meant.
   *  2 つの音声バッファのどちらかが、半分空いた。`address` は書き込む先で、
   *  どのチャンネルのことかもこれでわかる。 */
  signalSound(address: number): void {
    for (let i = 1; i <= 2; i++) {
      const channel = this.channels[i];
      if (channel.control & ON && channel.feedsSound && channel.to === address) this.begin(channel, SOUND_DELAY);
    }
  }

  /** A line of the picture begins, for channel 3's special mode: it copies
   *  during lines 2 to 161, and switches itself off after that. If it is switched
   *  on in the middle of a picture, it waits for the next one. (Test ROM:
   *  hw-test's ppu/status-irq-dma.)
   *  チャンネル 3 の特別なモードのための、走査線の始まり。走査線 2〜161 で
   *  コピーし、終わると自分でオフになる。画面の途中でオンにされた場合は、
   *  次の画面を待つ。（テスト ROM: hw-test の ppu/status-irq-dma） */
  signalLine(line: number): void {
    const channel = this.channels[3];
    const on = (channel.control & ON) !== 0 && channel.start === Start.Special;
    if (line === 2) this.capturing = on;
    if (!this.capturing) return;
    if (line === 162) {
      this.capturing = false;
      if (on) channel.control &= ~ON;
    } else if (on) {
      this.begin(channel, CAPTURE_DELAY);
    }
  }

  private begin(channel: Channel, delay = 0): void {
    this.time.schedule(Event.DmaStart0 + channel.index, this.time.now + delay + START_DELAY);
  }

  // ---- copying / コピー ------------------------------------------------------------

  /** Copy until no channel wants the bus any more. The caller has made sure
   *  that nobody else is using it.
   *  バスを求めるチャンネルがなくなるまでコピーする。ほかに誰もバスを
   *  使っていないことは、呼び出し側が確かめてある。 */
  run(): void {
    // Taking over the bus and giving it back cost a cycle each.
    // バスを受け取るときと返すときに、1 サイクルずつかかる。
    this.time.advance(1);
    let last = -1;
    while (this.ready !== 0) {
      // The lowest bit that is set. This can change after every unit: an event
      // during the copying may have started a channel that is more important.
      // 立っているビットのうち最下位のもの。1 単位ごとに変わりうる。コピー中の
      // イベントで、より優先順位の高いチャンネルが始まることがあるため。
      const i = 31 - Math.clz32(this.ready & -this.ready);
      const channel = this.channels[i];
      if (i !== last) channel.inSequence = false;
      last = i;
      this.copyUnit(channel);
      if (--channel.left === 0) this.finish(channel);
    }
    this.time.advance(1);
  }

  private copyUnit(channel: Channel): void {
    const { bus } = this;
    const words = (channel.control & WORDS) !== 0 || channel.feedsSound;
    const size = words ? 4 : 2;
    const { from, to } = channel;

    // Below 02000000 is the BIOS, which DMA can't read at all. Such a read
    // takes its time, but nothing arrives. (Test ROM: hw-test's dma/latch.)
    // 02000000 より下は BIOS で、DMA からは読めない。読む時間はかかるが、何も
    // 届かない。（テスト ROM: hw-test の dma/latch）
    if (from >= 0x02000000) {
      const access = accessTo(channel, from, size);
      if (words) {
        channel.latch = bus.load32(from & ~3, access);
      } else {
        // On 32 lines, a 16-bit value is there twice.
        // 32 本の線では、16 ビットの値が 2 つ並ぶ。
        const half = bus.load16(from & ~1, access) & 0xffff;
        channel.latch = half | (half << 16);
      }
    } else {
      this.time.advance(1);
    }

    const access = accessTo(channel, to, size);
    if (words) bus.store32(to & ~3, channel.latch, access);
    else bus.store16(to & ~1, to & 2 ? channel.latch >>> 16 : channel.latch & 0xffff, access);
    // It stays on the lines for a while. (Test ROMs: alyosha's Bus/DMA_*.)
    // しばらく線に残る。（テスト ROM: alyosha の Bus/DMA_*）
    bus.dataLines = channel.latch;

    // (The cartridge counts up by itself, whatever the program asked for. But
    // it only listens to these addresses when a sequence begins.)
    // （カートリッジは、プログラムが何を指定しても自分で数え上げる。ただし、
    // アドレスを受け取るのは連続アクセスの始まりだけ）
    channel.from = step(from, (channel.control >>> 7) & 3, size);
    channel.to = channel.feedsSound ? to : step(to, (channel.control >>> 5) & 3, size);
  }

  private finish(channel: Channel): void {
    this.ready &= ~(1 << channel.index);
    if (channel.control & REPEAT && channel.start !== Start.Now) {
      channel.reloadCount();
      if (((channel.control >>> 5) & 3) === 3) channel.to = channel.destination;
    } else {
      channel.control &= ~ON;
    }
    if (channel.control & INTERRUPT) this.irq.request(Irq.Dma + channel.index);
  }

  // ---- registers / レジスタ --------------------------------------------------------

  /** Only the control registers can be read. / 読めるのは制御レジスタだけ。 */
  read(address: number): number {
    const { index, register } = locate(address);
    if (register === 10) return this.channels[index].control;
    return register === 8 ? 0 : -1;
  }

  write(address: number, value: number, mask: number): void {
    const { index, register } = locate(address);
    const channel = this.channels[index];
    switch (register) {
      // Not all channels can reach the cartridge, so some lack address bits.
      // すべてのチャンネルがカートリッジに届くわけではない。届かないものは、
      // アドレスのビットがいくつか足りない。
      case 0: channel.source = (channel.source & ~mask) | (value & mask); break;
      case 2: channel.source = high(channel.source, value, mask) & (index === 0 ? 0x07ffffff : 0x0fffffff); break;
      case 4: channel.destination = (channel.destination & ~mask) | (value & mask); break;
      case 6: channel.destination = high(channel.destination, value, mask) & (index === 3 ? 0x0fffffff : 0x07ffffff); break;
      case 8: channel.count = (channel.count & ~mask) | (value & mask); break;
      case 10: this.writeControl(channel, (channel.control & ~mask) | (value & mask)); break;
    }
  }

  private writeControl(channel: Channel, value: number): void {
    const wasOn = channel.control & ON;
    channel.control = value & (channel.index === 3 ? 0xffe0 : 0xf7e0);
    if (!(value & ON)) {
      this.time.cancel(Event.DmaStart0 + channel.index);
      this.ready &= ~(1 << channel.index);
    } else if (!wasOn) {
      channel.from = channel.source;
      channel.to = channel.destination;
      channel.reloadCount();
      if (channel.start === Start.Now) this.begin(channel);
    }
  }

  // ---- savestates / ステートセーブ -------------------------------------------------

  saveState(w: StateWriter): void {
    w.u8(this.ready);
    w.bool(this.capturing);
    for (const c of this.channels) {
      w.u32(c.source);
      w.u32(c.destination);
      w.u16(c.count);
      w.u16(c.control);
      w.u32(c.from);
      w.u32(c.to);
      w.u32(c.left);
      w.i32(c.latch);
      w.bool(c.inSequence);
    }
  }

  loadState(r: StateReader): void {
    this.ready = r.u8();
    this.capturing = r.bool();
    for (const c of this.channels) {
      c.source = r.u32();
      c.destination = r.u32();
      c.count = r.u16();
      c.control = r.u16();
      c.from = r.u32();
      c.to = r.u32();
      c.left = r.u32();
      c.latch = r.i32();
      c.inSequence = r.bool();
    }
  }
}

/** Twelve bytes of registers for each channel, starting at 0B0h.
 *  チャンネルごとに 12 バイトのレジスタがあり、0B0h から始まる。 */
function locate(address: number): { index: number; register: number } {
  const offset = address - 0xb0;
  const index = Math.floor(offset / 12);
  return { index, register: offset - index * 12 };
}

/** Replace the upper 16 bits. / 上位 16 ビットを置き換える。 */
function high(old: number, value: number, mask: number): number {
  return (old & ~(mask << 16)) | ((value & mask) << 16);
}

/**
 * Reads and writes take turns, but the cartridge only sees its own: from the
 * second one on, they are in sequence for it. Except after the end of a block of
 * 128 KB (see cart/cart.ts). Whether that is reached is decided by the
 * channel's address, even if it counts down or stays where it is.
 * (Test ROMs: hw-test's bus/128kb-boundary, alyosha's DMA/DMA_ROM_Fixed.)
 *
 * 読み込みと書き込みは交互に行われるが、カートリッジから見えるのは自分への
 * アクセスだけ。そのため、2 回目からは連続アクセスになる。例外は 128 KB の
 * ブロックを越えたあと（cart/cart.ts を参照）。越えたかどうかは、チャンネルの
 * アドレスで決まる。アドレスが減っていく場合や、動かない場合も同じ。（テスト
 * ROM: hw-test の bus/128kb-boundary、alyosha の DMA/DMA_ROM_Fixed）
 */
function accessTo(channel: Channel, address: number, size: number): Access {
  if (!isCartridge(address)) return Access.NonSequential;
  const access = channel.inSequence ? Access.Sequential : Access.NonSequential;
  channel.inSequence = (address + size) % 0x20000 !== 0;
  return access;
}

function isCartridge(address: number): boolean {
  return address >= 0x08000000 && address < 0x0e000000;
}

/** The address of the next unit. `mode`: 0 and 3 up, 1 down, 2 stay. There are 28
 *  bits, and after the highest address comes 0.
 *  次の単位のアドレス。`mode` は、0 と 3 が増える、1 が減る、2 がそのまま。アドレスは
 *  28 ビットで、一番上の次は 0 になる。 */
function step(address: number, mode: number, size: number): number {
  if (mode === 2) return address;
  return (mode === 1 ? address - size : address + size) & 0x0fffffff;
}
