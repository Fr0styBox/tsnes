/**
 * Programs to measure the CPU compiler with. They are generated here, so
 * that the benchmark page needs no files and nobody's game.
 *
 * == Tight loops ==
 *
 * What compilers are usually measured with, and what matters least: a few
 * instructions over and over, always in the processor's fastest cache.
 *
 * == The wide program ==
 *
 * A game doesn't sit in a loop. In each frame it goes through its objects
 * and runs a different bit of code for each: hundreds of kilobytes of it,
 * most of it once or twice. The processor then waits for instructions to
 * arrive from slower memory more than it calculates, and compiled code is
 * several times larger than the original. So this program has thousands of
 * functions that look like what a C++ compiler makes of game code: a stack
 * frame, saved registers, an object pointer, loads and stores of its
 * fields, a condition every few instructions, short loops, some vector
 * math, and calls to smaller functions, some through a table.
 *
 * It is still not a game: the mix of instructions is an estimate. For the real
 * thing, see game.ts.
 *
 * "medium" is the same with fewer functions: small enough to be compiled as a
 * whole within seconds, and still too big for the fastest cache.
 *
 * asm.ts has the functions that make the instructions.
 *
 * CPU コンパイラの速度を測るためのプログラム。ここで生成するので、ベンチマーク
 * のページには、外部のファイルも誰かの作ったゲームも要らない。
 *
 * == 小さなループ ==
 *
 * コンパイラの測定によく使われるが、重要度は最も低い。少数の命令を何度も
 * 繰り返すだけで、常にプロセッサの最も速いキャッシュに収まっている。
 *
 * == 大きなプログラム（wide） ==
 *
 * ゲームは 1 つのループにとどまらない。フレームごとにオブジェクトを順に処理し、
 * オブジェクトごとに違うコードを実行する。その量は数百 KB に及び、ほとんどは 1
 * 回か 2 回しか実行されない。そうなると、プロセッサは計算している時間より、遅い
 * メモリから命令が届くのを待つ時間のほうが長くなる。しかも、コンパイル後の
 * コードは元のコードの数倍の大きさになる。そこでこのプログラムは、C++
 * コンパイラがゲームのコードから作るものに似せた関数を、何千個も持っている。
 * 中身は、スタックフレーム、レジスタの退避、オブジェクトへのポインタ、その
 * フィールドのロードとストア、数命令ごとの条件分岐、短いループ、少しのベクトル
 * 計算、そして小さな関数の呼び出し（一部はテーブル経由）。
 *
 * それでも、ゲームそのものではない。命令の割合は推定によるもの。実際のゲームで
 * 測るには game.ts を使う。
 *
 * "medium"は、関数の数を減らした同じプログラム。数秒で全体をコンパイルできる大
 * きさだが、最も速いキャッシュにはまだ収まらない。
 *
 * 命令を作る関数は asm.ts にある。
 */

import { GPR, GQR0, LR, RAM, RAM_MASK, SPR, FPR } from "../memory";
import type { Gekko } from "../cpu/gekko";
import {
  add, addi, b, bc, BCTRL, bdnz, bf, bl, BLR, bt, cmplwi, cmpw, cmpwi, EQ, fadds, fcmpo, fmadds, fmuls, fsubs, GT, lbz, lfs,
  lfsx, lhz, li, lis, LT, lwz, lwzx, mflr, mr, mtctr, mtlr, mullw, ori, ps, psq_l, psq_st, rlwinm, srawi, stb, stfs, sth,
  stw, stwu, subf, xor,
} from "./asm";

// Where things are in the 24 MB of memory, which programs see at 0x80000000.
// 24 MB のメモリのどこに何を置くか。プログラムからは、メモリは 0x80000000 以降
// に見える。
const CODE = 0x80010000;
const DATA = 0x80800000;
/** It grows towards lower addresses. / アドレスの小さいほうへ伸びていく。 */
const STACK = 0x80780000;

export interface Program {
  readonly name: string;
  /** One line for people. / 人が読むための 1 行の説明。 */
  readonly about: string;
  /** Put it in memory, ready to run. It never ends.
   *  メモリに置き、実行できる状態にする。プログラムは終わることがない。 */
  load(cpu: Gekko): void;
}

