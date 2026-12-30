/**
 * The DSP's hardware registers, from ff00 on. They are all that connects it with
 * the rest of the console:
 *
 *   a0-af  coefficients for ADPCM    \
 *   d1-df  the accelerator, which     | samples: explained in ../sound/samples.ts
 *          unpacks samples from ARAM /
 *   c9-cf  DMA: copy between main memory and the DSP's
 *   fb     interrupt the main processor
 *   fc-ff  the two mailboxes, one for each direction
 *
 * == Mailboxes ==
 *
 * Each holds one mail of 32 bits, in two registers. Bit 15 of the upper one says
 * that the mail in there hasn't been read. Reading the lower one takes it out. A
 * program that waits for a mail reads the upper one again and again.
 *
 * == The accelerator's end ==
 *
 * When the last sample of a sound has been read, the program is interrupted. It has
 * to say how to go on, and finishes by writing the last-but-one sample (dc).
 * Until then, there are only zeros.
 *
 * DSP のハードウェアレジスタ。ff00 から並んでいる。DSP と本体のほかの部分とのつな
 * がりは、これがすべてである。
 *
 *   a0-af  ADPCM の係数            \
 *   d1-df  アクセラレータ。ARAM の   | サンプル用。../sound/samples.ts で説明
 *          サンプルを展開する       /
 *   c9-cf  DMA。メインメモリと DSP のメモリの間でコピーする
 *   fb     メインプロセッサに割り込む
 *   fc-ff  2 つのメールボックス。向きごとに 1 つ
 *
 * == メールボックス ==
 *
 * それぞれ 32 ビットのメールが 1 通入り、レジスタ 2 つに分かれている。上位のレジスタ
 * のビット 15 は、中のメールがまだ読まれていないことを示す。下位のレジスタを読む
 * と、メールを取り出したことになる。メールを待つプログラムは、上位のレジスタを繰
 * り返し読む。
 *
 * == アクセラレータの終わり ==
 *
 * 音の最後のサンプルが読まれると、プログラムに割り込みが入る。プログラムはどう続け
 * るかを指示し、最後に、1 つ前のサンプル（dc）を書き込んで終える。それまでは 0
 * しか出てこない。
 */

import type { Serializable, StateReader, StateWriter } from "../../shared/serialize";
import { type GameCubeMemory, RAM, RAM_MASK } from "../memory";
import type { Voice } from "../sound/program";
import { SampleReader } from "../sound/samples";
import { type DspInterpreter, Exception, type Ports } from "./interpreter";
import { At, RAM_WORDS, Signal } from "./state";

const enum P {
  Coefficients = 0xa0,
  DmaControl = 0xc9, DmaLength = 0xcb, DmaDsp = 0xcd, DmaRam = 0xce, // the address in RAM has two / RAM 側のアドレスは 2 つ分
  Format = 0xd1, Raw = 0xd3, Start = 0xd4, End = 0xd6, Now = 0xd8,
  Header = 0xda, Last = 0xdb, Before = 0xdc, Sample = 0xdd, Gain = 0xde,
  Interrupt = 0xfb, ToMain = 0xfc, FromMain = 0xfe,
}
/** Bits of DmaControl. / DmaControl のビット。 */
const FROM_DSP = 1;
const INSTRUCTIONS = 2;
/** Of a mailbox: the mail hasn't been read. / メールボックスのビット。メールがまだ読まれて
 *  いない。 */
const UNREAD = 0x8000;

/** To read these, something has to be done. All others just keep a value, which is in
 *  the DSP's memory at At.Ports: compiled code takes it from there.
 *  読むときに処理が必要なポート。ほかはすべて値を保持するだけで、その値は DSP のメモリの
 *  At.Ports にある。コンパイルしたコードは、そこから直接読む。 */
export const isActive = (port: number): boolean =>
  port === P.FromMain + 1 || port === P.Raw || (port >= P.Now && port <= P.Sample);

