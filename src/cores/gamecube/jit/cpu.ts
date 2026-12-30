/**
 * Gekko recompiler, part 2: what to compile, finding it again, and noticing
 * when it is no longer true.
 *
 * Everything starts out interpreted while each place that jumps lead to counts
 * how often it was reached. At `hot` times it is compiled, together with the
 * function around it (cpu-code.ts), a batch at a time because every WebAssembly
 * module has a fixed cost.
 *
 * == Finding compiled code ==
 *
 * Every address that something was compiled for, or that compiled code calls,
 * has a slot of its own in the table of functions (module.ts). So a call to a
 * known address needs no search. The slot holds a function that says "nowhere"
 * until there is a better one.
 *
 * For all other jumps, CODE has one word per instruction in RAM. The
 * dispatcher, itself a small piece of generated Wasm, looks up the next address
 * there and calls what it finds, over and over, until the time is up or there
 * is nothing.
 *
 * == Code that changes ==
 *
 * The N64 core has to watch every store. Here a rule of the real machine helps:
 * Gekko fetches instructions from a cache that doesn't notice stores, so a
 * program that loads or changes code has to say so, with icbi. Everything else
 * that compiled code relies on also changes only through instructions that are
 * left to the interpreter. By the time it runs, no compiled function is active
 * any more, and removing some is safe.
 *
 * == Number formats that change ==
 *
 * Some instructions read numbers in a format that a register gives, and code is
 * compiled for what is in there. Games set most of these registers once, but
 * use others for whatever comes along. So when one changes, code that relies on
 * it isn't thrown away but set aside. If the old format comes back, so does the
 * code.
 *
 * == Compiled, or not quite ==
 *
 * What happens to a WebAssembly function is up to the browser. V8 (Chrome)
 * waits until it's called for the first time, and only then translates it to
 * the processor's language. So code compiled ahead of time is only half ready.
 * If hundreds of functions are called for the first time at once, as at the
 * beginning of a fight, the game stands still for a tenth of a second, even on
 * a fast PC. That's why each is called once when it's made ahead: wake().
 *
 * Gekko の再コンパイラ、その 2。何をコンパイルするかを決め、できたコードを後で
 * 見つけ出し、それが実際のプログラムと合わなくなったら気づく部分。
 *
 * 最初はすべてインタプリタで実行し、ジャンプの行き先ごとに、到達した回数を
 * 数える。`hot` 回に達したら、それを含む関数ごとコンパイルする（cpu-code.ts）。
 * WebAssembly のモジュールには 1 つごとに決まったコストがかかるので、いくつかを
 * まとめて 1 つのモジュールにする。
 *
 * == コンパイル済みコードの見つけ方 ==
 *
 * コンパイルの対象になったアドレスと、コンパイル済みコードが呼び出すアドレスに
 * は、それぞれ関数テーブル（module.ts）の専用スロットがある。そのため、アドレス
 * が分かっている呼び出しでは検索が要らない。まだコードがない間、スロットには
 * 「行き先なし」を返す関数が入っている。
 *
 * それ以外のジャンプのために、CODE には RAM の 1 命令につき 1 ワードがある。
 * ディスパッチャ（dispatcher）は、これ自体も生成した小さな Wasm で、次の
 * アドレスを CODE で引き、見つかった関数を呼ぶ。時間が来るか、何も見つから
 * なくなるまで、これを繰り返す。
 *
 * == 変更されるコード ==
 *
 * N64 のコアは、すべてのストアを監視しなければならない。こちらでは、実機の
 * 決まりが役に立つ。Gekko は命令をキャッシュから読み込むが、このキャッシュは
 * ストアに気づかない。だから、コードを読み込んだり書き換えたりするプログラム
 * は、必ず icbi でそれを知らせる。コンパイル済みコードが前提にしているほかの
 * 事柄も、インタプリタに任せている命令でしか変わらない。インタプリタが動く時点
 * では、実行中のコンパイル済み関数はもうないので、一部を取り除いても安全だ。
 *
 * == 変わる数値形式 ==
 *
 * 命令の中には、レジスタで指定された形式で数値を読むものがあり、コードはその
 * ときのレジスタの値に合わせてコンパイルされる。ゲームは、こうしたレジスタの
 * ほとんどを一度だけ設定するが、残りはその時々の用途に使い回す。そこで、値が変
 * わったときは、それを前提にしたコードを捨てずに取っておく。元の形式に戻れば、
 * そのコードもまた使う。
 *
 * == コンパイルが済んだとは限らない ==
 *
 * WebAssembly の関数をどう処理するかは、ブラウザ次第だ。V8（Chrome）は、関数が
 * 初めて呼ばれるまで待ち、そのとき初めてプロセッサの機械語に翻訳する。つまり、
 * 前もってコンパイルしたコードも、準備は半分しかできていない。対戦の始まりの
 * ように、何百もの関数が一度に初めて呼ばれると、高速な PC でもゲームが 0.1 秒
 * ほど止まる。そのため、前もって作った関数は、作ったときに 1 回ずつ呼んでおく。
 * wake()を参照。
 */

