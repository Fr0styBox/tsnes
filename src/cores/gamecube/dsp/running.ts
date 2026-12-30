/**
 * A sound program that is run, instruction by instruction, on our DSP. This works
 * for any program, but takes much more time than one that is rebuilt in TypeScript,
 * as AX and the "Zelda" program are (../sound/). So it's for all others.
 *
 * == When it runs ==
 *
 * The real DSP works at the same time as the main processor. Here they take turns:
 * a slice of the DSP's work is done all at once, and the next one is due when the
 * main processor has come as far (Voice.later).
 *
 * A DSP spends most of its life waiting: it looks again and again whether there is mail, or
 * whether a handler for it has left something in memory. To do that for real would
 * cost more time than all sounds together. So if a program hasn't changed anything for a
 * while, waits() has a closer look. If it's back where it was, with the same in all
 * registers, it will do the same for ever, until something from outside happens. Then it
 * isn't run at all (`asleep`).
 *
 * == The next program ==
 *
 * A program can load another one: it puts addresses into registers and jumps into
 * the ROM. If the new one is among those that are rebuilt, that takes over (`Host`).
 *
 * サウンドプログラムを、こちらの DSP で 1 命令ずつ実行する。どんなプログラムでも動く
 * が、AX や「Zelda」プログラムのように TypeScript で作り直したもの（../sound/）より、
 * ずっと時間がかかる。そのため、それ以外のプログラムに使う。
 *
 * == いつ実行するか ==
 *
 * 実際の DSP は、メインプロセッサと同時に動く。ここでは交代で実行する。DSP の仕事を
 * 一区切り分まとめて済ませ、メインプロセッサが同じ時刻まで進んだら、次の分を実行する
 * （Voice.later）。
 *
 * DSP は、ほとんどの時間を待つことに使っている。メールが来ていないか、メールのハンドラが
 * メモリに何か残していないかを、繰り返し調べる。まともに実行すると、すべての音を作るよ
 * り時間がかかる。そこで、プログラムがしばらく何も変更していなければ、waits()でくわし
 * く調べる。元の場所に戻ってきて、全レジスタの値も同じなら、外から何かが起きるまで、永
 * 久に同じことを繰り返す。その間はまったく実行しない（`asleep`）。
 *
 * == 次のプログラム ==
 *
 * プログラムは、別のプログラムを読み込むことができる。アドレスをレジスタに入れて、
 * ROM にジャンプする。新しいものが、作り直してあるプログラムなら、そちらに引き継ぐ
 * （`Host`）。
 */

import type { StateReader, StateWriter } from "../../shared/serialize";
import type { GameCubeMemory } from "../memory";
import { makeFilters } from "../sound/filters";
import type { Program, Voice } from "../sound/program";
import { DspJit } from "./compiler";
import { DspInterpreter, Exception } from "./interpreter";
import { copyIn, DspPorts } from "./ports";
import { Entry, mixing } from "./rom";
import { At, R, RAM_WORDS, ROM, Signal, TABLE } from "./state";

/** Where a program is in RAM, where it goes, and how it begins. The first is what
 *  the ROM is told in mails, or in registers. Lengths are in bytes.
 *  プログラムが RAM のどこにあり、どこに置き、どこから始めるか。ROM には、メールか
 *  レジスタで伝えられる。長さはバイト単位。 */
export interface Load {
  from: number;
  length: number;
  to: number;
  entry: number;
  /** The same for its data, if there are any. / データがあれば、その場所と長さ。 */
  data: number;
  dataLength: number;
  dataTo: number;
}

/** What a running program needs from ../hw/dsp.ts.
 *  実行中のプログラムが ../hw/dsp.ts に求めるもの。 */
export interface Host {
  /** The program loads another. True: somebody else runs that one.
   *  プログラムが別のものを読み込む。true: 新しいほうは、ほかで実行する。 */
  takeOver(load: Load): boolean;
  /** Back to the ROM's start. / ROM の先頭に戻る。 */
  restart(): void;
  /** Something that isn't built. / 未対応のものがあった。 */
  unknown(what: string): void;
}

/** The main processor has six cycles in one of the DSP.
 *  DSP の 1 サイクルは、メインプロセッサの 6 サイクル。 */
const CYCLES = 6;
/** Instructions in a slice: 50 microseconds. / 一区切りの命令数。50 マイクロ秒分。 */
const SLICE = 4000;
/** After so many without a change, look if the program only waits; and the longest loop
 *  that can be recognized.
 *  これだけの命令で何も変わらなければ、待っているだけかどうか調べる。続いて、見分けられる
 *  ループの最大の長さ。 */
const PART = 1000;
const LONGEST_WAIT = 100;

export class RunningProgram implements Program {
  readonly takesAllMail = true;
  readonly dsp = new DspInterpreter();
  readonly jit = new DspJit(this.dsp);
  readonly ports: DspPorts;
  /** The program waits for something from outside. / プログラムが外からの何かを待っている。 */
  asleep = false;
  /** All registers and stacks, now and at another time. / 全レジスタとスタックの、今の値と、
   *  別の時点での値。 */
  private readonly now = new Int32Array(this.dsp.memory.buffer, At.Registers, (At.Depths + 4 - At.Registers) / 4);
  private readonly then = new Int32Array(this.now.length);
  /** Instructions so far, and slices. / これまでの命令数と、区切りの数。 */
  instructions = 0;
  lists = 0;