/** Repeatable numbers: every device has to run the same program.
 *  再現性のある乱数。どの機器でも同じプログラムを実行する必要がある。 */
class Random {
  constructor(private s: number) {}
  /** From 0 to n - 1. / 0 から n - 1 まで。 */
  below(n: number): number {
    this.s = (Math.imul(this.s, 1664525) + 1013904223) >>> 0;
    return (this.s >>> 8) % n;
  }
  pick<T>(a: readonly T[]): T {
    return a[this.below(a.length)];
  }
}

/** Put a program into empty memory, and set the registers so that it begins
 *  with instruction number `entry`.
 *  空のメモリにプログラムを置き、`entry` 番目の命令から始まるようにレジスタを
 *  設定する。 */
function start(cpu: Gekko, code: readonly number[], entry = 0): void {
  cpu.powerOn();
  const { u32, i32 } = cpu.mem;
  u32.fill(0, RAM >> 2, (RAM + (24 << 20)) >> 2);
  u32.set(code, (RAM + (CODE & RAM_MASK)) >> 2);
  for (let i = 0; i < 8; i++) u32[(SPR >> 2) + GQR0 + i] = 0; // plain floats / 変換なしの float
  i32[(GPR >> 2) + 1] = STACK;
  i32[LR >> 2] = CODE;
  cpu.pc = CODE + 4 * entry;
  cpu.onCodeChange(0x80000000, 24 << 20); // forget what was compiled before
                                          // 以前にコンパイルしたものを捨てる
}

/** 3x4 matrices times points, as in the SDK's math library: all paired
 *  singles, as skinned characters would keep it busy.
 *  3x4 行列と点の積。SDK の数学ライブラリと同じように、すべてペアードシングル
 *  （paired singles）で計算する。骨格に合わせて変形するキャラクター（skinned）
 *  を動かすときに、プロセッサが追われる計算。 */
const matrix: Program = {
  name: "matrix",
  about: "transform points with paired singles",
  load(cpu) {
    const loop = [
      psq_l(0, 0, 4), psq_l(1, 8, 4, 1), // x y, z 1
      ps(6, 2, 0, 0, 25), // ps_mul   f6 = m00 m01 * x y
      ps(8, 4, 0, 0, 25), // ps_mul   f8 = m10 m11 * x y
      ps(7, 3, 6, 1, 29), // ps_madd  f7 = m02 m03 * z 1 + f6
      ps(9, 5, 8, 1, 29),
      ps(10, 7, 7, 7, 10), // ps_sum0
      ps(11, 9, 9, 9, 10),
      ps(12, 13, 0, 0, 25),
      ps(12, 14, 12, 1, 29),
      ps(12, 12, 12, 12, 10),
      ps(10, 10, 11, 0, 528), // ps_merge00, spelled as A-form / ps_merge00 を A-form の書き方で表したもの
      addi(4, 4, 12),
      psq_st(12, 8, 5, 1), stfs(10, 0, 5), stfs(11, 4, 5),
      addi(5, 5, 12),
    ];
    // ps_merge00 f10 = f10 f11: x and y of the result side by side.
    // ps_merge00 f10 = f10 f11: 結果の x と y を 1 つのレジスタに並べる。
    loop[11] = ((4 << 26) | (10 << 21) | (10 << 16) | (11 << 11) | (528 << 1)) >>> 0;
    const code = [lis(4, DATA >>> 16), lis(5, (DATA >>> 16) + 1), li(6, 1000), mtctr(6), ...loop, bdnz(-loop.length)];
    start(cpu, [...code, b(-code.length)]);
    const { f32, f64 } = cpu.mem;
    for (let i = 0; i < 3000; i++) f32[((RAM + (DATA & RAM_MASK)) >> 2) + i] = i / 7;
    for (const r of [2, 3, 4, 5, 13, 14]) f64.fill(Math.fround(r / 9), (FPR >> 3) + 2 * r, (FPR >> 3) + 2 * r + 2);
  },
};