import { CODE, FPR, GQR0, LEFT, MSR, PC, RAM, RAM_BASE, RAM_MASK, RAM_SIZE, RAM_TEST, SPR, TOUCHED, XER_SO, type GameCubeMemory } from "../memory";
import { type Gekko, MSR_FP, usesFloats } from "../cpu/gekko";
import { fres, frsqrte } from "../cpu/estimate";
import { singleBits } from "../cpu/single";
import { I32, Mem, Op } from "../../n64/jit/wasm";
import { ASLEEP, compileRegion, ENTRY_BITS, IMPORTS, INTERPRET, isNative, NOWHERE, type Options, type Region, STOP } from "./cpu-code";
import { buildModule, REGION_PARAMS, REGION_RESULTS, REGION_TYPE, SLOTS } from "./module";
import { Code } from "./ops";

/** A small program may never have enough hot places to fill a module. After this many
 *  times of interpreting one of them, those that there are get compiled.
 *  小さなプログラムでは、hot な場所がモジュール 1 つ分に届かないことがある。その場合
 *  は、hot な場所をこの回数だけインタプリタで実行したら、ある分だけをコンパイルする。 */
const PATIENCE = 10_000;
/** How far back to look for the start of a function, in instructions.
 *  関数の先頭を探すとき、どこまでさかのぼるか（命令数）。 */
const LOOK_BACK = 1024;
/** The instruction that writes MSR, without its register. / MSR に書き込む命令（レジスタ番号を除く）。 */
const MTMSR = 0x7c000124;
/** The instruction that returns from a function. / 関数から戻る命令。 */
const BLR = 0x4e800020;
/** Side exits an instruction may take before it is compiled differently.
 *  1 つの命令が途中の出口（side exit）を使ってよい回数。これに達した命令は、別
 *  の方法でコンパイルされる。 */
const MOST_EXITS = 3;

/** A region that has been compiled, whether it's in use or not.
 *  コンパイル済みのリージョン（region）。使用中かどうかは問わない。 */
interface Made {
  readonly region: Omit<Region, "func">;
  /** What was asked for: see compileQueue().
   *  コンパイルの起点として渡されたアドレス。compileQueue()を参照。 */
  readonly from: readonly number[];
  readonly run: () => number;
  /** All number formats at that time. It relies on some of them.
   *  作ったときのすべての数値形式。そのうちのいくつかを前提にしている。 */
  readonly formats: ArrayLike<number>;
}
/** ... and one that is in use. / そのうち、使用中のもの。 */
interface Compiled extends Made {
  /** Its place in the table of functions. / 関数テーブルでの位置。 */
  readonly slot: number;
  /** The words of CODE that lead to it. / これにつながる CODE のワード。 */
  readonly links: { at: number; value: number }[];
  /** The instructions it was made from, by RAM word.
   *  元になった命令（RAM のワード番号）。 */
  readonly words: Uint32Array;
}
/** One that is translated, but not a function yet.
 *  翻訳は済んだが、まだ関数になっていないもの。 */
type Plan = Pick<Made, "from" | "formats"> & { readonly region: Region };
/** Regions that may be set aside at most. / 取っておけるリージョンの最大数。 */
const SHELF = 4096;

/** What a run found out that helps the next one of the same game.
 *  今回の実行で分かったことのうち、同じゲームの次の実行に役立つもの。 */
export interface Learned {
  /** Where compiling began, in this order.
   *  コンパイルを始めた場所。この順番で始めた。 */
  places: number[];
  /** See `careful` below. / 下の `careful` を参照。 */
  careful: number[];
  /** Registers with number formats, which compiled code relies on.
   *  数値形式を持つレジスタの値。コンパイル済みコードはこれを前提にしている。 */
  formats: number[];
}

export class CpuJit {
  /** Times a place is reached before it gets compiled.
   *  この回数だけ到達した場所をコンパイルする。 */
  hot = 50;
  /** Regions per module. / モジュールあたりのリージョン数。 */
  batch = 16;
  options: Options = { nested: true, exactNaN: true, hints: true, sideExits: true, limit: 800, inline: 24 };
  readonly stats = {
    regions: 0, inlined: 0, instructions: 0, modules: 0, bytes: 0, dropped: 0,
    /** Set aside, and used again later. / 取っておいた後、再び使われた数。 */
    returned: 0,
    /** Milliseconds spent compiling, in total and at most at a time. Only
     *  measured if there is a `clock`: the core itself must not look.
     *  コンパイルにかかったミリ秒数。合計と、1 回あたりの最大。`clock` がある
     *  ときだけ測る。コア自身は時計を見てはならない。 */
    time: 0, longest: 0,
    /** Instructions that were interpreted. / インタプリタで実行した命令の数。 */
    interpreted: 0,
  };
  clock: (() => number) | null = null;

