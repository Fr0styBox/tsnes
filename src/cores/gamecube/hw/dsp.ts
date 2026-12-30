/**
 * The registers of the DSP, a second processor that mixes the sound; of ARAM,
 * 16 MB of slow memory for samples; and of the DMA that plays sound.
 *
 * == Its programs ==
 *
 * What the usual programs do is written anew here, which takes far less time than
 * executing them: ../sound/ax.ts says why. All others run instruction by instruction
 * (../dsp/). Processor and DSP talk through two mailboxes of 32 bits, and games wait
 * for the answers. This is how a game gets its sound going:
 *
 *   1. On power on, the operating system starts a tiny program, which says
 *      0x80544348 ("TCH").
 *   2. The boot ROM says 0x8071FEED: ready. It is then told where the game's
 *      program is, in pairs of mails that begin with 0x80F3.
 *   3. That program says 0xDCD10000: running. All else depends on which one it
 *      is. There are two families: AX, which most games use (../sound/ax.ts),
 *      and "Zelda" in games by Nintendo itself (../sound/zelda.ts).
 *
 * Programs are recognized by a checksum.
 *
 * The DSP can also change its program while the game runs. When one has nothing
 * to do, it asks the main processor whether it may go on. The answer can be
 * 0xCDD10001: no, make room for another one. That is described by ten mails: where
 * to save the old one's data (3), where the new one is (3), and where it begins
 * or goes on (4).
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
 * == DSP のプログラム ==
 *
 * よく使われるプログラムについては、同じ処理をするコードを新しく書いている。命令を
 * 実行するより、はるかに速い（理由は../sound/ax.ts を参照）。それ以外のプログラム
 * は、1 命令ずつ実行する（../dsp/）。プロセッサと DSP は 32 ビットのメールボックス
 * 2 つを通してやりとりし、ゲームは返事を待つ。ゲームの音が鳴り始めるまでの流れは次
 * のとおり。
 *
 *   1. 電源投入時に、OS が DSP で小さなプログラムを動かす。これが
 *      0x80544348（"TCH"）を送ってくる。
 *   2. ブート ROM が 0x8071FEED（準備完了）を送る。すると、ゲームの
 *      プログラムがある場所を、0x80F3 で始まる 2 つ 1 組のメールで教わる。
 *   3. そのプログラムが 0xDCD10000（動作中）を送る。その先は、どのプログラム
 *      かによって違う。大きく 2 種類あり、ほとんどのゲームは AX
 *      （../sound/ax.ts）を、任天堂自身のゲームは「Zelda」
 *      （../sound/zelda.ts）を使う。
 *
 * プログラムはチェックサムで見分ける。
 *
 * DSP は、ゲームの実行中にプログラムを切り替えることもある。することがなくなっ
 * たプログラムは、続けてよいかをメインプロセッサに尋ねる。返事が 0xCDD10001 な
 * ら、続けずに別のプログラムに場所を譲る。切り替えの内容は、続く 10 通のメール
 * で伝えられる。古いほうのデータの保存先（3 通）、新しいほうの場所（3 通）、
 * それをどこから始めるか、または再開するか（4 通）である。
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

import type { Serializable, StateReader, StateWriter } from "../../shared/serialize";
import { DMA_SLOW, type AudioInterface } from "./ai";
import { type Load, RunningProgram } from "../dsp/running";
import { Ax } from "../sound/ax";
import { AxProgram, type Program, type Voice } from "../sound/program";
import { Zelda } from "../sound/zelda";
import { ZeldaMixer } from "../sound/zelda-mixer";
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
const NUDGE = 0x002; //     interrupt the DSP / DSP に割り込む
const HALT = 0x004; //      the DSP stands still / DSP を止めておく
const AUDIO_IRQ = 0x008; // the speakers' DMA has begun a piece / スピーカーの DMA が新しい区間を始めた
const ARAM_IRQ = 0x020; //  ARAM's DMA is done / ARAM の DMA が終わった
const DSP_IRQ = 0x080; //   the DSP's program wants something / DSP のプログラムが何かを求めている
const HAPPENED = AUDIO_IRQ | ARAM_IRQ | DSP_IRQ;
const ARAM_BUSY = 0x200;
const FROM_ROM = 0x800; //  after a reset, start with the boot ROM / リセット後、ブート ROM から始める

const ARAM_SIZE = 16 * 1024 * 1024;

const NOTHING: Load = { from: 0, length: 0, to: 0, entry: 0, data: 0, dataLength: 0, dataTo: 0 };

/** Programs that work as sound/ax.ts and sound/zelda.ts say, by checksum.
 *  sound/ax.ts と sound/zelda.ts のとおりに動くプログラム。チェックサムで表す。 */
