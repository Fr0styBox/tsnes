/**
 * The registers of the DSP, a second processor that mixes the sound; of ARAM,
 * 16 MB of slow memory for samples; and of the DMA that plays sound.
 *
 * == The program is known ==
 *
 * The DSP's instructions are not emulated. Instead, what its programs do is
 * written anew: ../sound/ax.ts says why. Processor and DSP talk through two
 * mailboxes of 32 bits, and games wait for the answers. This is how a game gets
 * its sound going:
 *
 *   1. On power on, the operating system starts a tiny program, which says
 *      0x80544348 ("TCH").
 *   2. The boot ROM says 0x8071FEED: ready. It is then told where the game's
 *      program is, in pairs of mails that begin with 0x80F3.
 *   3. That program says 0xDCD10000: running. For most games it's Nintendo's
 *      AX: every 5 ms it gets a mail 0xBABExxxx and then the address of a
 *      list of things to do. When it's finished, it says 0xDCD10002.
 *
 * Programs are recognized by a checksum. One that isn't known gets the same
 * answers as if it were AX, but makes no sound. Games by Nintendo itself, like
 * Wind Waker, bring another program ("Zelda") that talks differently.
 *
 * == To the speakers ==
 *
 * What AX has mixed is in RAM. The game tells a DMA channel in here where it is
 * and how long, and that plays it; when it starts with one piece, it asks for
 * the next.
 *
 * == ARAM ==
 *
 * The sounds of a level don't fit into main memory next to everything else, so
 * games put them into ARAM. The processor can't read that. It can only have
 * pieces copied from and to main memory, by another DMA channel in here. The
 * DSP reads its samples from there directly (../sound/samples.ts).
 *
 * DSP、ARAM、音を再生する DMA のレジスタ。DSP は音を混ぜるための 2 つ目の
 * プロセッサで、ARAM はサンプルを置く 16 MB の遅いメモリ。
 *
 * == プログラムは既知のもの ==
 *
 * DSP の命令はエミュレートしない。代わりに、DSP のプログラムと同じ処理をする
 * コードを新しく書いている（理由は../sound/ax.ts を参照）。プロセッサと DSP は
 * 32 ビットのメールボックス 2 つを通してやりとりし、ゲームは返事を待つ。ゲーム
 * の音が鳴り始めるまでの流れは次のとおり。
 *
 *   1. 電源投入時に、OS が DSP で小さなプログラムを動かす。これが
 *      0x80544348（"TCH"）を送ってくる。
 *   2. ブート ROM が 0x8071FEED（準備完了）を送る。すると、ゲームの
 *      プログラムがある場所を、0x80F3 で始まる 2 つ 1 組のメールで教わる。
 *   3. そのプログラムが 0xDCD10000（動作中）を送る。ほとんどのゲームでは
 *      これが任天堂の AX で、5 ms ごとに 0xBABExxxx というメールと、それに
 *      続けて処理のリストのアドレスを受け取る。終わると 0xDCD10002 を送る。
 *
 * プログラムはチェックサムで見分ける。未知のプログラムにも AX と同じ返事をする
 * が、音は出ない。「風のタクト」のような任天堂自身のゲームは、やりとりの方法が
 * 違う別のプログラム（"Zelda"）を使っている。
 *
 * == スピーカーへ ==
 *
 * AX が混ぜた音は RAM にある。ゲームがその場所と長さを、ここにある DMA
 * チャンネルに伝えると、DMA がそれを再生する。DMA は 1 つの区間の再生を始める
 * と、次の区間を要求する。
 *
 * == ARAM ==
 *
 * ステージ 1 つ分の音は、ほかのデータと一緒にメインメモリに入れるには大きすぎる
 * ので、ゲームは ARAM に置く。プロセッサは ARAM を直接読めない。ここにあるもう
 * 1 つの DMA チャンネルを使って、メインメモリとの間で少しずつコピーするしか
 * ない。DSP は ARAM から直接サンプルを読む（../sound/samples.ts）。
 */

import { DMA_SLOW, type AudioInterface } from "./ai";
import { Ax } from "../sound/ax";
import { CLOCK, type Device, Event, Irq, type Machine } from "./machine";

// Registers have 16 bits. What needs more has two, the upper half first.
// レジスタは 16 ビット。それより大きい値はレジスタ 2 つに分かれ、上位半分が先に
// 来る。
const TO_DSP = 0x00; //       the mailboxes / メールボックス
const FROM_DSP = 0x04;
const CONTROL = 0x0a;
const ARAM_MODE = 0x16;
const ARAM_RAM = 0x20; //     ARAM's DMA: address in main memory / ARAM の DMA: メインメモリ側のアドレス
const ARAM_ADDRESS = 0x24; // address in ARAM. ARAM_COUNT is how many bytes; writing it starts the copy.
                           // ARAM 側のアドレス。ARAM_COUNT はバイト数で、書き込むとコピーが始まる