  /** All compiled functions. Calls go through it, so putting another function
   *  in a slot changes where they lead.
   *  コンパイル済みの全関数。呼び出しはこのテーブルを通るので、スロットの関数を
   *  入れ替えると、呼び出しの行き先も変わる。 */
  private readonly table: WebAssembly.Table;
  /** What is in the slots that have none: a function that returns NOWHERE.
   *  関数のないスロットに入れておくもの。NOWHERE を返す関数。 */
  private readonly nowhere: () => number;
  /** Slots by address, and what is in them. 0 isn't used.
   *  アドレスごとのスロットと、各スロットの中身。0 は使わない。 */
  private readonly slots = new Map<number, number>();
  private readonly owners: (Compiled | undefined)[] = [];
  /** Regions for other number formats than the current ones.
   *  今とは違う数値形式のためのリージョン。 */
  private readonly shelf = new Map<string, Made>();
  private readonly imports: WebAssembly.ModuleImports;
  /** Run compiled code from `pc` on, for as long as there is any. Returns where
   *  to go on, with flags.
   *  `pc` から、コンパイル済みコードがある限り実行し続ける。次に進む場所を、
   *  フラグ付きで返す。 */
  private readonly dispatch: (pc: number) => number;

  /** Per RAM word: times a jump led here. / RAM のワードごと: ジャンプで到達した回数。 */
  private readonly heat = new Uint8Array(RAM_SIZE / 4);
  /** Per RAM word: 1 if some region contains it, 2 if a jump to it from
   *  outside got hot nevertheless. All parts of a function get hot at about
   *  the same time, and one region usually has them all inside. They can't
   *  be entered everywhere, but rarely need to be: only a place that gets
   *  hot all over again is given a region of its own.
   *  RAM のワードごと: いずれかのリージョンに含まれていれば 1。それでも外からの
   *  ジャンプが重なって hot になったら 2。1 つの関数の各部分はほぼ同時に hot に
   *  なり、たいてい 1 つのリージョンがそのすべてを含む。リージョンの途中のどこ
   *  からでも入れるわけではないが、その必要もめったにない。もう一度初めから hot
   *  になった場所にだけ、専用のリージョンを作る。 */
  private readonly inside = new Uint8Array(RAM_SIZE / 4);
  /** Regions by the 4 KB pages (1024 words) that they have code in. When code
   *  changes, only those of one page have to be looked at.
   *  4 KB のページ（1024 ワード）ごとに、そこにコードがあるリージョンをまとめた
   *  もの。コードが変わったとき、そのページのものだけを調べれば済む。 */
  private readonly byPage = new Map<number, Set<Compiled>>();
  /** Addresses that got hot, and wait to be compiled.
   *  hot になり、コンパイルを待っているアドレス。 */
  private queue: number[] = [];
  /** How often hot code had to be interpreted since then.
   *  その後、hot なコードをインタプリタで実行することになった回数。 */
  private waited = 0;

  constructor(private readonly cpu: Gekko, private readonly mem: GameCubeMemory) {
    // What compiled code can call. The names are those of IMPORTS.
    // コンパイル済みコードから呼べるもの。名前は IMPORTS と同じ。
    this.imports = {
      memory: mem.memory,
      read: (addr: number, size: number) =>
        size === 4 ? cpu.read32(addr) : size === 2 ? cpu.read16(addr) : cpu.read8(addr),
      write: (addr: number, size: number, v: number) => {
        if (size === 4) cpu.write32(addr, v);
        else if (size === 2) cpu.write16(addr, v);
        else cpu.write8(addr, v);
      },
      fres,
      frsqrte,
      singleBits,
      drain: () => cpu.hardware.drain?.(),
      interruptible: () => cpu.hardware.interruptible?.(),
      tidy: (first: number, second: number) => this.tidy(first, second),
    };
    const { dispatch, callUntil, nowhere, table } = this.makeRuntime();
    this.dispatch = dispatch;
    this.nowhere = nowhere;
    this.table = table;
    Object.assign(this.imports, { callUntil, table });
    cpu.onCodeChange = (addr, length) => this.changed(addr, length);
    cpu.onUnusual = (pc) => void this.careful.add(pc);
  }

  /** Compiled code found that it may have stored some wrong NaNs. For each
   *  half, a bit per register says that it was calculated (floats.ts).
   *  コンパイル済みコードが、正しくない NaN を保存したかもしれないと判断した
   *  ときに呼ぶ。引数は ps0 用と ps1 用で、計算で得た値を持つレジスタのビットが
   *  立っている（floats.ts）。 */
  private tidy(first: number, second: number): void {
    const { i32, f64 } = this.mem;
    for (let i = 0; i < 32; i++) {
      for (const [half, mask] of [[2 * i, first], [2 * i + 1, second]]) {
        const at = FPR / 8 + half;
        if (!((mask >>> i) & 1) || f64[at] === f64[at]) continue;
        i32[2 * at] = 0;
        i32[2 * at + 1] = 0x7ff80000;
      }
    }
  }