  constructor(private readonly mem: GameCubeMemory, aram: Uint8Array, private readonly voice: Voice, private readonly host: Host) {
    this.ports = this.dsp.ports = new DspPorts(this.dsp, mem, aram, voice);
    this.ports.onCode = () => this.jit.changed();
    this.setTable(makeFilters());
  }

  /** The ROM with tables. / 表の入った ROM の内容。 */
  setTable(words: Int16Array): void {
    this.dsp.data.set(words, TABLE);
  }

  /** Has the last mail been left in the mailbox? / 前のメールが、まだ箱に残っているか。 */
  get unread(): boolean {
    return this.ports.unread;
  }

  /** Load a program as the ROM does, and begin. / ROM と同じようにプログラムを読み込んで始める。 */
  begin(load: Load): void {
    this.dsp.reset();
    this.ports.reset();
    this.asleep = false;
    this.copy(load);
    this.start();
  }
  private copy({ from, length, to, entry, data, dataLength, dataTo }: Load): void {
    const { dsp, mem } = this;
    if (dataLength) copyIn(mem, data, dsp.data, dataTo, dataLength >> 1);
    if (length) copyIn(mem, from, dsp.code, to, length >> 1);
    this.ports.onCode();
    dsp.pc = entry;
  }

  start(): void {
    this.voice.later(CYCLES);
  }
  hear(mail: number): void {
    this.ports.receive(mail);
    this.wake();
  }
  nudge(): void {
    this.dsp.waiting |= 1 << Exception.Nudge;
    this.wake();
  }
  /** The main processor has taken a mail. / メインプロセッサがメールを受け取った。 */
  taken(): void {
    this.ports.taken();
    this.wake();
  }
  private wake(): void {
    if (!this.asleep) return;
    this.asleep = false;
    this.voice.later(CYCLES);
  }

  /** The next slice. / 次の一区切り。 */
  due(): void {
    const { dsp, jit } = this;
    let done = 0;
    let part = 0; // instructions since `Changed` was cleared / `Changed` を消してからの命令数
    dsp.signals[Signal.Changed] = 0;
    while (done < SLICE && !this.asleep && !dsp.halted) {
      if (dsp.pc >= ROM) {
        const cycles = this.rom();
        if (!cycles) return;
        done += cycles;
        continue;
      }
      const ran = jit.run(PART);
      done += ran;
      part += ran;
      if (part < PART) continue;
      if (!dsp.signals[Signal.Changed]) this.asleep = this.waits();
      dsp.signals[Signal.Changed] = part = 0;
    }
    this.instructions += done;
    if (!this.asleep && !dsp.halted) this.voice.later(done * CYCLES);
  }

  /** Does the program do the same again and again, without changing anything?
   *  プログラムは、何も変えずに同じことを繰り返しているだけか。 */
  private waits(): boolean {
    const { dsp, now, then } = this;
    then.set(now);
    const { pc } = dsp;
    for (let i = 0; i < LONGEST_WAIT; i++) {
      if (dsp.waiting) dsp.except();
      dsp.step();
      if (dsp.signals[Signal.Changed] || dsp.pc >= ROM || dsp.halted) return false;
      if (dsp.pc === pc && now.every((v, k) => v === then[k])) return true;
    }
    return false;
  }

  /** The program has entered the ROM. Returns the cycles that this takes, or 0 if
   *  it doesn't go on here.
   *  プログラムが ROM に入った。かかるサイクル数を返す。ここでの実行が終わるなら 0。 */
  private rom(): number {
    const { dsp, host } = this;
    const { r } = dsp;
    const cycles = mixing(dsp, dsp.pc);
    if (cycles) return cycles;
    if (dsp.pc === Entry.Load) {
      // This is how AX and others leave their last mails. If there is no new data, the
      // old one stays.
      // AX などは、最後のメールの内容をこのようにレジスタに残す。新しいデータがなけれ
      // ば、前のデータが残る。
      const load: Load = {
        from: ((r[R.Ix] << 16) | r[R.Ix + 1]) >>> 0, to: r[R.Ix + 2], length: r[R.Ix + 3], entry: r[R.Ar],
        data: ((r[R.AxH] << 16) | r[R.AxL]) >>> 0, dataLength: r[R.AxL + 1], dataTo: r[R.AxH + 1],
      };
      if (host.takeOver(load)) return 0;
      this.copy(load);
      return load.length + load.dataLength;
    }
    if (dsp.pc !== Entry.Start) host.unknown(`routine ${dsp.pc.toString(16)} in the DSP's ROM`);
    host.restart();
    return 0;
  }

  /** Data and instructions, registers and all else that is behind them in the DSP's
   *  memory (state.ts). The table between data and instructions never changes.
   *  データと命令、そして DSP のメモリでその後ろにあるレジスタなどすべて（state.ts）。
   *  データと命令の間にある表は変わらない。 */
  private get parts(): Uint8Array[] {
    const { buffer } = this.dsp.memory;
    return [new Uint8Array(buffer, At.Data, 2 * RAM_WORDS), new Uint8Array(buffer, At.Code, At.Ports + 0x200 - At.Code)];
  }
  saveState(w: StateWriter): void {
    for (const part of this.parts) w.bytes(part);
    w.u32(this.dsp.pc);
    w.bool(this.dsp.halted);
    w.bool(this.asleep);
    this.ports.saveState(w);
  }
  loadState(r: StateReader): void {
    for (const part of this.parts) r.bytes(part);
    this.dsp.pc = r.u32();
    this.dsp.halted = r.bool();
    this.asleep = r.bool();
    this.ports.loadState(r);
    this.jit.changed();
  }
}