const copy: Program = {
  name: "copy",
  about: "copy memory, eight words at a time",
  load(cpu) {
    const loop: number[] = [];
    for (let i = 0; i < 8; i++) loop.push(lwz(6 + i, 4 * i, 4));
    loop.push(addi(4, 4, 32));
    for (let i = 0; i < 8; i++) loop.push(stw(6 + i, 4 * i, 5));
    loop.push(addi(5, 5, 32));
    const code = [lis(4, DATA >>> 16), lis(5, (DATA >>> 16) + 1), li(6, 512), mtctr(6), ...loop, bdnz(-loop.length)];
    start(cpu, [...code, b(-code.length)]);
  },
};

const branches: Program = {
  name: "branches",
  about: "integer work with a decision every few instructions",
  load(cpu) {
    const loop = [
      rlwinm(6, 3, 2, 20, 29), lwzx(7, 4, 6), //  a number from a table of 1024 / 1024 個の表から数を 1 つ読む
      cmpwi(7, 0), bt(EQ, 5),
      rlwinm(8, 7, 0, 31, 31), cmplwi(8, 0), bt(EQ, 2),
      add(3, 3, 7),
      cmpw(3, 9), bf(GT, 3), //  too big? Make it smaller. / 大きすぎたら小さくする
      srawi(3, 3, 3), xor(3, 3, 7),
      mullw(10, 7, 3), addi(3, 10, 13), stw(3, 0x1000, 4),
    ];
    const code = [lis(4, DATA >>> 16), lis(9, 0x1000), li(6, 1000), mtctr(6), ...loop, bdnz(-loop.length)];
    start(cpu, [...code, b(-code.length)]);
    // One in four is 0, so where the jumps go can't be guessed well.
    // 4 つに 1 つは 0 なので、ジャンプの行き先はうまく予測できない。
    const r = new Random(5);
    for (let i = 0; i < 1024; i++) cpu.mem.i32[((RAM + (DATA & RAM_MASK)) >> 2) + i] = r.below(4) ? r.below(100000) : 0;
  },
};

/** Functions of a few instructions, as object-oriented code is full of. The
 *  wide program has none: its smallest has 17, so that it doesn't look
 *  better than it is thanks to a guess about how many a game has.
 *  数命令しかない関数。オブジェクト指向のコードにはたくさんある。wide の
 *  プログラムには入れておらず、最も小さい関数でも 17 命令ある。ゲームにどれだけ
 *  あるかは推測するしかなく、その推測のせいで結果が実際より良く見えるのを避ける
 *  ためだ。 */
const small: Program = {
  name: "small",
  about: "calls to functions of 2 to 9 instructions",
  load(cpu) {
    const functions = {
      get: [lwz(3, 8, 3), BLR],
      set: [stw(4, 8, 3), BLR],
      limit: [cmpwi(3, 1000), 0x4c810020, li(3, 0), BLR], // blelr
      add: [ // r3 = r4 + r5, vectors / r3 = r4 + r5（ベクトル）
        psq_l(0, 0, 4), psq_l(1, 0, 5), psq_l(2, 8, 4, 1), psq_l(3, 8, 5, 1), ps(0, 0, 1, 0, 21), ps(2, 2, 3, 0, 21),
        psq_st(0, 0, 3), psq_st(2, 8, 3, 1), BLR,
      ],
      scale: [lfs(0, 12, 3), fmuls(1, 1, 0), stfs(1, 12, 3), BLR],
    };
    const code: number[] = [];
    // The functions first. `at` has the place of each.
    // 先に関数を置く。`at` には、それぞれの位置が入る。
    const at = Object.fromEntries(Object.entries(functions).map(([name, body]) => {
      const from = code.length;
      code.push(...body);
      return [name, from];
    }));
    const call = (name: keyof typeof functions): void => void code.push(bl(at[name] - code.length));
    const entry = code.length;
    code.push(lis(31, DATA >>> 16), li(30, 500), mtctr(30));
    const top = code.length;
    code.push(mr(3, 31));
    call("get");
    code.push(addi(3, 3, 7));
    call("limit");
    code.push(mr(4, 3), mr(3, 31));
    call("set");
    code.push(addi(3, 31, 16), addi(4, 31, 32), addi(5, 31, 48));
    call("add");
    code.push(mr(3, 31), lfs(1, 20, 31));
    call("scale");
    code.push(addi(31, 31, 64), bdnz(top - code.length - 1), b(entry - code.length - 2));
    start(cpu, code, entry);
    const { f32 } = cpu.mem;
    const data = (RAM + (DATA & RAM_MASK)) >> 2;
    for (let i = 0; i < 500 * 16; i++) if ((i & 15) >= 3) f32[data + i] = (i & 15) === 3 ? 1 : i % 7;
  },
};