  /**
   * Run until `cycles` have passed, and on to the next checkpoint.
   *
   * Compiled code and the interpreter take turns. dispatch() returns for one of
   * three reasons: the time is up (STOP); there is an instruction that the
   * interpreter has to do (INTERPRET); or nothing is compiled at that address. In
   * the last case the interpreter goes on to the next jump, and warm() counts.
   *
   * `cycles` が経過するまで実行し、さらに次のチェックポイントまで進む。
   *
   * コンパイル済みコードとインタプリタが交代で動く。dispatch()が戻ってくる理由
   * は 3 つある。時間が来た（STOP）、インタプリタが実行しなければならない命令が
   * ある（INTERPRET）、そのアドレスにコンパイル済みコードがない。最後の場合は、
   * インタプリタが次のジャンプまで進み、warm()が回数を数える。
   */
  run(cycles: number): void {
    const { cpu } = this;
    const { i32, u32 } = this.mem;
    const left = LEFT >> 2;
    const pc = PC >> 2;
    i32[left] = cycles;
    this.checkGqrs(); // a savestate may have been loaded / ステートセーブが読み込まれたかもしれない
    for (;;) {
      // Compiled compares take it that "summary overflow" is off, as it is
      // unless a program uses the rare instructions that can set it.
      // コンパイルされた比較は、「サマリーオーバーフロー」がオフであることを
      // 前提にしている。これをオンにできる命令はめったに使われず、プログラムが
      // それを使わない限りオフのままだ。
      if (i32[XER_SO >> 2] === 0) {
        const next = this.dispatch(u32[pc]);
        u32[pc] = next & ~3;
        if (next & STOP) return;
        if (next & INTERPRET) {
          const before = i32[left];
          // Behind an instruction that can't be compiled, there is an entry
          // to go on at. A side exit has none, so go on to the next jump.
          // コンパイルできない命令の後ろには、続きから入れる入口がある。途中の
          // 出口（side exit）にはそれがないので、次のジャンプまで進む。
          const exit = this.sideExit(u32[pc]);
          if (!exit) i32[TOUCHED >> 2] = 0; // not in the middle of an idle loop / 待ちループの途中ではない
          const checkpoint = cpu.runBlock(exit ? undefined : 1);
          this.stats.interpreted += before - i32[left];
          this.checkGqrs();
          if (checkpoint && i32[left] <= 0) return;
          continue;
        }
        if (this.warm(u32[pc])) continue;
      }
      const before = i32[left];
      const checkpoint = cpu.runBlock();
      this.checkGqrs();
      this.stats.interpreted += before - i32[left];
      if (checkpoint && i32[left] <= 0) return;
    }
  }

  /** Side exits taken, by address; and instructions that took too many.
   *  途中の出口が使われた回数（アドレスごと）と、その回数が多すぎた命令。 */
  private readonly exits = new Map<number, number>();
  private readonly careful = new Set<number>();

  /**
   * Compiled code stopped at `pc`. If that is an instruction it can do, the
   * address it used wasn't in RAM. When that has happened a few times, the
   * instruction is probably there to talk to hardware, or works on data that
   * isn't aligned. The region is then compiled again, ready for it.
   *
   * コンパイル済みコードが `pc` で止まった。そこがコンパイルできる命令なら、
   * 使ったアドレスが RAM の中になかったということだ。それが何度か起きた命令は、
   * おそらくハードウェアとやり取りするためのものか、アラインされていないデータ
   * を扱うものだ。そこで、それに対応できる形でリージョンをコンパイルし直す。
   */
  private sideExit(pc: number): boolean {
    const op = this.mem.u32[(RAM + (pc & RAM_MASK)) >> 2];
    if (!isNative(op)) return false;
    // Or floating point is switched off, which is not this instruction's fault.
    // または、浮動小数点が無効になっている。それはこの命令のせいではない。
    if (usesFloats(op) && !(this.mem.u32[MSR >> 2] & MSR_FP)) return true;
    if ((op & 0xfc0007fe) === MTMSR) return true; // or the processor goes to sleep / または、スリープに入るところ
    const n = (this.exits.get(pc) ?? 0) + 1;
    this.exits.set(pc, n);
    if (n === MOST_EXITS) {
      this.careful.add(pc);
      const w = (pc & RAM_MASK) >> 2;
      for (const c of [...(this.byPage.get(w >> 10) ?? [])]) if (c.words.includes(w)) this.drop(c);
      for (const [name, { region }] of this.shelf) if (region.code.has(pc)) this.shelf.delete(name);
    }
    return true;
  }

  // ---- ahead of time / 事前のコンパイル --------------------------------------------

  private readonly places = new Set<number>();
  /** What to keep for the next run. The browser's side stores it.
   *  次の実行のために残しておくもの。保存するのはブラウザ側。 */
  get learned(): Learned {
    return { places: [...this.places], careful: [...this.careful], formats: [...this.formats] };
  }

  /** Is it time for compileAhead()? The game's code is in memory from the
   *   start, but it has to set the number formats first: when they change,
   *   code that relies on them is set aside.
   *  compileAhead()を呼んでよい時期か。ゲームのコードは最初からメモリにあるが、
   *  先にゲームが数値形式を設定する必要がある。形式が変わると、それを前提にした
   *  コードは使えなくなるからだ。 */
  hasFormats({ formats }: Learned): boolean {
    this.checkGqrs();
    return formats.every((x, i) => x === this.formats[i]);
  }