const KNOWN_AX = new Set([0x6a696ce7]); //    Super Smash Bros. Melee / 大乱闘スマッシュブラザーズ DX
const KNOWN_ZELDA = new Set([0x09cd143f]); // The Wind Waker / 風のタクト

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

export class Dsp implements Device, Serializable {
  readonly width = 2;
  private readonly regs = new Uint16Array(0x20);
  private control = HALT | FROM_ROM;
  readonly aram = new Uint8Array(ARAM_SIZE);

  /** Mails to the processor that it hasn't read yet, oldest first. The mailbox
   *  has room for one. The others are what the program will say next: it waits
   *  until the box is empty. Those with an interrupt cause it when they get in.
   *  プロセッサに宛てた、まだ読まれていないメール。古い順。メールボックスには 1
   *  通しか入らない。残りはプログラムがこれから送るもので、箱が空くのを待って
   *  いる。割り込み付きのメールは、箱に入ったときに割り込みを起こす。 */
  private readonly mails: { mail: number; interrupt: boolean }[] = [];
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
  /** What the ROM has been told about the program so far.
   *  プログラムについて、ROM がこれまでに受け取った情報。 */
  private told: Load = NOTHING;
  /** The mails about a change of programs, or null if there is none.
   *  プログラムの切り替えについて届いたメール。切り替え中でなければ null。 */
  private change: number[] | null = null;
  /** The one that runs. null: the boot ROM. / 動いているもの。null: ブート ROM。 */
  private program: Program | null = null;
  /** Those that ran before, by address. They may go on.
   *  前に動いていたもの。アドレスごと。続きから動くことがある。 */
  private readonly programs = new Map<number, Program>();
  readonly ax: Ax;
  readonly zelda: Zelda;
  private readonly axProgram: AxProgram;
  /** For all programs that aren't known. / 知らないプログラムのすべてに使う。 */
  readonly running: RunningProgram;
  /** Run the known ones like that, too. For comparing.
   *  知っているプログラムも、同じように実行する。比較用。 */
  runAll = false;
  /** Told about parts of sound programs that aren't built.
   *  サウンドプログラムの中の、未対応の部分を知らせる先。 */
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
    const { mails } = this;
    const voice: Voice = {
      say: (mail, interrupt) => this.say(mail, interrupt),
      later: (cycles) => m.events.at(Event.Dsp, m.now + cycles),
      interrupt: () => this.interrupt(),
      get unread() { return mails.length > 0; },
    };
    this.zelda = new Zelda(voice, new ZeldaMixer(m.mem, this.aram));
    this.axProgram = new AxProgram(voice, this.ax);
    this.running = new RunningProgram(m.mem, this.aram, voice, {
      takeOver: (load) => this.takeOver(load),
      restart: () => this.startRom(),
      unknown: (what) => this.onUnknown(what),
    });
    this.ax.onUnknown = this.zelda.onUnknown = (what) => this.onUnknown(what);
    m.events.handle(Event.Aram, () => {
      this.control = (this.control & ~ARAM_BUSY) | ARAM_IRQ;
      this.update();
    });
    m.events.handle(Event.AudioDma, () => this.nextBuffer());
    m.events.handle(Event.Dsp, () => this.program?.due());
  }

  read(reg: number): number {
    switch (reg) {
      // Bit 31 of a mailbox: there is a mail that hasn't been read. (All mails
      // from the DSP have it anyway.) Reading the lower half takes the mail.
      // メールボックスのビット 31 は、まだ読まれていないメールがあることを
      // 示す。（DSP からのメールでは、もともと必ず 1 になっている。）下位半分を
      // 読むと、メールを受け取ったことになる。
      // Our own programs read every mail at once.
      // 作り直したプログラムは、メールをすぐに読む。
      case TO_DSP: return (this.high & 0x7fff) | (this.program?.unread ? 0x8000 : 0);
      case FROM_DSP: return this.mails.length ? this.mails[0].mail >>> 16 : 0;
      case FROM_DSP + 2: {
        const read = this.mails.shift();
        if (this.mails.length) this.arrive();
        else if (read) this.program?.taken?.();
        return read ? read.mail & 0xffff : 0;
      }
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
      this.change = null;
      this.program = null;
      this.programs.clear();
      this.m.events.cancel(Event.Dsp);
    }
    if (this.fresh && !(v & HALT)) { // it starts to run: the boot ROM, or what is in its memory
                                     // 動き始める。ブート ROM か、DSP のメモリにあるものから
      this.fresh = false;
      if (v & FROM_ROM) this.startRom();
      else this.say(0x80544348);
    }
    if (v & NUDGE) this.program?.nudge();
    this.update();
  }

  /** How often the game has asked for sound. / ゲームが音を要求した回数。 */
  get lists(): number {
    return this.axProgram.lists + this.zelda.lists + this.running.lists;
  }

  /** A mail to the processor, with an interrupt or without.
   *  プロセッサへのメール。割り込みを起こす場合と、起こさない場合がある。 */
  private say(mail: number, interrupt = false): void {
    this.mails.push({ mail, interrupt });
    if (this.mails.length === 1) this.arrive();
  }
  /** A mail is in the mailbox now. / メールがメールボックスに入った。 */
  private arrive(): void {
    if (this.mails[0].interrupt) this.interrupt();
  }
  private interrupt(): void {
    this.control |= DSP_IRQ;
    this.update();
  }
  /** The ROM is ready for a program. / ROM がプログラムを受け取る準備をする。 */
  private startRom(): void {
    this.program = null;
    this.booting = 0;
    this.told = NOTHING;
    this.say(0x8071feed);
  }

  /** A mail from the processor. / プロセッサからのメール。 */
  private hear(mail: number): void {
    const { program } = this;
    if (program?.takesAllMail) program.hear(mail);
    else if (this.change) this.changing(this.change, mail);
    else if (mail === 0xcdd10001) this.change = [];
    else if (program) program.hear(mail);
    else if (this.booting) {
      switch (this.booting) {
        case 0x80f3a001: this.told = { ...this.told, from: mail }; break;
        case 0x80f3a002: this.told = { ...this.told, length: mail & 0xffff }; break;
        case 0x80f3c002: this.told = { ...this.told, to: mail & 0xffff }; break;
        case 0x80f3d001: this.load({ ...this.told, entry: mail & 0xffff }); break; // where to start: go / 開始位置。これで動き出す
        default: // 80f3b002: the length of its data, which is always 0 / データの長さ。常に 0
      }
      this.booting = 0;
    } else if (mail >>> 16 === 0x80f3) this.booting = mail;
  }

  /** Another program comes. The mails say where to save the old one's data, but ours
   *  keep them.
   *  別のプログラムに切り替わる。メールは古いほうのデータの保存先も伝えるが、作り直
   *  したプログラムは、データを自分で持っている。 */
  private changing(mails: number[], mail: number): void {
    mails.push(mail);
    if (mails.length < 10) return;
    this.change = null;
    const [, , , from, length, to, entry, data, dataLength, dataTo] = mails;
    const low = (v: number): number => v & 0xffff;
    this.load({ from, length: low(length), to: low(to), entry: low(entry), data, dataLength: low(dataLength), dataTo: low(dataTo) });
  }

  /** The program that is run as it is has loaded another. Is that one of ours?
   *  そのまま実行しているプログラムが、別のものを読み込んだ。作り直してあるものか。 */
  private takeOver(load: Load): boolean {
    if (!this.known(load)) return false;
    this.load(load);
    return true;
  }
  /** Which of our own programs is it? By its checksum.
   *  作り直したプログラムのどれか。チェックサムで見分ける。 */
  private known({ from, length }: Load): Program | null {
    if (this.runAll) return null;
    const sum = checksum(this.m.mem.load(from & 0x3ffffff, length));
    return KNOWN_AX.has(sum) ? this.axProgram : KNOWN_ZELDA.has(sum) ? this.zelda : null;
  }
  private load(load: Load): void {
    const program = this.known(load);
    if (!program) {
      this.program = this.running;
      this.running.begin(load);
      return;
    }
    // One that has run before brings its data along, and goes on.
    // 前に動いていたものは、自分のデータを持って戻り、続きから動く。
    const goesOn = load.dataLength > 0 && this.programs.has(load.from);
    this.programs.set(load.from, program);
    this.program = program;
    if (goesOn) this.say(0xdcd10001, true);
    else program.start();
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

  /** Samples per second. / 1 秒あたりのサンプル数。 */
  private get dmaRate(): number {
    return this.ai.control & DMA_SLOW ? 32000 : 48000;
  }
  /** How long the speakers play 32 bytes. / スピーカーが 32 バイトを再生する時間。 */
  private get cyclesPerBlock(): number {
    return (CLOCK / this.dmaRate) * 8; // 4 bytes per sample / 1 サンプルは 4 バイト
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
    tell(heard, count, this.dmaRate);
  }

  /** The speakers never stop. While no DMA runs, they get zeros, which is silence. So
   *  whoever listens is told about that, too: the page goes by the sound to run a game at
   *  the right speed, and a program without any would run as fast as the computer can.
   *  This is called at the end of a field, with the time when that began.
   *  スピーカーは止まらない。DMA が動いていない間は 0、つまり無音が送られる。そのため、音を
   *  受け取る側には無音も渡す。ページは音を基準にしてゲームを正しい速さで動かすので、これが
   *  ないと、音を出さないプログラムはコンピューターの限界の速さで動いてしまう。フィールドの
   *  終わりに、そのフィールドが始まった時刻を渡して呼ぶ。 */
  fillWithSilence(fieldBegan: number): void {
    const { now, events } = this.m;
    if (!this.onSound || events.waiting(Event.AudioDma)) return;
    // The last piece may have ended in the middle of this field.
    // 最後の区間が、このフィールドの途中で終わっていることもある。
    const since = Math.max(fieldBegan, this.playingSince + this.playing * this.cyclesPerBlock);
    const count = Math.round(((now - since) / this.cyclesPerBlock) * 8);
    if (count <= 0) return;
    if (this.heard.length < 2 * count) this.heard = new Int16Array(2 * count);
    this.heard.fill(0, 0, 2 * count);
    this.onSound(this.heard, count, this.dmaRate);
  }

  /** Interrupt if something has happened that is allowed to.
   *  発生したもののうち、許可されているものがあれば割り込む。 */
  private update(): void {
    this.m.irq(Irq.Dsp, (this.control & (this.control >> 1) & HAPPENED) !== 0);
  }

  // Which program runs is saved by its place in this list.
  // どのプログラムが動いているかは、この一覧での位置で保存する。
  private get kinds(): readonly (Program | null)[] {
    return [null, this.axProgram, this.zelda, this.running];
  }

  saveState(w: StateWriter): void {
    w.array(this.regs);
    w.u32(this.control);
    w.bytes(this.aram);
    w.u32(this.mails.length);
    for (const { mail, interrupt } of this.mails) {
      w.u32(mail);
      w.bool(interrupt);
    }
    w.u32(this.high);
    w.u32(this.booting);
    w.bool(this.fresh);
    const { from, length, to, entry, data, dataLength, dataTo } = this.told;
    for (const v of [from, length, to, entry, data, dataLength, dataTo]) w.u32(v);
    w.bool(this.change !== null);
    w.u32(this.change?.length ?? 0);
    for (const mail of this.change ?? []) w.u32(mail);
    w.u8(this.kinds.indexOf(this.program));
    w.u32(this.programs.size);
    for (const [at, program] of this.programs) {
      w.u32(at);
      w.u8(this.kinds.indexOf(program));
    }
    w.u32(this.playing);
    w.f64(this.playingSince);
    for (const program of this.kinds) program?.saveState(w);
  }
  loadState(r: StateReader): void {
    r.array(this.regs);
    this.control = r.u32();
    r.bytes(this.aram);
    this.mails.length = 0; // the same array: `voice` has it, too / 同じ配列のまま使う。`voice` も参照しているため
    for (let n = r.u32(); n > 0; n--) this.mails.push({ mail: r.u32(), interrupt: r.bool() });
    this.high = r.u32();
    this.booting = r.u32();
    this.fresh = r.bool();
    const [from, length, to, entry, data, dataLength, dataTo] = Array.from({ length: 7 }, () => r.u32());
    this.told = { from, length, to, entry, data, dataLength, dataTo };
    const changing = r.bool();
    const change = Array.from({ length: r.u32() }, () => r.u32());
    this.change = changing ? change : null;
    this.program = this.kinds[r.u8()];
    this.programs.clear();
    for (let n = r.u32(); n > 0; n--) this.programs.set(r.u32(), this.kinds[r.u8()]!);
    this.playing = r.u32();
    this.playingSince = r.f64();
    for (const program of this.kinds) program?.loadState(r);
  }
}