/** Copy between main memory and the DSP's, `count` words. Main memory has its words
 *  in our order here, so the halves of each are swapped (../memory.ts).
 *  メインメモリと DSP のメモリの間で、`count` ワードをコピーする。メインメモリのワード
 *  はこちらのバイト順なので、上位と下位の半分が入れ替わっている（../memory.ts）。 */
export function copyIn(mem: GameCubeMemory, from: number, to: Uint16Array, at: number, count: number): void {
  const start = (RAM + (from & RAM_MASK & ~3)) >> 1;
  for (let i = 0; i < count; i++) if (at + i < RAM_WORDS) to[at + i] = mem.u16[(start + i) ^ 1];
}
function copyOut(mem: GameCubeMemory, to: number, from: Uint16Array, at: number, count: number): void {
  const start = (RAM + (to & RAM_MASK & ~3)) >> 1;
  for (let i = 0; i < count; i++) mem.u16[(start + i) ^ 1] = at + i < from.length ? from[at + i] : 0;
}

export class DspPorts implements Ports, Serializable {
  private readonly regs: Uint16Array;
  private readonly samples: SampleReader;
  /** Where the accelerator puts a sample. / アクセラレータがサンプルを置く場所。 */
  private readonly one = new Int16Array(1);
  /** The end was reached, and the program hasn't said yet how to go on.
   *  終わりに達したが、どう続けるかの指示がまだない。 */
  private ended = false;

  /** The instructions have changed. / 命令が書き換わった。 */
  onCode: () => void = () => {};

  constructor(private readonly dsp: DspInterpreter, private readonly mem: GameCubeMemory, private readonly aram: Uint8Array, private readonly voice: Voice) {
    this.regs = new Uint16Array(dsp.memory.buffer, At.Ports, 0x100);
    this.samples = new SampleReader(aram);
    this.samples.onEnd = () => {
      this.ended = true;
      this.dsp.waiting |= 1 << Exception.SampleEnd;
      return true;
    };
  }

  reset(): void {
    this.regs.fill(0);
    this.ended = false;
    if (this.voice.unread) this.regs[P.ToMain] = UNREAD;
  }

  /** A mail from the main processor. / メインプロセッサからのメール。 */
  receive(mail: number): void {
    this.regs[P.FromMain] = (mail >>> 16) | UNREAD;
    this.regs[P.FromMain + 1] = mail;
  }
  /** Is it still in the mailbox? / それがまだ箱に残っているか。 */
  get unread(): boolean {
    return (this.regs[P.FromMain] & UNREAD) !== 0;
  }
  /** The main processor has read ours. / メインプロセッサが、こちらのメールを読んだ。 */
  taken(): void {
    this.regs[P.ToMain] &= ~UNREAD;
  }

  read(port: number): number {
    const { regs, samples } = this;
    if (!isActive(port)) return regs[port];
    this.dsp.signals[Signal.Changed] = 1;
    switch (port) {
      case P.FromMain + 1:
        regs[P.FromMain] &= ~UNREAD;
        return regs[port];
      case P.Sample:
        if (this.ended) return 0;
        samples.read(this.one, 0, 1);
        return this.one[0] & 0xffff;
      case P.Raw: return this.readRaw();
      case P.Now: return samples.at >>> 16;
      case P.Now + 1: return samples.at & 0xffff;
      case P.Header: return samples.header;
      case P.Last: return samples.last & 0xffff;
      default: return samples.before & 0xffff;
    }
  }