  /**
   * Compile what was hot the last time, before it's needed. Results don't
   * depend on it: interpreted and compiled code do the same. It takes a while,
   * so it's done in steps; each returns how much is done, from 0 to 1.
   *
   * 前回 hot だったものを、必要になる前にコンパイルする。インタプリタで実行して
   * もコンパイルして実行しても動作は同じなので、結果には影響しない。時間が
   * かかるので段階に分け、1 段階ごとに、どこまで済んだかを 0 から 1 で返す。
   */
  *compileAhead({ places, careful, formats }: Learned): Generator<number> {
    for (const pc of careful) this.careful.add(pc);
    const word = (pc: number): number => (pc & RAM_MASK) >> 2;
    for (const pc of places) this.heat[word(pc)] = this.hot;
    for (let i = 0; i < places.length; i += this.batch) {
      const some = places.slice(i, i + this.batch);
      // It was given a region of its own, although it's inside another one.
      // 前回、別のリージョンの中にあるのに専用のリージョンが作られた場所。
      for (const pc of some) if (this.inside[word(pc)] === 1) this.inside[word(pc)] = 2;
      this.queue.push(...some);
      const before = new Set(this.owners);
      this.flush();
      for (const c of this.owners) if (c && !before.has(c)) this.wake(c);
      yield Math.min(i + this.batch, places.length) / places.length;
    }
    yield* this.prepareFor(formats);
    // There may be no code yet at some places, or something else. They have
    // to get hot like all others.
    // まだコードがない場所や、別のコードがある場所もありうる。そこは、ほかと
    // 同じように hot になるのを待つ。
    for (const pc of places) if (!this.mem.u32[(CODE >> 2) + word(pc)]) this.heat[word(pc)] = 0;
  }

  /** The game will change to these formats later. Make another version of
   *  everything that relies on them, and set it aside until then.
   *  ゲームは後でこの形式に切り替える。形式を前提にしているものすべてについて、
   *  もう 1 つの版を作り、そのときまで取っておく。 */
  private *prepareFor(formats: readonly number[]): Generator<number> {
    const others = this.owners.filter((c) => c && [...c.region.gqrs].some((n) => c.formats[n] !== formats[n])) as Compiled[];
    for (let i = 0; i < others.length; i += this.batch) {
      this.timed(() => {
        const plans: Plan[] = [];
        for (const { from } of others.slice(i, i + this.batch)) {
          const region = this.translate(from, formats);
          if (region) plans.push({ region, from, formats });
        }
        for (const made of this.build(plans)) {
          this.wake(made);
          this.setAside(made);
        }
      });
      yield 1;
    }
  }

  /** Have the browser finish it now, by calling it with the entry that does
   *  nothing.
   *  何もしない入口で呼び出し、ブラウザに翻訳を今のうちに済ませてもらう。 */
  private wake({ run }: Made): void {
    (run as (entry: number, depth: number, left: number) => unknown)(ASLEEP, 0, 0);
  }

  /** Compile what is waiting. Call it between frames.
   *  待っているものをコンパイルする。フレームの合間に呼ぶこと。 */
  flush(): void {
    while (this.queue.length) this.compileQueue();
  }

  /** Something jumped to `pc`, where there is no compiled code. True if
   *  there is now.
   *  コンパイル済みコードのない `pc` にジャンプしてきた。ここでコードができたら
   *  true。 */
  private warm(pc: number): boolean {
    if (((pc ^ RAM_BASE) & RAM_TEST) !== 0 || (pc & RAM_MASK) >= RAM_SIZE) return false;
    const w = (pc & RAM_MASK) >> 2;
    if (this.heat[w] < this.hot) {
      if (++this.heat[w] < this.hot) return false;
      this.queue.push(pc);
      if (this.queue.length < this.batch) return false;
    } else if (this.queue.length === 0 || ++this.waited < PATIENCE) return false;
    this.waited = 0;
    this.compileQueue();
    return this.mem.u32[(CODE >> 2) + w] !== 0;
  }

  // ---- compiling / コンパイル ----------------------------------------------------

  /** The instruction at an address, or -1. / そのアドレスの命令。なければ -1。 */
  private readonly fetch = (at: number): number =>
    ((at ^ RAM_BASE) & (RAM_TEST | 3)) === 0 && (at & RAM_MASK) < RAM_SIZE ? this.mem.u32[(RAM + (at & RAM_MASK)) >> 2] : -1;

  /** compileRegion(), with what it needs to know from here.
   *  compileRegion()に、ここにある必要な情報を渡して呼ぶ。 */
  private translate(from: readonly number[], formats: ArrayLike<number>): Region | null {
    return compileRegion(
      from, this.fetch, (n) => formats[n], this.options, (at) => this.careful.has(at), (at) => this.slotOf(at), this.cpu.idleJumps,
    );
  }

  /** Make functions of them, all in one module.
   *  1 つのモジュールにまとめて、関数にする。 */
  private build(plans: readonly Plan[]): Made[] {
    if (!plans.length) return [];
    const funcs = Object.fromEntries(plans.map(({ region }, i) => [`f${i}`, region.func]));
    const bytes = buildModule({ imports: IMPORTS, funcs, memory: this.mem, hints: this.options.hints });
    const { exports } = new WebAssembly.Instance(new WebAssembly.Module(bytes), { env: this.imports });
    this.stats.modules++;
    this.stats.bytes += bytes.length;
    this.stats.regions += plans.length;
    return plans.map(({ region: { root, entries, code, gqrs, inlined }, from, formats }, i) => {
      this.stats.inlined += inlined;
      this.stats.instructions += code.size;
      return { region: { root, entries, code, gqrs, inlined }, from, formats, run: exports[`f${i}`] as () => number };
    });
  }

