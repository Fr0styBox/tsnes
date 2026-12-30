/**
 * Write a small program for the main processor that does what a game does with
 * the sound chip: put samples into ARAM, start the DSP with a sound program, and
 * exchange mails with it. For the scripts that record what the original sound
 * programs do.
 *
 * The DSP's side of that conversation, and its registers, are explained in
 * src/cores/gamecube/hw/dsp.ts.
 *
 * ゲームが音のチップに対してすることを行う、メインプロセッサ用の小さな
 * プログラムを作る。サンプルを ARAM に置き、サウンドプログラムを渡して DSP を
 * 起動し、メールをやりとりする。本物のサウンドプログラムの動作を記録する
 * スクリプトで使う。
 *
 * このやりとりの DSP 側と、そのレジスタについては、src/cores/gamecube/hw/dsp.ts
 * で説明している。
 */

import * as A from "../src/cores/gamecube/bench/asm";

/** What each register of the processor is used for.
 *  プロセッサの各レジスタの用途。 */
const ARG = 3;
const TMP = 4;
const DSP = 30;

const andi = (a: number, s: number, v: number): number => A.dform(28, s, a, v);

/** Words as bytes, in the console's order.
 *  ワードを、本体のバイト順でバイト列にする。 */
export const bytes = (words: number[]): Uint8Array => {
  const out = Buffer.alloc(4 * words.length);
  words.forEach((w, i) => out.writeUInt32BE(w >>> 0, 4 * i));
  return out;
};

export class Talk {
  /** The instructions so far, in the assembler of bench/asm.ts: each A.something()
   *  is one.
   *  これまでの命令。bench/asm.ts のアセンブラで書き、A.something()が 1 つの
   *  命令になる。 */
  readonly code: number[] = [];

  constructor() {
    this.load(DSP, 0xcc005000);
  }

  /** A number of 32 bits into a register, in two halves.
   *  32 ビットの数を、半分ずつレジスタに入れる。 */
  load(r: number, v: number): void {
    this.code.push(A.lis(r, v >>> 16), A.ori(r, r, v & 0xffff));
  }
  /** Wait until a bit of a register of the DSP is as wanted.
   *  DSP のレジスタのビットが、望みの値になるまで待つ。 */
  private wait(reg: number, bit: number, set: boolean): void {
    const top = this.code.length;
    this.code.push(A.lhz(TMP, reg, DSP), andi(TMP, TMP, bit));
    this.code.push((set ? A.bt : A.bf)(A.EQ, top - this.code.length));
  }
  /** Write 16 bits to a register of the DSP.
   *  DSP のレジスタに 16 ビットを書き込む。 */
  private set(reg: number, v: number): void {
    this.load(TMP, v);
    this.code.push(A.sth(TMP, reg, DSP));
  }

  /** Mail to the DSP: what is in the register for arguments, once it has read the
   *  last one. The upper half first; the lower one sends it.
   *  DSP へのメール。DSP が前のメールを読み終えてから、引数用レジスタの中身を送
   *  る。上位の半分を先に書き、下位の半分を書くと送信される。 */
  private send(): void {
    this.wait(0x00, 0x8000, false);
    this.code.push(A.rlwinm(TMP, ARG, 16, 16, 31), A.sth(TMP, 0x00, DSP), A.sth(ARG, 0x02, DSP));
  }
  mail(v: number): void {
    this.load(ARG, v);
    this.send();
  }
  /** Mail a word from RAM, whose address is in register `r`.
   *  レジスタ `r` にアドレスが入っている、RAM のワードを送る。 */
  mailFrom(offset: number, r: number): void {
    this.code.push(A.lwz(ARG, offset, r));
    this.send();
  }
  /** Mail what is in register `r`. / レジスタ `r` の値を送る。 */
  mailRegister(r: number): void {
    this.code.push(A.or(ARG, r, r));
    this.send();
  }
  /** Mail, and interrupt the DSP because of it. It has to be done with the interrupt
   *  before: while it's busy with one, Dolphin forgets the next. So wait for some
   *  thousand cycles first.
   *  メールを送り、それを知らせるために DSP に割り込む。前の割り込みの処理が終
   *  わっている必要がある。処理中に次が来ると、Dolphin はそれを忘れてしまう。そ
   *  こで、先に数千サイクル待つ。 */
  mailLoud(v: number): void {
    this.load(TMP, 3000);
    this.code.push(A.addi(TMP, TMP, -1), A.cmpwi(TMP, 0), A.bf(A.EQ, -2));
    this.mail(v);
    this.set(0x0a, 0x0802);
  }
  /** Wait for mail from the DSP, and read it. What it says doesn't matter.
   *  DSP からのメールを待って読む。内容は問わない。 */
  hear(): void {
    this.wait(0x04, 0x8000, true);
    this.code.push(A.lhz(TMP, 0x06, DSP));
  }

  /** Copy from RAM to the start of ARAM. / RAM から ARAM の先頭へコピーする。 */
  fillAram(from: number, length: number): void {
    const copy = (reg: number, v: number): void => {
      this.set(reg, v >>> 16);
      this.set(reg + 2, v & 0xffff);
    };
    copy(0x20, from & 0x1ffffff);
    copy(0x24, 0);
    copy(0x28, length); // this starts it, and bit 9 of 0a says that it's still going on / この書き込みで始まる。0a のビット 9 は転送中であることを示す
    this.wait(0x0a, 0x0200, false);
  }

  /** Start the DSP with its ROM. It asks for a program. The mails say, in pairs:
   *  where it is in RAM, where to put it, how long it is, that there are no data to
   *  load, and at which of its instructions to begin. `greets`: the program then says
   *  that it runs, as those of games do.
   *  DSP を、その ROM から起動する。DSP はプログラムを要求してくる。メールは 2
   *  通で 1 組で、順に、プログラムの RAM 上の場所、置く場所、長さ、読み込む
   *  データがないこと、どの命令から始めるかを伝える。`greets`: ゲームのプログラム
   *  と同じように、起動したことを知らせてくる。 */
  boot(program: number, length: number, entry: number, greets = true): void {
    this.set(0x0a, 0x0801);
    this.wait(0x0a, 0x0001, false);
    this.set(0x0a, 0x0800);
    this.hear();
    const says: [number, number][] = [[0x80f3a001, program & 0x1ffffff], [0x80f3c002, 0], [0x80f3a002, length], [0x80f3b002, 0], [0x80f3d001, entry]];
    for (const [what, v] of says) {
      this.mail(what);
      this.mail(v);
    }
    if (greets) this.hear();
  }

  /** Do `what` so many times. / `what` を指定した回数だけ行う。 */
  repeat(times: number, what: () => void): void {
    this.load(TMP, times);
    this.code.push(A.mtctr(TMP));
    const top = this.code.length;
    what();
    this.code.push(A.bdnz(top - this.code.length));
  }

  /** The end: write `done` to `flag`, and stop.
   *  終わり。`flag` に `done` を書いて止まる。 */
  finish(flag: number, done: number): Uint8Array {
    this.load(ARG, flag);
    this.load(TMP, done);
    this.code.push(A.stw(TMP, 0, ARG), A.b(0));
    return bytes(this.code);
  }
}