  write(port: number, v: number): void {
    const { regs, samples } = this;
    // Only the other side changes the mailbox for its mails, and whether ours was read.
    // 相手からのメールの箱と、こちらのメールが読まれたかどうかは、相手だけが変えられる。
    if (port === P.FromMain || port === P.FromMain + 1) return;
    regs[port] = port === P.ToMain ? (v & ~UNREAD) | (regs[port] & UNREAD) : v;
    /** This register and the one before or after it as a number of 32 bits.
     *  このレジスタと、対になるレジスタを合わせた 32 ビットの数。 */
    const wide = (first: number): number => ((regs[first] << 16) | regs[first + 1]) >>> 0;
    const signed = (v << 16) >> 16;
    if (port >= P.Coefficients && port < P.Coefficients + 16) {
      samples.coefficients[port - P.Coefficients] = v;
      return;
    }
    switch (port) {
      case P.DmaControl: regs[port] = v & 3; return; // bit 2, "busy", is never seen / ビット 2 の「転送中」になることはない
      case P.DmaLength: this.copy(v >> 1); return;
      case P.Format: samples.format = v; return;
      case P.Raw: this.writeRaw(v); return;
      case P.Start: case P.Start + 1: samples.start = wide(P.Start); return;
      case P.End: case P.End + 1: samples.end = wide(P.End); return;
      // Its two halves can change while sounds are read, so take over the other.
      // 2 つの半分は、音を読む間に変わっていくので、もう片方は今の値を使う。
      case P.Now: samples.at = ((v << 16) | (samples.at & 0xffff)) >>> 0; return;
      case P.Now + 1: samples.at = ((samples.at & 0xffff0000) | v) >>> 0; return;
      case P.Header: samples.header = v; return;
      case P.Last: samples.last = signed; return;
      case P.Before:
        samples.before = signed;
        this.ended = false;
        return;
      case P.Gain: samples.gain = signed; return;
      case P.Interrupt: if (v & 1) this.voice.interrupt(); return;
      case P.ToMain + 1:
        regs[P.ToMain] |= UNREAD;
        this.voice.say(((regs[P.ToMain] << 16) | v) >>> 0);
        return;
    }
  }

  private copy(count: number): void {
    const { dsp, mem, regs } = this;
    const control = regs[P.DmaControl];
    const main = ((regs[P.DmaRam] << 16) | regs[P.DmaRam + 1]) >>> 0;
    const memory = control & INSTRUCTIONS ? dsp.code : dsp.data;
    if (control & FROM_DSP) copyOut(mem, main, memory, regs[P.DmaDsp], count);
    else copyIn(mem, main, memory, regs[P.DmaDsp], count);
    if ((control & (INSTRUCTIONS | FROM_DSP)) === INSTRUCTIONS) {
      this.onCode();
      dsp.waiting |= 1 << Exception.NewCode;
    }
  }

  /** Read or write ARAM as it is, without unpacking anything.
   *  ARAM を展開せずに、そのまま読み書きする。 */
  private readRaw(): number {
    const { aram, samples } = this;
    const { at, format } = samples;
    const mask = aram.length - 1;
    const v = (format & 3) === 0 ? (aram[(at >>> 1) & mask] >> (at & 1 ? 0 : 4)) & 15
      : (format & 3) === 1 ? aram[at & mask]
      : (aram[(2 * at) & mask] << 8) | aram[(2 * at + 1) & mask];
    this.next(Exception.RawReadEnd);
    return v;
  }
  /** Always 16 bits, and only if bit 31 of the address is set.
   *  常に 16 ビット。アドレスのビット 31 が 1 のときだけ書き込める。 */
  private writeRaw(v: number): void {
    const { aram, samples } = this;
    if (samples.at < 0x80000000) return;
    const at = (2 * samples.at) & (aram.length - 1);
    aram[at] = v >> 8;
    aram[at + 1] = v;
    this.next(Exception.RawWriteEnd);
  }
  private next(end: Exception): void {
    const { samples } = this;
    if (samples.at++ === samples.end) {
      samples.at = samples.start;
      this.dsp.waiting |= 1 << end;
    }
  }

  /** Its registers are in the DSP's memory. / レジスタは DSP のメモリにある。 */
  saveState(w: StateWriter): void {
    this.samples.saveState(w);
    w.bool(this.ended);
  }
  loadState(r: StateReader): void {
    this.samples.loadState(r);
    this.ended = r.bool();
  }
}