  /** Do it, and add the time to the statistics.
   *  実行して、かかった時間を統計に加える。 */
  private timed(work: () => void): void {
    const start = this.clock?.() ?? 0;
    work();
    const time = (this.clock?.() ?? 0) - start;
    this.stats.time += time;
    this.stats.longest = Math.max(this.stats.longest, time);
  }

  /** One module with the next few places in the queue.
   *  キューの先頭からいくつかを、1 つのモジュールにする。 */
  private compileQueue(): void {
    this.timed(() => {
      if (this.slots.size > SLOTS / 2) this.startOver();
      const roots = new Set<number>();
      for (const made of this.build(this.takeQueue(roots))) this.install(made, roots);
    });
  }

  /** The next few places in the queue, translated. Adds them to `roots`.
   *  キューの先頭からいくつかを翻訳する。そのアドレスを `roots` に加える。 */
  private takeQueue(roots: Set<number>): Plan[] {
    const { u32 } = this.mem;
    const { fetch } = this;
    const code = CODE >> 2;
    const plans: Plan[] = [];
    const formats = u32.slice((SPR >> 2) + GQR0, (SPR >> 2) + GQR0 + 8);
    while (this.queue.length && plans.length < this.batch) {
      const pc = this.queue.shift()!;
      if (u32[code + ((pc & RAM_MASK) >> 2)] || roots.has(pc)) continue;
      const w = (pc & RAM_MASK) >> 2;
      if (this.inside[w] === 1) {
        this.inside[w] = 2;
        this.heat[w] = 0;
        continue;
      }
      const first = this.slots.has(pc) ? pc : this.functionStart(pc, fetch);
      const from = first === pc ? [pc] : [first, pc];
      const region = this.translate(from, formats);
      if (!region) continue;
      this.places.add(pc);
      for (const r of from) roots.add(r);
      plans.push({ region, from, formats });
      for (const at of region.code.keys()) this.inside[(at & RAM_MASK) >> 2] ||= 1;
    }
    return plans;
  }

  /** A loop gets hot before the function it is in. Compile from the start
   *  of that, which comes after the previous one's return, usually.
   *  ループは、それを含む関数より先に hot になる。そこで、関数の先頭から
   *  コンパイルする。先頭はたいてい、前の関数のリターン命令の後ろにある。 */
  private functionStart(pc: number, fetch: (at: number) => number): number {
    for (let at = pc - 4; at > pc - LOOK_BACK * 4; at -= 4) {
      const op = fetch(at);
      if (op < 0) break;
      if (op !== BLR) continue;
      let start = at + 4;
      while (start < pc && fetch(start) === 0) start += 4;
      const w = (start & RAM_MASK) >> 2;
      return this.heat[w] && !this.mem.u32[(CODE >> 2) + w] ? start : pc;
    }
    return pc;
  }

  /** The slot for code that starts at `pc`, or 0 if it can't have one.
   *  `pc` から始まるコードのスロット。持てない場合は 0。 */
  private slotOf(pc: number): number {
    if (((pc ^ RAM_BASE) & (RAM_TEST | 3)) !== 0 || (pc & RAM_MASK) >= RAM_SIZE) return 0;
    let slot = this.slots.get(pc);
    if (slot !== undefined) return slot;
    if (this.slots.size >= SLOTS - 1) return 0;
    this.slots.set(pc, (slot = this.slots.size + 1));
    // Until now, some region may have had this address inside. That can't be
    // called through a slot, so the address has to get hot again, and then gets
    // a region of its own.
    // これまでは、このアドレスを途中に含むリージョンがあったかもしれない。途中
    // の場所はスロットを通しては呼べないので、もう一度 hot になるのを待って、
    // 専用のリージョンを作る。
    const w = (pc & RAM_MASK) >> 2;
    if (this.inside[w]) {
      this.inside[w] = 2;
      this.heat[w] = 0;
      this.mem.u32[(CODE >> 2) + w] = 0;
    }
    return slot;
  }

  /** Forget everything. A game would have to load a lot of code for this.
   *  すべて破棄する。ここに来るのは、ゲームが大量のコードを読み込んだ場合だけ
   *  だ。 */
  private startOver(): void {
    for (const c of this.owners) if (c) this.drop(c);
    this.shelf.clear(); // its calls go to slots, which will be others
                        // 中の呼び出しはスロットを指しているが、その割り当てが変わる
    this.slots.clear();
    this.owners.length = 0;
  }