// ---- the wide program / 大きなプログラム（wide） -------------------------------------

/** Things in the game's world, so to speak: 1 MB of them.
 *  ゲームの世界にある物に当たるオブジェクト。全部で 1 MB ある。 */
const OBJECTS = 4096;
const OBJECT = 256; // bytes / バイト
/** Offsets in an object: pointers to others, floats, integers, bytes.
 *  オブジェクト内のオフセット。ほかのオブジェクトへのポインタ、float、整数、
 *  バイトがある。 */
const field = {
  pointer: (r: Random): number => 4 * r.below(8),
  float: (r: Random): number => 0x20 + 4 * r.below(16),
  int: (r: Random): number => 0x60 + 4 * r.below(24),
  half: (r: Random): number => 0xc0 + 2 * r.below(16),
  byte: (r: Random): number => 0xe0 + r.below(32),
};
/** Behind them: numbers to look up, and the main loop's list of functions.
 *  オブジェクトの後ろには、参照する数値の表と、メインループが使う関数の一覧を
 *  置く。 */
const TABLES = DATA + OBJECTS * OBJECT;

/**
 * One function, for the place `at`, of `size` instructions or a few more. r31
 * is its object, r30 another one. If there are `callees`, it calls some of
 * them, and so has to save on its stack what they would overwrite: where to
 * return to, and the registers that belong to its caller. A function that
 * calls nothing (a "leaf") does without all that, and leaves its object in r3,
 * where the caller has put it.
 *
 * 関数を 1 つ作る。置く場所は `at`、長さは `size` 命令か、それより少し多い。r31
 * は自分のオブジェクト、r30 は別のオブジェクトを指す。`callees` があれば、
 * そのうちのいくつかを呼ぶ。その場合、呼び出し先が上書きするものをスタックに
 * 退避しなければならない。つまり、戻り先のアドレスと、呼び出し元が使っている
 * レジスタだ。何も呼ばない関数（リーフ、leaf）では退避が一切要らず、
 * オブジェクトも、呼び出し元が入れた r3 にそのまま置いておく。
 */