const ARAM_COUNT = 0x28;
const DMA_ADDRESS = 0x30; //  the speakers' DMA: where the sound is, / スピーカーの DMA: 音のある場所
const DMA_CONTROL = 0x36; //  8000: play, and the number of blocks of 32 bytes,
                          //  8000: 再生。残りのビットは 32 バイトのブロックの数
const DMA_LEFT = 0x3a; //     and how many of them are still to come / そのうち、まだ再生していない数

/** Control. Three interrupts, "allowed" one bit above "has happened".
 *  コントロールレジスタ。割り込みは 3 つあり、「許可」のビットは「発生した」の
 *  ビットの 1 つ上にある。 */
const RESET = 0x001;
const HALT = 0x004; //      the DSP stands still / DSP を止めておく
const AUDIO_IRQ = 0x008; // the speakers' DMA has begun a piece / スピーカーの DMA が新しい区間を始めた
const ARAM_IRQ = 0x020; //  ARAM's DMA is done / ARAM の DMA が終わった
const DSP_IRQ = 0x080; //   the DSP's program wants something / DSP のプログラムが何かを求めている
const HAPPENED = AUDIO_IRQ | ARAM_IRQ | DSP_IRQ;
const ARAM_BUSY = 0x200;
const FROM_ROM = 0x800; //  after a reset, start with the boot ROM / リセット後、ブート ROM から始める

const ARAM_SIZE = 16 * 1024 * 1024;

/** Versions of AX that work as sound/ax.ts says, by checksum.
 *  sound/ax.ts のとおりに動く AX のバージョン。チェックサムで表す。 */
const KNOWN_AX = new Set([0x6a696ce7]); // Super Smash Bros. Melee / 大乱闘スマッシュブラザーズ DX

/** CRC-32, the checksum that ZIP files use, too.
 *  CRC-32。ZIP ファイルでも使われているチェックサム。 */