  /**
   * Put a region to use: its function into the table, for direct calls, and its
   * entries into CODE, for the dispatcher. `roots` are the addresses that
   * something is being compiled for right now. Those may be taken over from
   * another region that has them inside, others not.
   *
   * リージョンを使えるようにする。関数をテーブルに入れて直接呼び出せるよう
   * にし、入口を CODE に書いてディスパッチャが見つけられるようにする。`roots`
   * は、今コンパイルしている対象のアドレス。それらについては、途中に含んでいる
   * 別のリージョンから入口を引き継いでよい。ほかのアドレスでは引き継がない。
   */
  private install(made: Made, roots: ReadonlySet<number>): void {
    const { region, run } = made;
    const { u32 } = this.mem;
    const slot = this.slotOf(region.root);
    const before = this.owners[slot];
    if (before) this.drop(before);
    this.table.set(slot, run);
    const links: Compiled["links"] = [];
    for (const { pc, entry } of region.entries) {
      const at = (CODE + (pc & RAM_MASK)) >> 2;
      if (entry >= 1 << ENTRY_BITS || (u32[at] && !roots.has(pc))) continue;
      const value = (slot << ENTRY_BITS) | entry;
      u32[at] = value;
      links.push({ at, value });
    }
    const words = Uint32Array.from(region.code.keys(), (pc) => (pc & RAM_MASK) >>> 2);
    const compiled: Compiled = { ...made, slot, links, words };
    this.owners[slot] = compiled;
    for (const w of words) {
      const page = w >> 10;
      let here = this.byPage.get(page);
      if (!here) this.byPage.set(page, (here = new Set()));
      here.add(compiled);
    }
  }

  /**
   * The parts that are the same for all regions. In TypeScript:
   *
   *   dispatch(pc) {
   *     let left = LEFT;
   *     while (isRam(pc) && CODE[pc]) {
   *       [pc, left] = table[CODE[pc] >>> 10](CODE[pc] & 1023, 0, left);
   *       if (pc & 3) break;           // time is up, or needs interpreting
   *     }
   *     LEFT = left;
   *     return pc;
   *   }
   *
   * and callUntil(pc, back, depth, left), which does the same but also stops
   * when it gets to `back`: the rest of a guest call, RegionCompiler.call().
   *
   * It is WebAssembly, too, because a call from there to a compiled function is
   * cheaper than one from JavaScript, which would also get the two results
   * as a new array each time. The third function is `nowhere`, the first thing
   * in every slot.
   *
   * すべてのリージョンに共通の部分。TypeScript で書くと次のようになる。
   *
   *   dispatch(pc) {
   *     let left = LEFT;
   *     while (isRam(pc) && CODE[pc]) {
   *       [pc, left] = table[CODE[pc] >>> 10](CODE[pc] & 1023, 0, left);
   *       if (pc & 3) break;           // 時間が来たか、インタプリタが必要
   *     }
   *     LEFT = left;
   *     return pc;
   *   }
   *
   * もう 1 つは callUntil(pc, back, depth, left)で、同じことをするが、`back` に
   * 着いたときにも止まる。ゲストの呼び出しの残りを受け持つ。
   * RegionCompiler.call()を参照。
   *
   * これらも WebAssembly にしてあるのは、そこからコンパイル済みの関数を呼ぶ
   * ほうが、JavaScript から呼ぶより安く済むからだ。JavaScript では、2 つの結果
   * を受け取るたびに新しい配列もできる。3 つ目の関数は `nowhere` で、どの
   * スロットにも最初はこれが入っている。
   */
  private makeRuntime(): {
    dispatch: (pc: number) => number; callUntil: () => number; nowhere: () => number; table: WebAssembly.Table;
  } {
    /** The loop. `left` and `back` are locals, and `depth` pushes the depth.
     *  ループの本体。`left` と `back` はローカル変数で、`depth` は深さを
     *  スタックに積む。 */
    const follow = (f: Code, left: number, depth: () => void, back: number | null): void => {
      const pc = 0;
      const found = f.local(I32);
      const done = f.block();
      const again = f.loop();
      // A flag in the lowest two bits looks like an address that isn't aligned, so
      // one test finds both.
      // 下位 2 ビットのフラグは、アラインされていないアドレスのように見える。
      // だから、1 回のテストで両方が見つかる。
      f.get(pc).i32(RAM_BASE).op(Op.i32_xor).tee(found).i32(RAM_TEST | 3).op(Op.i32_and).brIf(done);
      f.get(found).mem(Mem.i32_load, CODE).tee(found).op(Op.i32_eqz).brIf(done);
      f.get(found).i32((1 << ENTRY_BITS) - 1).op(Op.i32_and);
      depth();
      f.get(left).get(found).i32(ENTRY_BITS).op(Op.i32_shr_u).callIndirect(REGION_TYPE).set(left).set(pc);
      if (back !== null) f.get(pc).get(back).op(Op.i32_eq).brIf(done);
      f.br(again).end().end();
    };
    const dispatch = new Code([I32], [I32]);
    const left = dispatch.local(I32);
    dispatch.i32(0).mem(Mem.i32_load, LEFT).set(left);
    follow(dispatch, left, () => dispatch.i32(0), null);
    dispatch.i32(0).get(left).mem(Mem.i32_store, LEFT).get(0);
    const callUntil = new Code([I32, I32, I32, I32], [I32, I32]);
    follow(callUntil, 3, () => callUntil.get(2).i32(1).op(Op.i32_add), 1);
    callUntil.get(0).get(3);
    const nowhere = new Code(REGION_PARAMS, REGION_RESULTS).i32(NOWHERE).get(2);
    const bytes = buildModule({ imports: [], funcs: { dispatch, callUntil, nowhere }, memory: this.mem, makeTable: "nowhere" });
    return new WebAssembly.Instance(new WebAssembly.Module(bytes), { env: this.imports }).exports as never;
  }