function makeFunction(r: Random, at: number, callees: readonly number[], size: number): number[] {
  const code: number[] = [];
  const leaf = callees.length === 0;
  const self = leaf ? 3 : 31;
  const other = leaf ? 4 : 30;
  if (!leaf) {
    code.push(stwu(1, -32, 1), mflr(0), stw(0, 36, 1), stw(31, 28, 1), stw(30, 24, 1), stw(29, 20, 1), mr(31, 3));
  }
  code.push(lwz(other, field.pointer(r), self));
  // Registers for numbers in between, r5-r10 and f0-f7.
  // 途中の値を入れるレジスタ。r5〜r10 と f0〜f7。
  const temp = (): number => 5 + r.below(6);
  const f = (): number => r.below(8);

  // What would be a line or two in C. `deep`: inside so many conditions.
  // C で書けば 1、2 行に当たる処理。`deep` は、何重の条件の中にいるか。
  const statement = (deep: number): void => {
    switch (r.below(leaf ? 9 : 12)) {
      case 0: case 1: { // self.a = other.b + self.c
        const [x, y] = [temp(), 11];
        code.push(lwz(x, field.int(r), self), lwz(y, field.int(r), r.below(2) ? self : other));
        code.push(r.pick([add, subf, xor])(x, x, y), stw(x, field.int(r), self));
        return;
      }
      case 2: { // a flag in a byte / 1 バイトに入ったフラグ
        const x = temp();
        code.push(lbz(x, field.byte(r), self), rlwinm(x, x, 0, 31 - r.below(8), 31) | 1, bt(EQ, 3));
        code.push(addi(x, x, 1), stb(x, field.byte(r), self));
        return;
      }
      case 3: case 4: case 5: { // position += speed * time, and the like
                                // position += speed * time のような計算
        const [x, y, z] = [f(), 8 + f(), f()];
        code.push(lfs(x, field.float(r), self), lfs(y, field.float(r), other));
        // f30 is a half and f31 a quarter: numbers stay in range.
        // f30 は 2 分の 1、f31 は 4 分の 1。値が一定の範囲に収まるようにする。
        code.push(fmuls(z, x, 30), r.below(3) ? fmadds(z, y, 31, z) : fadds(z, z, 31));
        if (r.below(3) === 0) code.push(fsubs(y, y, z), fmuls(y, y, 31), stfs(y, field.float(r), self));
        code.push(stfs(z, field.float(r), self));
        return;
      }
      case 6: { // if (a.x < b.x)
        if (deep > 1) return;
        const [x, y] = [f(), 8 + f()];
        if (r.below(2)) {
          code.push(lfs(x, field.float(r), self), lfs(y, field.float(r), other), fcmpo(x, y));
        } else code.push(lwz(12, field.int(r), self), cmpwi(12, r.below(64) - 32));
        // How far to jump is only known when what is skipped is there. So
        // leave a place for the jump, and fill it in later.
        // どこまで飛ぶかは、飛び越す部分ができるまでわからない。そこで、
        // ジャンプの場所を空けておき、後で埋める。
        const from = code.length;
        code.push(0);
        statement(deep + 1);
        if (r.below(2)) {
          const over = code.length;
          code.push(0);
          code[from] = r.pick([bt, bf])(r.pick([LT, GT, EQ]), code.length - from);
          statement(deep + 1);
          code[over] = b(code.length - over);
        } else code[from] = r.pick([bt, bf])(r.pick([LT, GT, EQ]), code.length - from);
        return;
      }
      case 7: { // look something up / 表を引く
        const x = temp();
        code.push(lhz(x, field.half(r), self), lis(12, TABLES >>> 16), ori(12, 12, r.below(16) << 10));
        code.push(rlwinm(x, x, 2, 24, 29));
        if (r.below(2)) code.push(lwzx(x, 12, x), stw(x, field.int(r), self));
        else code.push(lfsx(f(), 12, x));
        code.push(sth(x, field.half(r), self));
        return;
      }
      case 8: { // a short loop over a few fields / いくつかのフィールドを順に見る短いループ
        if (deep || r.below(3)) return;
        code.push(li(0, 2 + r.below(6)), mtctr(0), addi(12, self, 0x60), li(11, 0));
        const top = code.length;
        code.push(lwz(10, 0, 12), addi(12, 12, 4), add(11, 11, 10), cmpwi(10, 0), bf(LT, 2), addi(11, 11, 1));
        code.push(bdnz(top - code.length), stw(11, field.int(r), self));
        return;
      }
      default: { // call something / 関数を呼ぶ
        const to = r.pick(callees);
        code.push(r.below(3) ? mr(3, r.below(2) ? 31 : 30) : lwz(3, field.pointer(r), 31));
        code.push(bl(to - (at + code.length)));
        if (r.below(3) === 0) code.push(mr(29, 3), cmpwi(29, 0), bt(EQ, 2), stw(29, field.int(r), 31));
      }
    }
  };
  while (code.length < size) statement(0);
  code.push(lwz(3, field.int(r), self));
  if (!leaf) code.push(lwz(0, 36, 1), lwz(31, 28, 1), lwz(30, 24, 1), lwz(29, 20, 1), mtlr(0), addi(1, 1, 32));
  code.push(BLR);
  return code;
}