export function checksum(bytes: Uint8Array): number {
  let crc = -1;
  for (const b of bytes) {
    crc ^= b;
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return ~crc >>> 0;
}

/** Gets the sound: left and right in turn, `count` of each. The array is
 *  used again for the next piece.
 *  音の受け取り手。サンプルは左右交互に並び、それぞれ `count` 個ある。配列は次
 *  の区間でも使い回す。 */
export type Listener = (samples: Int16Array, count: number, rate: number) => void;

export class Dsp implements Device {
  readonly width = 2;
  private readonly regs = new Uint16Array(0x20);
  private control = HALT | FROM_ROM;
  readonly aram = new Uint8Array(ARAM_SIZE);

  /** Mails to the processor that it hasn't read yet, oldest first.
   *  プロセッサに宛てた、まだ読まれていないメール。古い順。 */
  private readonly mails: number[] = [];
  /** The upper half of the mail that the processor is writing.
   *  プロセッサが書いている途中のメールの、上位半分。 */
  private high = 0;
  // How far the conversation with the DSP's programs has come:
  // DSP のプログラムとのやりとりが、どこまで進んだか:
  /** The boot ROM gets pairs of mails. This is the first of one, which says
   *  what the second is. 0: none.
   *  ブート ROM はメールを 2 つ 1 組で受け取る。これはその 1 つ目で、2 つ目が何
   *  を表すかを示す。0 は「なし」。 */
  private booting = 0;
  private fresh = true; // hasn't run since the last reset / 前回のリセットからまだ動いていない
  /** The next mail is the address of a list for AX.
   *  次のメールは、AX に渡すリストのアドレス。 */
  private listNext = false;
  /** Sound lists that games have sent. / ゲームが送ってきたサウンドリストの数。 */
  lists = 0;

  /** Where the program for the DSP is in RAM, and its length.
   *  DSP 用プログラムの RAM 上の場所と、その長さ。 */
  private program = 0;
  private programLength = 0;
  readonly ax: Ax;
  private axRuns = false;
  /** Told about sound programs, or parts of them, that aren't built.
   *  未対応のサウンドプログラムや、プログラムの中の未実装の部分を知らせる先。 */
  onUnknown: (what: string) => void = () => {};

  /** Told what the speakers get, a piece of a few milliseconds at a time.
   *  スピーカーに送られる音を、数ミリ秒分ずつ渡す先。 */
  onSound: Listener | null = null;
  private heard = new Int16Array(0);

  private playing = 0; //  blocks of 32 bytes in the current DMA
                       //  現在の DMA のブロック数（1 ブロックは 32 バイト）
  private playingSince = 0; // the time when it began / それが始まった時刻

  constructor(private readonly m: Machine, private readonly ai: AudioInterface) {
    this.ax = new Ax(m.mem, this.aram);
    this.ax.onUnknown = (what) => this.onUnknown(what);
    m.events.handle(Event.Aram, () => {
      this.control = (this.control & ~ARAM_BUSY) | ARAM_IRQ;
      this.update();
    });
    m.events.handle(Event.AudioDma, () => this.nextBuffer());
    m.events.handle(Event.Dsp, () => this.say(0xdcd10002, true));
  }

  read(reg: number): number {
    switch (reg) {
      // Bit 31 of a mailbox: there is a mail that hasn't been read. (All mails
      // from the DSP have it anyway.) Reading the lower half takes the mail.
      // メールボックスのビット 31 は、まだ読まれていないメールがあることを
      // 示す。（DSP からのメールでは、もともと必ず 1 になっている。）下位半分を
      // 読むと、メールを受け取ったことになる。
      case TO_DSP: return this.high & 0x7fff; // it has always been read already / 常に読み取り済み
      case FROM_DSP: return this.mails.length ? this.mails[0] >>> 16 : 0;
      case FROM_DSP + 2: return this.mails.length ? this.mails.shift()! & 0xffff : 0;
      case CONTROL: return this.control;
      case ARAM_MODE: return this.regs[reg >> 1] | 1; // it has started up / 起動は完了している
      case DMA_LEFT: {
        if (!this.m.events.waiting(Event.AudioDma)) return 0;
        // The block that is being played doesn't count any more.
        // 再生中のブロックはもう数えない。
        const played = Math.floor((this.m.now - this.playingSince) / this.cyclesPerBlock);
        return Math.max(this.playing - played - 1, 0);
      }
    }
    return this.regs[(reg & 0x3f) >> 1];
  }

  write(reg: number, v: number): void {
    const before = this.regs[(reg & 0x3f) >> 1];
    this.regs[(reg & 0x3f) >> 1] = v;
    switch (reg) {
      case TO_DSP: this.high = v; return;
      case TO_DSP + 2: this.hear(((this.high << 16) | v) >>> 0); return;
      case CONTROL: this.setControl(v); return;
      case ARAM_COUNT + 2: this.copyAram(); return;
      case DMA_CONTROL:
        // From off to on it begins at once. If it's on already, this is about
        // the next piece, and is looked at when the current one is over.
        // オフからオンになると、すぐに始まる。すでにオンなら次の区間についての
        // 指定で、いまの区間が終わったときに参照される。
        if (v & 0x8000 && !(before & 0x8000)) this.nextBuffer();
        else if (!(v & 0x8000)) this.m.events.cancel(Event.AudioDma);
        return;
    }
  }

  /** Two registers as one number. / 2 つのレジスタを 1 つの数として読む。 */
  private wide(reg: number): number {
    return ((this.regs[reg >> 1] << 16) | this.regs[(reg >> 1) + 1]) >>> 0;
  }

  private setControl(v: number): void {
    const before = this.control;
    // 0x150: the three "allowed" bits. "Has happened" is taken back by ones.
    // 0x150 は 3 つの「許可」ビット。「発生した」のビットは、1 を書くと取り下げ
    // られる。
    this.control = (v & (0x150 | HALT | FROM_ROM)) | (before & (HAPPENED | ARAM_BUSY) & ~(v & HAPPENED));
    if (v & RESET) {
      this.mails.length = 0;
      this.fresh = true;
      this.booting = 0;
      this.listNext = false;
      this.m.events.cancel(Event.Dsp);
    }
    if (this.fresh && !(v & HALT)) { // it starts to run: the boot ROM, or what is in its memory
                                     // 動き始める。ブート ROM か、DSP のメモリにあるものから
      this.fresh = false;
      this.say(v & FROM_ROM ? 0x8071feed : 0x80544348);
    }
    this.update();
  }

  /** A mail to the processor, with an interrupt or without.
   *  プロセッサへのメール。割り込みを起こす場合と、起こさない場合がある。 */
  private say(mail: number, interrupt = false): void {
    this.mails.push(mail);
    if (interrupt) {
      this.control |= DSP_IRQ;
      this.update();
    }
  }

  /** A mail from the processor. / プロセッサからのメール。 */
  private hear(mail: number): void {
    if (this.booting) {
      // The other pairs say where in the DSP's memory the program goes, which
      // doesn't matter here.
      // ほかの組は、プログラムを DSP のメモリのどこに置くかを示すもので、ここ
      // では必要ない。
      if (this.booting === 0x80f3a001) this.program = mail;
      else if (this.booting === 0x80f3a002) this.programLength = mail & 0xffff;
      else if (this.booting === 0x80f3d001) { // where to start: go / 開始位置。これで動き出す
        const sum = checksum(this.m.mem.load(this.program, this.programLength));
        this.axRuns = KNOWN_AX.has(sum);
        if (!this.axRuns) this.onUnknown(`sound program ${sum.toString(16).padStart(8, "0")}, ${this.programLength} bytes`);
        this.say(0xdcd10000, true);
      }
      this.booting = 0;
    } else if (this.listNext) {
      this.listNext = false;
      this.lists++;
      // All is done right now, though the game only hears of it later, when
      // the DSP would be finished. It doesn't look before that.
      // 処理はすべてここで済ませるが、ゲームに知らせるのは、実際の DSP なら
      // 終わる頃になってから。ゲームはそれまで結果を見ない。
      this.m.events.at(Event.Dsp, this.m.now + (this.axRuns ? this.ax.run(mail) : CLOCK * 0.001));
    } else if (mail >>> 16 === 0x80f3) this.booting = mail;
    else if (mail >>> 16 === 0xbabe) this.listNext = true;
  }

  /** Copy between RAM and ARAM. Bit 31 of the count: from ARAM.
   *  RAM と ARAM の間でコピーする。カウントのビット 31 が 1 なら、ARAM から RAM
   *  へ。 */
  private copyAram(): void {
    const { mem } = this.m;
    const count = this.wide(ARAM_COUNT);
    const length = count & 0x7fffffe0;
    const ram = this.wide(ARAM_RAM) & 0x1ffffe0;
    // There is a connector for more ARAM. Games look if there is any by
    // writing there and reading it back, so what is past the end must be
    // empty, and not the beginning again.
    // 本体には、ARAM を増設するためのコネクタがある。ゲームは、そこに書き込んで
    // 読み返し、増設されているかどうかを調べる。そのため、末尾より先は空
    // でなければならず、先頭に折り返してはいけない。
    const at = this.wide(ARAM_ADDRESS) & 0x3ffffff;
    const real = Math.max(Math.min(length, ARAM_SIZE - at), 0);
    if (count >>> 31) {
      const bytes = new Uint8Array(length);
      bytes.set(this.aram.subarray(at, at + real));
      mem.store(ram, bytes);
    } else if (real) this.aram.set(mem.load(ram, real), at);
    this.control |= ARAM_BUSY;
    this.m.events.at(Event.Aram, this.m.now + length * 6 + 100); // about 80 MB/s / 約 80 MB/s
  }

  /** How long the speakers play 32 bytes. / スピーカーが 32 バイトを再生する時間。 */
  private get cyclesPerBlock(): number {
    return (CLOCK / (this.ai.control & DMA_SLOW ? 32000 : 48000)) * 8; // 4 bytes per sample
                                                                       // 1 サンプルは 4 バイト
  }

  /** The DMA takes the next address and length, and interrupts, so that the
   *  program can set the one after that.
   *  DMA は次のアドレスと長さを取り込み、割り込みを起こす。プログラムはこのとき
   *  に、その次の区間を設定できる。 */
  private nextBuffer(): void {
    const { now, events } = this.m;
    const control = this.regs[DMA_CONTROL >> 1];
    if (!(control & 0x8000)) return;
    this.playing = control & 0x7fff;
    this.playingSince = now;
    if (this.onSound) this.listen(this.onSound);
    this.control |= AUDIO_IRQ;
    this.update();
    events.at(Event.AudioDma, now + Math.max(this.playing, 1) * this.cyclesPerBlock);
  }
  /** Where the sound being played is. / 再生中の音がある場所。 */
  get playingFrom(): number {
    return this.wide(DMA_ADDRESS);
  }
  /** Read the whole piece from RAM, and pass it on. The real DMA reads it bit
   *  by bit while it plays.
   *  区間全体を RAM から読んで渡す。実際の DMA は、再生しながら少しずつ読む。 */
  private listen(tell: Listener): void {
    const count = this.playing * 8; // 32 bytes: 8 times two samples / 32 バイトは、左右 2 サンプルの組が 8 つ
    if (this.heard.length < 2 * count) this.heard = new Int16Array(2 * count);
    const { heard, m } = this;
    const from = this.playingFrom;
    for (let i = 0; i < count; i++) {
      const v = m.mem.readPhysical(from + 4 * i);
      heard[2 * i] = v; // the lower half: left / 下位半分が左
      heard[2 * i + 1] = v >>> 16;
    }
    tell(heard, count, this.ai.control & DMA_SLOW ? 32000 : 48000);
  }

  /** Interrupt if something has happened that is allowed to.
   *  発生したもののうち、許可されているものがあれば割り込む。 */
  private update(): void {
    this.m.irq(Irq.Dsp, (this.control & (this.control >> 1) & HAPPENED) !== 0);
  }
}