  // ---- what compiled code depends on / コンパイル済みコードが前提にしているもの ----

  /** The program says that code may have changed.
   *  コードが変わったかもしれないと、プログラムが知らせてきた。 */
  private changed(addr: number, length: number): void {
    if (((addr ^ RAM_BASE) & RAM_TEST & ~0x40000000) !== 0) return;
    const first = (addr & RAM_MASK) >> 2;
    const last = ((addr & RAM_MASK) + length - 1) >> 2;
    for (let page = first >> 10; page <= last >> 10; page++) {
      for (const c of this.byPage.get(page) ?? []) if (c.words.some((w) => w >= first && w <= last)) this.drop(c);
    }
    this.heat.fill(0, first, last + 1);
    // The new code may behave differently, so forget what was noted about the
    // old.
    // 新しいコードの動作は違うかもしれないので、古いコードについての記録は
    // 消す。
    for (let w = first; w <= last && this.careful.size + this.exits.size > 0; w++) {
      this.careful.delete((RAM_BASE | (w << 2)) >>> 0);
      this.exits.delete((RAM_BASE | (w << 2)) >>> 0);
    }
  }

  /** The number formats that regions in use were made for.
   *  使用中のリージョンが前提にしている数値形式。 */
  private readonly formats = new Uint32Array(8);
  /** Have they changed? Then exchange those regions that rely on them. To be
   *  called whenever the interpreter has done something, as only that can change
   *  a GQR.
   *  形式が変わったか。変わっていたら、それを前提にしているリージョンを
   *  入れ替える。GQR を変えられるのはインタプリタだけなので、インタプリタが何か
   *  を実行するたびに呼ぶこと。 */
  private checkGqrs(): void {
    const at = (SPR >> 2) + GQR0;
    let changed = false;
    for (let i = 0; i < 8; i++) {
      const now = this.mem.u32[at + i];
      if (now === this.formats[i]) continue;
      this.formats[i] = now;
      changed = true;
    }
    if (!changed) return;
    const fits = ({ region, formats }: Made): boolean => {
      for (const n of region.gqrs) if (formats[n] !== this.formats[n]) return false;
      return true;
    };
    for (const c of this.owners) {
      if (!c || fits(c)) continue;
      this.drop(c);
      this.setAside(c);
    }
    for (const [name, made] of this.shelf) {
      if (!fits(made)) continue;
      this.shelf.delete(name);
      this.putBack(made);
    }
  }

  /** Keep a region that isn't in use, by its address and formats.
   *  使っていないリージョンを、アドレスと形式で引けるように取っておく。 */
  private setAside({ region, from, run, formats }: Made): void {
    if (this.shelf.size >= SHELF) this.shelf.clear();
    // Of two for the same formats, the newer one is as good.
    // 同じ形式のものが 2 つあれば、新しいほうで足りる。
    this.shelf.set([region.root, ...Array.from(region.gqrs, (n) => formats[n])].join(), { region, from, run, formats });
  }

  /** Use one of those again. / 取っておいたものを再び使う。 */
  private putBack(made: Made): void {
    // The code may have changed since: changed() only looks at regions in use.
    // 取っておいた間にコードが変わったかもしれない。changed()は使用中の
    // リージョンしか調べない。
    if (!this.isCurrent(made)) return;
    this.install(made, new Set(made.from));
    for (const pc of made.region.code.keys()) this.inside[(pc & RAM_MASK) >> 2] ||= 1;
    this.stats.returned++;
  }

  /** Are its instructions still those in RAM? / その命令は、今も RAM にあるものと同じか。 */
  private isCurrent({ region }: Made): boolean {
    for (const [pc, op] of region.code) if (this.fetch(pc) !== op) return false;
    return true;
  }

  /** A save state was loaded, and all of RAM may be different. Mostly it's the same program
   *  as before, so look at each region, and keep those that are still right.
   *  ステートが読み込まれ、RAM のすべてが変わったかもしれない。ただし、たいていは前と同じ
   *  プログラムなので、リージョンを 1 つずつ調べ、今も正しいものは残す。 */
  loaded(): void {
    for (const c of this.owners) if (c && !this.isCurrent(c)) this.drop(c);
  }

  /** Take a region out of use. All its instructions can get hot again.
   *  リージョンを使用中から外す。その中の命令は、すべてまた hot になれる。 */
  private drop(c: Compiled): void {
    if (this.owners[c.slot] !== c) return; // done already / もう外してある
    const { u32 } = this.mem;
    for (const { at, value } of c.links) {
      if (u32[at] === value) u32[at] = 0;
      this.heat[at - (CODE >> 2)] = 0;
    }
    for (const w of c.words) {
      this.heat[w] = 0;
      this.inside[w] = 0;
      this.byPage.get(w >> 10)?.delete(c);
    }
    this.table.set(c.slot, this.nowhere);
    this.owners[c.slot] = undefined;
    this.stats.dropped++;
  }
}
