/**
 * Decides which programs of the DSP are compiled, and runs them. How they are
 * translated is in code.ts.
 *
 * A program begins in the interpreter. Compiling costs a few milliseconds, and some
 * programs only run once, for instance to unlock a memory card. When enough
 * instructions have been interpreted, all of the program becomes one function.
 *
 * Not all of its code can be found by looking at it: a jump may take its address
 * from a table. When the function has no entry for an address, it returns, and
 * the interpreter goes on until there is one. The address is noted, and if that costs
 * too much time, the program is compiled again, with these entries.
 *
 * Games swap programs, so those that aren't in use are kept, and are recognized by their
 * instructions.
 *
 * DSP のどのプログラムをコンパイルするかを決め、実行する。変換の方法は code.ts に
 * ある。
 *
 * プログラムは、最初はインタプリタで動く。コンパイルには数ミリ秒かかり、メモリーカード
 * のロック解除のように、1 回しか動かないプログラムもあるため。インタプリタで十分な数の
 * 命令を実行したら、プログラム全体を 1 つの関数にする。
 *
 * コードは、見るだけですべて見つかるとは限らない。ジャンプ先のアドレスを表から取り出す
 * こともある。関数にそのアドレスの入り口がなければ、関数は戻り、入り口のある場所に着く
 * までインタプリタで続ける。そのアドレスは控えておき、これに時間がかかりすぎるように
 * なったら、その入り口も加えてコンパイルし直す。
 *
 * ゲームはプログラムを入れ替えるので、使っていないものも残しておき、命令の内容で見分ける。
 */

import { Outline, Reason, Writer } from "./code";
import type { DspInterpreter } from "./interpreter";
import { At, LEVELS, R, RAM_WORDS, ROM, Signal } from "./state";

/** Instructions to interpret before compiling. After that, twice as many each time.
 *  コンパイルする前に、インタプリタで実行する命令の数。その後は、毎回 2 倍になる。 */
const WARM = 20_000;
/** Programs to keep. / 残しておくプログラムの数。 */
const KEPT = 6;

class Program {
  readonly code: Uint16Array<ArrayBuffer>;
  /** Behind the last instruction. / 最後の命令の後ろ。 */
  readonly size: number;
  /** Where execution has arrived from somewhere that isn't in the instructions. At first,
   *  the handlers for exceptions, two words each.
   *  命令を見てもわからない所から、実行が移ってきた場所。最初は例外のハンドラだけで、2
   *  ワードずつある。 */
  readonly found = new Set(Array.from({ length: 8 }, (_, i) => 2 * i));
  /** Instructions that were interpreted, and how many are too many.
   *  インタプリタで実行した命令の数と、その上限。 */
  interpreted = 0;
  limit = WARM;

  run: ((entry: number, budget: number) => number) | null = null;
  outline: Outline | null = null;
  entries: Uint16Array = new Uint16Array(RAM_WORDS);

  constructor(code: Uint16Array) {
    this.code = Uint16Array.from(code);
    let size = code.length;
    while (size && !code[size - 1]) size--;
    this.size = size;
  }
}

export class DspJit {
  private programs: Program[] = [];
  private current: Program | null = null;
  /** The entries of the current program, for compiled code.
   *  今のプログラムの入り口。コンパイルしたコードが使う。 */
  private readonly entries: Uint16Array;
  private readonly imports: WebAssembly.Imports;
  /** For tests: false if nothing is to be compiled. / テスト用: false なら何もコンパイルしない。 */
  enabled = true;
  /** How often something was compiled. / コンパイルした回数。 */
  compiled = 0;

  constructor(private readonly dsp: DspInterpreter) {
    this.entries = new Uint16Array(dsp.memory.buffer, At.Entries, RAM_WORDS);
    this.imports = {
      env: {
        memory: dsp.memory,
        load: (address: number) => dsp.load(address),
        store: (address: number, v: number) => dsp.store(address, v),
      },
    };
  }

  /** The instructions have changed. / 命令が書き換わった。 */
  changed(): void {
    this.current = null;
  }

  /** The same as DspInterpreter.run(), and it stops at the same place.
   *  DspInterpreter.run()と同じ動作で、同じ場所で止まる。 */
  run(count: number): number {
    const { dsp } = this;
    let done = 0;
    let arrived = true;
    while (dsp.pc < ROM && !dsp.halted) {
      if (dsp.waiting) dsp.except();
      const program = this.current ?? this.find();
      const entry = dsp.pc < RAM_WORDS ? program.entries[dsp.pc] : 0;
      let ran = 0;
      let jumped = false;
      if (entry && this.knowsLoops(program)) {
        ran = program.run!(entry, count - done);
        done += ran;
        dsp.pc = dsp.signals[Signal.Pc];
        jumped = dsp.signals[Signal.Reason] === Reason.Jump;
      } else if (arrived) program.found.add(dsp.pc);
      if (!ran) { // also if the first instruction there isn't compiled
                  // そこにある最初の命令がコンパイルされていない場合も含む
        dsp.step();
        done++;
        jumped = dsp.jumped;
        if (++program.interpreted >= program.limit && this.enabled) this.compile(program);
      }
      if (jumped && done >= count) break;
      arrived = jumped || ran > 0;
    }
    return done;
  }

  /** Compiled code only looks for the ends of loops that it knows.
   *  コンパイルしたコードは、知っているループの終わりしか調べない。 */
  private knowsLoops({ outline }: Program): boolean {
    const { r, stacks, depths } = this.dsp;
    const known = (end: number): boolean => end === 0 || outline!.loops.has(end);
    if (r[R.LoopCount] && !known(r[R.LoopEnd])) return false;
    for (let i = Math.min(depths[R.LoopEnd - R.Calls], LEVELS) - 1; i > 0; i--) {
      if (!known(stacks[LEVELS * (R.LoopEnd - R.Calls) + i])) return false;
    }
    return true;
  }

  private find(): Program {
    const { code } = this.dsp;
    const program = this.programs.find((p) => p.code.every((op, i) => op === code[i])) ?? new Program(code);
    this.programs = [program, ...this.programs.filter((p) => p !== program)].slice(0, KEPT);
    this.entries.set(program.entries);
    return (this.current = program);
  }

  /** For tests: compile now, with an entry where the DSP is.
   *  テスト用: 今すぐコンパイルする。DSP が今いる場所を入り口に加える。 */
  compileHere(): void {
    const program = this.find();
    program.found.add(this.dsp.pc);
    this.compile(program);
  }

  /** Compile a program, if something has been found since the last time.
   *  プログラムをコンパイルする。前回から新しく見つかったものがある場合だけ。 */
  private compile(program: Program): void {
    program.interpreted = 0;
    if (program.outline && [...program.found].every((a) => program.entries[a] || a >= program.size)) return;
    program.limit *= 2;
    program.outline = new Outline(program.code, program.size, program.found);
    const { bytes, entries } = Writer.write(program.outline, program.code);
    const { exports } = new WebAssembly.Instance(new WebAssembly.Module(bytes), this.imports);
    program.run = exports.run as Program["run"];
    program.entries = entries;
    this.entries.set(entries);
    this.compiled++;
  }
}