/** `functions` of them, in layers: each calls only functions of the layer
 *  below, so that it always comes to an end.
 *  関数を `functions` 個、層に分けて作る。どの関数も 1 つ下の層の関数しか呼ば
 *  ないので、必ず終わる。 */
function wide(name: string, functions: number): Program {
  return {
    name,
    about: `${functions} different functions, like game code`,
    load(cpu) {
      const r = new Random(functions);
      const code: number[] = [];
      // Places of the functions, by layer. The first has the leaves.
      // 関数の位置を層ごとにまとめたもの。最初の層にはリーフが入る。
      const layers: number[][] = [[], [], [], []];
      const share = [0.4, 0.3, 0.2, 0.1];
      layers.forEach((layer, n) => {
        const below = n ? layers[n - 1] : [];
        for (let i = 0; i < functions * share[n]; i++) {
          layer.push(code.length);
          // A few neighbors, as related functions tend to be together.
          // 近くにある関数をいくつか選ぶ。関連する関数は近くに集まっていること
          // が多い。
          const near = Math.floor((i / (functions * share[n])) * below.length);
          const callees = n ? [0, 1, 2, 3, 4].map((k) => below[(near + k * (1 + r.below(9))) % below.length]) : [];
          code.push(...makeFunction(r, code.length, callees, n ? 40 + r.below(120) : 15 + r.below(60)));
        }
      });
      // The main loop calls the top layer through a table, with a different
      // object each time: for (;;) for (i...) table[i](objects[(n += 7) %
      // 4096]).
      // メインループは、最上層の関数をテーブル経由で呼び、毎回違うオブジェクト
      // を渡す: for (;;) for (i...) table[i](objects[(n += 7) % 4096])。
      const tops = layers[3];
      const entry = code.length;
      const table = TABLES + 0x10000;
      code.push(lis(28, table >>> 16), ori(28, 28, table & 0xffff), li(27, 0), li(26, 0), li(25, tops.length));
      const top = code.length;
      code.push(rlwinm(5, 27, 2, 0, 29), lwzx(12, 28, 5), rlwinm(3, 26, 8, 12, 23), lis(4, DATA >>> 16), add(3, 3, 4));
      code.push(mtctr(12), BCTRL, addi(26, 26, 7), addi(27, 27, 1), cmpw(27, 25), bc(12, LT, top - (code.length + 4) - 0));
      // That was only to get the length right: now the jump's own place is known.
      // 上の分岐は、長さを合わせるために仮に置いたもの。これでジャンプ命令自身
      // の位置が決まったので、書き直す。
      code[code.length - 1] = bt(LT, top - (code.length - 1));
      code.push(li(27, 0), b(top - (code.length + 1)));
      start(cpu, code, entry);
      const { u32, f32, u8, f64 } = cpu.mem;
      const data = RAM + (DATA & RAM_MASK);
      // Fill the objects, as laid out in `field`.
      // `field` の配置に従って、オブジェクトの中身を埋める。
      for (let i = 0; i < OBJECTS; i++) {
        const o = data + i * OBJECT;
        for (let k = 0; k < 8; k++) u32[(o >> 2) + k] = DATA + r.below(OBJECTS) * OBJECT;
        for (let k = 0; k < 16; k++) f32[((o + 0x20) >> 2) + k] = (r.below(2000) - 1000) / 16;
        for (let k = 0; k < 24; k++) u32[((o + 0x60) >> 2) + k] = r.below(200) - 100;
        for (let k = 0xc0; k < 0x100; k++) u8[o + k] = r.below(256);
      }
      for (let i = 0; i < 0x4000; i++) f32[((RAM + (TABLES & RAM_MASK)) >> 2) + i] = r.below(100) / 8;
      tops.forEach((t, i) => (u32[((RAM + (table & RAM_MASK)) >> 2) + i] = CODE + 4 * t));
      for (const [n, v] of [[30, 0.5], [31, 0.25]]) f64.fill(v, (FPR >> 3) + 2 * n, (FPR >> 3) + 2 * n + 2);
    },
  };
}

export const PROGRAMS: readonly Program[] = [matrix, copy, branches, small, wide("medium", 600), wide("wide", 4000)];
