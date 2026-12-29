/**
 * A minimal WebAssembly assembler, with as much of the binary format as the
 * recompilers in this directory need to emit code at runtime.
 *
 * If you have never seen WebAssembly from the inside, start here; if you want
 * to know what it is for in this project, see docs/WEBASSEMBLY.md.
 *
 * == What WebAssembly is ==
 *
 * A portable machine language. A browser takes a module (a block of bytes),
 * checks it, and turns it into real machine code for the processor it runs on.
 * Usually the bytes come from a C++ or Rust compiler, but nothing says they
 * can't be produced in the browser, a moment before they run. That is what an
 * emulator wants: the program it has to translate only exists once somebody has
 * inserted a cartridge.
 *
 * Compared to JavaScript, Wasm gives us
 *  - types that never change: an i32 is a 32-bit integer and compiles to
 *    one machine register. JavaScript engines guess, check, and sometimes
 *    guess wrong;
 *  - 64-bit integers, which JavaScript only has as slow BigInts, and
 *    128-bit SIMD vectors, which it doesn't have at all;
 *  - precise rules: overflow wraps, shifts mask their count, float
 *    arithmetic is rounded once. An emulator needs exactly that.
 *
 * What it doesn't give us is a way to touch anything outside. A module can only
 * use what it imports (memory, functions, tables) and only offers what it
 * exports. JavaScript connects the two.
 *
 * == A stack machine ==
 *
 * Instructions don't name registers. They take operands from a stack and leave
 * their result there. `a + b * 2`, with a and b in local variables 0 and 1, is
 *
 *     local.get 0      stack: a
 *     local.get 1      stack: a b
 *     i32.const 2      stack: a b 2
 *     i32.mul          stack: a (b*2)
 *     i32.add          stack: (a + b*2)
 *
 * The stack is only a notation: it makes the code compact and quick to check.
 * At any point in the code its depth and types are known in advance, so the
 * browser's compiler turns it into ordinary registers, and none of the pushing
 * and popping happens when it runs.
 *
 * With this file, the same is written
 *
 *     f.get(0).get(1).i32(2).op(Op.i32_mul, Op.i32_add);
 *
 * and becomes the bytes 20 00 20 01 41 02 6c 6a.
 *
 * == Structured control flow ==
 *
 * There is no goto. Code nests like braces do, in `block`, `loop` and `if`, and
 * a branch names one of the constructs around it, by counting outwards from 0.
 * Branching to a `block` or `if` goes to its end, branching to a `loop` to its
 * start:
 *
 *     block            ; 1
 *       loop           ; 0
 *         ...
 *         br_if 1      ; leaves both: "break"
 *         br 0         ; goes round again: "continue"
 *       end
 *     end
 *
 * This is what lets a browser check and compile a module in one pass. It makes
 * life harder for a recompiler, as machine code jumps wherever it likes;
 * cpu-code.ts explains how to get that into this shape. Counting outwards is
 * error-prone too, as the count changes with the nesting, so block(), loop()
 * and if_() return a Label, and br() does the counting.
 *
 * == Linear memory ==
 *
 * One big array of bytes, which JavaScript sees as an ArrayBuffer. Loads and
 * stores take an address from the stack and add a constant offset. An access
 * outside of it is a trap, which ends the call with an exception in JavaScript;
 * browsers do that check with the processor's memory protection, so it costs
 * nothing. ../memory.ts has our layout.
 *
 * https://webassembly.github.io/spec/core/binary/ is the reference for every
 * byte below.
 *
 * WebAssembly の小さなアセンブラ。このディレクトリの再コンパイラが実行時に
 * コードを生成できるように、バイナリ形式のうち必要な部分だけを扱う。
 *
 * WebAssembly の中身を見たことがない人は、ここから読み始めるとよい。この
 * プロジェクトで何に使っているかは、docs/WEBASSEMBLY.ja.md にまとめてある。
 *
 * == WebAssembly とは ==
 *
 * 特定のプロセッサに依存しない機械語。ブラウザはモジュール（module）と呼ばれる
 * バイト列を受け取って検査し、動いているプロセッサ用の本物の機械語に変換する。
 * このバイト列は、普通は C++ や Rust のコンパイラが出力する。しかし、ブラウザの
 * 中で、実行する直前に作っても構わない。エミュレーターに必要なのはこの使い方
 * だ。翻訳する対象のプログラムは、カートリッジが差し込まれるまで手に入らない。
 *
 * JavaScript と比べた利点は次のとおり。
 *
 * - 型が変わらない。i32 は 32 ビット整数で、レジスタ 1 個に置かれる。JavaScript
 *   エンジンは型を推測して確認しながら動き、推測が外れることもある。
 * - 64 ビット整数と 128 ビットの SIMD ベクトルがある。JavaScript の 64 ビット
 *   整数は遅い BigInt だけで、SIMD ベクトルはまったくない。
 * - 規則が厳密に決まっている。オーバーフローは折り返し、シフト量はマスクされ、
 *   浮動小数点演算の丸めは 1 回だけ。エミュレーターにはこの厳密さが要る。
 *
 * 一方、モジュールの外にあるものに直接触れる手段はない。モジュールが使えるのは
 * インポート（import）したもの（メモリ、関数、テーブル）だけで、外に見せるのは
 * エクスポート（export）したものだけ。両者をつなぐのは JavaScript の役目に
 * なる。
 *
 * == スタックマシン ==
 *
 * 命令にレジスタの名前は書かない。オペランドはスタックから取り、結果はスタック
 * に残す。a と b がローカル変数の 0 番と 1 番にあるとき、`a + b * 2` は次のよう
 * に書く。
 *
 *     local.get 0      スタック: a
 *     local.get 1      スタック: a b
 *     i32.const 2      スタック: a b 2
 *     i32.mul          スタック: a (b*2)
 *     i32.add          スタック: (a + b*2)
 *
 * スタックは表記の上だけのもので、コードを小さくし、検査を速くするためにある。
 * コードのどの位置でも、スタックの深さと型は実行前にわかっている。そのため、
 * ブラウザのコンパイラはこれを普通のレジスタに置き換え、実行時にはプッシュも
 * ポップも起きない。
 *
 * このファイルを使うと、同じ計算は次のように書ける。
 *
 *     f.get(0).get(1).i32(2).op(Op.i32_mul, Op.i32_add);
 *
 * これが 20 00 20 01 41 02 6c 6a というバイト列になる。
 *
 * == 構造化制御フロー ==
 *
 * goto はない。コードは `block`、`loop`、`if` を使い、中括弧のように入れ子に
 * する。分岐命令は、自分を囲む構造のうちのどれかを、内側から外側へ 0 から数えた
 * 番号で指定する。`block` と `if` への分岐はその末尾へ、`loop` への分岐はその
 * 先頭へ飛ぶ。
 *
 *     block            ; 1
 *       loop           ; 0
 *         ...
 *         br_if 1      ; 両方から抜ける（break）
 *         br 0         ; もう一周する（continue）
 *       end
 *     end
 *
 * この形のおかげで、ブラウザはモジュールの検査とコンパイルを 1 回の走査で済ませ
 * られる。そのかわり、再コンパイラの仕事は難しくなる。もとの機械語はどこへでも
 * ジャンプするからだ。それをこの形に直す方法は cpu-code.ts で説明している。
 * また、外側へ数える番号は入れ子の深さによって変わるので、間違えやすい。
 * そこで、block()、loop()、if_() は Label を返し、番号は br() が数える。
 *
 * == 線形メモリ ==
 *
 * 1 つの大きなバイト配列で、JavaScript からは ArrayBuffer として見える。ロード
 * とストアは、スタックから取ったアドレスに定数のオフセットを足した場所を
 * 読み書きする。範囲外へのアクセスはトラップ（trap）になり、呼び出しはそこで終
 * わって、JavaScript 側で例外が発生する。ブラウザはこの検査にプロセッサのメモリ
 * 保護機能を使うので、余分な時間はかからない。このコアでのメモリの配置は
 * ../memory.ts にある。
 *
 * 以下に出てくるバイト値の意味は、すべて
 * https://webassembly.github.io/spec/core/binary/ で調べられる。
 */

/** The types a value can have. Numbers in this file that look arbitrary are how
 *  the binary format spells things.
 *  値の型。このファイルに出てくる、一見でたらめな数値は、どれもバイナリ形式で
 *  決められている値。 */
export type ValType = 0x7f | 0x7e | 0x7d | 0x7c | 0x7b;
export const I32: ValType = 0x7f;
export const I64: ValType = 0x7e;
export const F32: ValType = 0x7d;
export const F64: ValType = 0x7c;
export const V128: ValType = 0x7b;
/** Block type for "leaves nothing on the stack".
 *  「スタックに何も残さない」を表すブロック型。 */
const VOID = 0x40;

/**
 * Single-byte opcodes, by their names in the text format (with _ for the
 * dot). Each operates on one type and exists per type: i32_add and i64_add
 * are different instructions.
 *
 * _s and _u mean signed and unsigned. As in real machine code that is a
 * property of the operation, not of the value: the bits are the same, and
 * only comparing, dividing, widening and shifting right care.
 *
 * 1 バイトのオペコード。名前はテキスト形式の命令名に合わせ、ドットを _ に置き
 * 換えてある。1 つの命令が扱う型は 1 つで、型ごとに別の命令がある。たとえば
 * i32_add と i64_add は別の命令。
 *
 * _s は符号付き（signed）、_u は符号なし（unsigned）を表す。本物の機械語と同じ
 * で、符号の有無は値ではなく演算のほうで決まる。ビット列はどちらも同じで、区別
 * が必要なのは比較、除算、拡張、右シフトだけ。
 */
export const Op = {
  // Control, and juggling the stack. `select` is `c ? a : b` without a
  // jump: it takes a, b and c, having computed both.
  // 制御命令と、スタックの操作。`select` は `c ? a : b` をジャンプなしで行う。
  // a、b、c を取るので、a と b は両方とも先に計算されている。
  unreachable: 0x00, return_: 0x0f, call: 0x10, call_indirect: 0x11, drop: 0x1a, select: 0x1b,
  // 32-bit integers. Comparisons leave 0 or 1, as an i32.
  // 32 ビット整数。比較の結果は 0 か 1 で、型は i32。
  i32_eqz: 0x45, i32_eq: 0x46, i32_ne: 0x47, i32_lt_s: 0x48, i32_lt_u: 0x49, i32_gt_s: 0x4a,
  i32_gt_u: 0x4b, i32_le_s: 0x4c, i32_le_u: 0x4d, i32_ge_s: 0x4e, i32_ge_u: 0x4f,
  i32_clz: 0x67, i32_popcnt: 0x69, i32_add: 0x6a, i32_sub: 0x6b, i32_mul: 0x6c, i32_and: 0x71, i32_or: 0x72,
  i32_xor: 0x73, i32_shl: 0x74, i32_shr_s: 0x75, i32_shr_u: 0x76, i32_rotl: 0x77,
  // Division traps on what has no answer: x / 0, and -2^31 / -1.
  // 答えのない除算はトラップになる: x / 0 と、-2^31 / -1。
  i32_div_s: 0x6d, i32_div_u: 0x6e, i32_rem_s: 0x6f, i32_rem_u: 0x70,
  // 64-bit integers: the VR4300's registers.
  // 64 ビット整数。VR4300 のレジスタはこの幅。
  i64_eqz: 0x50, i64_eq: 0x51, i64_ne: 0x52, i64_lt_s: 0x53, i64_lt_u: 0x54, i64_gt_s: 0x55,
  i64_le_s: 0x57, i64_ge_s: 0x59, i64_add: 0x7c, i64_sub: 0x7d, i64_mul: 0x7e,
  i64_and: 0x83, i64_or: 0x84, i64_xor: 0x85, i64_shl: 0x86, i64_shr_s: 0x87, i64_shr_u: 0x88, i64_rotl: 0x89,
  // Between the two: drop the upper half, or fill it in.
  // 両者の間の変換。上位半分を捨てるか、補う。
  i32_wrap_i64: 0xa7, i64_extend_i32_s: 0xac, i64_extend_i32_u: 0xad,
  // Floats, single and double. `nearest` rounds to an integer, ties to
  // even, which is what the N64 does too (and Math.round() doesn't).
  // 浮動小数点数。単精度と倍精度がある。`nearest` は整数に丸め、ちょうど中間の
  // 値は偶数に丸める。N64 も同じ動作をする（Math.round() は違う）。
  f32_eq: 0x5b, f32_ne: 0x5c, f32_lt: 0x5d, f32_le: 0x5f, f32_abs: 0x8b, f32_neg: 0x8c, f32_ceil: 0x8d,
  f32_floor: 0x8e, f32_trunc: 0x8f, f32_nearest: 0x90, f32_sqrt: 0x91, f32_add: 0x92, f32_sub: 0x93,
  f32_mul: 0x94, f32_div: 0x95,
  f64_eq: 0x61, f64_ne: 0x62, f64_lt: 0x63, f64_le: 0x65, f64_abs: 0x99, f64_neg: 0x9a, f64_ceil: 0x9b,
  f64_floor: 0x9c, f64_trunc: 0x9d, f64_nearest: 0x9e, f64_sqrt: 0x9f, f64_add: 0xa0, f64_sub: 0xa1,
  f64_mul: 0xa2, f64_div: 0xa3,
  // "convert", "promote" and "demote" keep the number and change the
  // bits; "reinterpret" keeps the bits and changes the type.
  // convert、promote、demote は数値を保ってビット列を変える。reinterpret は
  // ビット列を保って型を変える。
  f32_convert_i32_s: 0xb2, f32_demote_f64: 0xb6, f64_convert_i32_s: 0xb7, f64_promote_f32: 0xbb,
  i32_reinterpret_f32: 0xbc, i64_reinterpret_f64: 0xbd, f32_reinterpret_i32: 0xbe, f64_reinterpret_i64: 0xbf,
} as const;

/**
 * Memory access: [opcode, natural alignment as a power of two].
 *
 * The alignment is a hint for the compiler and never a requirement: an
 * access that doesn't honor it still works, if perhaps more slowly.
 * i64_load8_s and friends load less than a whole value and extend it,
 * just like the MIPS instructions LB and LBU.
 *
 * メモリアクセス: [オペコード, 自然なアラインメント（2 の何乗か）]。
 *
 * アラインメントはコンパイラへのヒントで、義務ではない。守らないアクセスも
 * 正しく動くが、遅くなることがある。i64_load8_s などは、値全体より小さいデータ
 * を読み込んで拡張する。MIPS の LB や LBU と同じ動作。
 */
export const Mem = {
  i32_load: [0x28, 2], i32_load8_s: [0x2c, 0], i32_load8_u: [0x2d, 0],
  i32_load16_s: [0x2e, 1], i32_load16_u: [0x2f, 1],
  i32_store: [0x36, 2], i32_store8: [0x3a, 0], i32_store16: [0x3b, 1],
  i64_load: [0x29, 3], i64_load8_s: [0x30, 0], i64_load8_u: [0x31, 0], i64_load16_s: [0x32, 1],
  i64_load16_u: [0x33, 1], i64_load32_s: [0x34, 2], i64_load32_u: [0x35, 2],
  i64_store: [0x37, 3], i64_store8: [0x3c, 0], i64_store16: [0x3d, 1], i64_store32: [0x3e, 2],
  f32_load: [0x2a, 2], f32_store: [0x38, 2], f64_load: [0x2b, 3], f64_store: [0x39, 3],
} as const;

/**
 * SIMD: single instruction, multiple data. A v128 is 128 bits that each
 * instruction treats as so many equal lanes, all at once: i8x16_add adds
 * sixteen bytes to sixteen others, i32x4_add four words to four. The
 * hardware underneath is NEON on ARM and SSE on x86.
 *
 * Lanes can't branch separately. A choice between two results is made by
 * computing both and mixing them: a comparison fills each lane with all
 * ones or all zeros, and v128_bitselect picks bit by bit with that.
 *
 * There were more than 256 opcodes by the time SIMD was added, so these
 * are a prefix byte, 0xfd, and then a number.
 *
 * SIMD（single instruction, multiple data）: 1 つの命令で複数のデータを処理
 * する。v128 は 128 ビットの値で、各命令はこれを同じ幅のレーン（lane）に
 * 区切り、全レーンをまとめて計算する。i8x16_add は 16 個のバイトに別の 16 個を
 * 足し、i32x4_add は 4 個のワードに別の 4 個を足す。実際に使われるハードウェア
 * は、ARM では NEON、x86 では SSE。
 *
 * レーンごとに別々の分岐をすることはできない。2 つの結果のどちらかを選ぶとき
 * は、両方を計算してから混ぜる。比較命令は各レーンをすべて 1 かすべて 0 で
 * 埋めるので、それをマスクとして v128_bitselect に渡し、ビットごとに選ぶ。
 *
 * SIMD が加わってオペコードは 256 個を超えたので、SIMD 命令はプレフィックスの
 * バイト 0xfd と、それに続く番号で表す。
 */
export const Simd = {
  v128_load: 0x00, v128_load8_splat: 0x07, v128_load16_splat: 0x08, v128_load32_splat: 0x09,
  v128_store: 0x0b, v128_const: 0x0c, i8x16_shuffle: 0x0d, i8x16_swizzle: 0x0e,
  i8x16_splat: 0x0f, i16x8_splat: 0x10, i32x4_splat: 0x11,
  i8x16_extract_lane_u: 0x16, i8x16_replace_lane: 0x17, i16x8_extract_lane_s: 0x18,
  i16x8_extract_lane_u: 0x19, i16x8_replace_lane: 0x1a, i32x4_extract_lane: 0x1b,
  i32x4_replace_lane: 0x1c,
  i8x16_eq: 0x23, i8x16_ne: 0x24, i8x16_gt_u: 0x28,
  i16x8_eq: 0x2d, i16x8_ne: 0x2e, i16x8_lt_s: 0x2f, i16x8_lt_u: 0x30, i16x8_gt_s: 0x31,
  i16x8_le_s: 0x33, i16x8_ge_s: 0x35, i16x8_ge_u: 0x36,
  i32x4_eq: 0x37, i32x4_ne: 0x38, i32x4_lt_s: 0x39, i32x4_gt_s: 0x3b, i32x4_ge_s: 0x3f,
  v128_not: 0x4d, v128_and: 0x4e, v128_andnot: 0x4f, v128_or: 0x50, v128_xor: 0x51,
  v128_bitselect: 0x52, v128_any_true: 0x53, v128_load64_zero: 0x5d, v128_store64_lane: 0x5b,
  i8x16_narrow_i16x8_u: 0x66, i8x16_add: 0x6e, i8x16_sub: 0x71, i8x16_min_u: 0x77, i8x16_max_u: 0x79,
  i16x8_extend_low_i8x16_u: 0x89, i16x8_extend_high_i8x16_u: 0x8a,
  i16x8_bitmask: 0x84, i16x8_narrow_i32x4_s: 0x85, i16x8_shl: 0x8b, i16x8_shr_s: 0x8c,
  i16x8_shr_u: 0x8d, i16x8_add: 0x8e, i16x8_add_sat_s: 0x8f, i16x8_sub: 0x91,
  i16x8_sub_sat_s: 0x92, i16x8_mul: 0x95, i16x8_min_s: 0x96, i16x8_max_s: 0x98,
  i32x4_extend_low_s: 0xa7, i32x4_extend_high_s: 0xa8, i32x4_extend_low_u: 0xa9,
  i32x4_extend_high_u: 0xaa, i32x4_shl: 0xab, i32x4_shr_s: 0xac, i32x4_shr_u: 0xad,
  i32x4_all_true: 0xa3, i32x4_bitmask: 0xa4,
  i32x4_add: 0xae, i32x4_sub: 0xb1, i32x4_mul: 0xb5, i32x4_min_s: 0xb6, i32x4_max_s: 0xb8,
  i32x4_dot_i16x8_s: 0xba,
  i32x4_extmul_low_s: 0xbc, i32x4_extmul_high_s: 0xbd, i32x4_extmul_low_u: 0xbe,
  i32x4_extmul_high_u: 0xbf,
  f32x4_sqrt: 0xe3, i32x4_trunc_sat_f32x4_s: 0xf8, f32x4_convert_i32x4_s: 0xfa,
} as const;

export interface Label {
  /** Nesting depth at which the construct was opened.
   *  この構造を開いたときの入れ子の深さ。 */
  readonly depth: number;
}

/**
 * One function body under construction.
 *
 * Every method appends to it and returns `this`, so that a sequence of
 * instructions reads like one. Nothing is checked here; the browser does
 * that, thoroughly, when the module is compiled.
 *
 * 作成中の関数本体。
 *
 * どのメソッドも末尾に命令を追加して `this` を返すので、つなげて書くと命令の列
 * として読める。ここでは何も検査しない。検査はモジュールのコンパイル時に
 * ブラウザが徹底的に行う。
 */
export class Func {
  private buf = new Uint8Array(1024);
  private len = 0;
  private depth = 0;
  private readonly localTypes: ValType[] = [];

  constructor(readonly params: readonly ValType[], readonly results: readonly ValType[]) {}

  /** Declare a local; parameters come first in the same index space.
   *  ローカル変数を宣言する。番号は引数と通しで、引数が先に来る。 */
  local(type: ValType): number {
    this.localTypes.push(type);
    return this.params.length + this.localTypes.length - 1;
  }

  // ---- raw encoding / バイト単位の出力 -------------------------------------
  //
  // Numbers are stored as LEB128: seven bits per byte, lowest first, and
  // the top bit says that more follow. Small numbers, which most are, take
  // a single byte. Signed ones stop when what is left is only copies of
  // the sign bit, and the reader fills those in again.
  //
  // 数値は LEB128 で格納する。1 バイトに 7 ビットずつ下位から入れ、最上位ビット
  // で続きがあることを示す。ほとんどの数は小さいので、1 バイトで済む。符号付き
  // の場合は、残りが符号ビットの繰り返しだけになったところで打ち切り、読む側が
  // その分を補う。

  byte(b: number): this {
    if (this.len === this.buf.length) {
      const next = new Uint8Array(this.len * 2);
      next.set(this.buf);
      this.buf = next;
    }
    this.buf[this.len++] = b;
    return this;
  }

  /** Unsigned LEB128. / 符号なしの LEB128。 */
  u(n: number): this {
    n >>>= 0;
    while (n > 0x7f) {
      this.byte((n & 0x7f) | 0x80);
      n >>>= 7;
    }
    return this.byte(n);
  }

  /** Signed LEB128 of an int32. / int32 を符号付き LEB128 で出力する。 */
  s(n: number): this {
    for (;;) {
      const b = n & 0x7f;
      n >>= 7;
      if ((n === 0 && !(b & 0x40)) || (n === -1 && b & 0x40)) return this.byte(b);
      this.byte(b | 0x80);
    }
  }

  // ---- instructions / 命令 -------------------------------------------------

  /** Instructions that are nothing but their opcode.
   *  オペコードだけでできている命令。 */
  op(...ops: number[]): this {
    for (const o of ops) this.byte(o);
    return this;
  }

  simd(op: number): this {
    return this.byte(0xfd).u(op);
  }

  /** SIMD op with a lane immediate. / レーン番号を即値に持つ SIMD 命令。 */
  lane(op: number, lane: number): this {
    return this.simd(op).byte(lane);
  }

  /** Push a constant. / 定数をプッシュする。 */
  i32(n: number): this {
    return this.byte(0x41).s(n | 0);
  }

  /** Signed LEB128 again, for 64 bits. / これも符号付き LEB128 で、64 ビット用。 */
  i64(n: bigint | number): this {
    let v = BigInt.asIntN(64, BigInt(n));
    this.byte(0x42);
    for (;;) {
      const b = Number(v & 0x7fn);
      v >>= 7n;
      if ((v === 0n && !(b & 0x40)) || (v === -1n && b & 0x40)) return this.byte(b);
      this.byte(b | 0x80);
    }
  }

  /** Float constants are stored as they are, unlike integers.
   *  浮動小数点数の定数は、整数と違ってそのままのバイト列で格納する。 */
  f32(v: number): this {
    this.byte(0x43);
    for (const b of new Uint8Array(new Float32Array([v]).buffer)) this.byte(b);
    return this;
  }

  f64(v: number): this {
    this.byte(0x44);
    for (const b of new Uint8Array(new Float64Array([v]).buffer)) this.byte(b);
    return this;
  }

  /** Float to 32-bit integer, saturating instead of trapping.
   *  浮動小数点数を 32 ビット整数に変換する。範囲外でもトラップにならず、飽和
   *  する。 */
  truncToI32(double: boolean): this {
    return this.byte(0xfc).u(double ? 2 : 0);
  }

  /** Call through the module's table, with the index pushed last. `type`
   *   is the index of a function with the same signature (see buildModule:
   *   each function brings its own type).
   *  モジュールのテーブルを通した呼び出し。テーブルの番号は最後に渡す。`type`
   *  には、同じシグネチャを持つ関数の番号を指定する（buildModule を参照。関数
   *  ごとに型を 1 つ登録している）。 */
  callIndirect(type: number): this {
    return this.byte(Op.call_indirect).u(type).u(0);
  }

  // Local variables. There can be any number: the browser's compiler
  // decides which live in registers, as for any language. set() takes the
  // value off the stack, tee() leaves it there too.
  // ローカル変数。数に制限はない。どれをレジスタに置くかは、ほかの言語と同じ
  // ようにブラウザのコンパイラが決める。set() はスタックから値を取り除くが、
  // tee() はスタックにも残す。

  get(local: number): this {
    return this.byte(0x20).u(local);
  }

  set(local: number): this {
    return this.byte(0x21).u(local);
  }

  tee(local: number): this {
    return this.byte(0x22).u(local);
  }

  /** Call a function; its arguments are on the stack, in order.
   *  関数を呼び出す。引数は順番にスタックに積んでおく。 */
  call(funcIndex: number): this {
    return this.byte(Op.call).u(funcIndex);
  }

  /** Load/store at (popped address) + offset.
   *  （ポップしたアドレス）+ offset のロードとストア。 */
  mem([op, align]: readonly [number, number], offset: number): this {
    return this.byte(op).u(align).u(offset);
  }

  /** v128 load/store at (popped address) + offset.
   *  （ポップしたアドレス）+ offset の v128 ロードとストア。 */
  vmem(op: number, align: number, offset: number): this {
    return this.simd(op).u(align).u(offset);
  }

  /** Pick 16 bytes from the 32 of two popped vectors.
   *  ポップした 2 つのベクトルの 32 バイトから、16 バイトを選ぶ。 */
  shuffle(bytes: readonly number[]): this {
    this.simd(Simd.i8x16_shuffle);
    for (const b of bytes) this.byte(b);
    return this;
  }

  /** The same, picking whole 16-bit lanes (0-7 first vector, 8-15 second).
   *  同じ操作を 16 ビットのレーン単位で行う（0〜7 が 1 つ目のベクトル、8〜15 が
   *  2 つ目）。 */
  shuffle16(lanes: readonly number[]): this {
    return this.shuffle(lanes.flatMap((l) => [l * 2, l * 2 + 1]));
  }

  v128(lanes16: readonly number[]): this {
    this.simd(Simd.v128_const);
    for (const v of lanes16) this.byte(v & 0xff).byte((v >>> 8) & 0xff);
    return this;
  }

  // ---- control flow / 制御フロー -------------------------------------------

  private open(op: number, type: number): Label {
    this.byte(op).byte(type);
    return { depth: this.depth++ };
  }

  // A construct can leave a value: `if_(I32) ... else_() ... end()` is the
  // `? :` of Wasm. By default it leaves nothing.
  // 構造は値を 1 つ残せる。`if_(I32) ... else_() ... end()` は、Wasm での `? :`
  // にあたる。指定しなければ何も残さない。

  block(type: number = VOID): Label {
    return this.open(0x02, type);
  }

  loop(): Label {
    return this.open(0x03, VOID);
  }

  /** Pops a condition. / 条件をポップする。 */
  if_(type: number = VOID): Label {
    return this.open(0x04, type);
  }

  else_(): this {
    return this.byte(0x05);
  }

  end(): this {
    this.depth--;
    return this.byte(0x0b);
  }

  private distance(l: Label): number {
    return this.depth - 1 - l.depth;
  }

  br(l: Label): this {
    return this.byte(0x0c).u(this.distance(l));
  }

  brIf(l: Label): this {
    return this.byte(0x0d).u(this.distance(l));
  }

  /** Pops an index; branches to targets[index], or to `other` beyond. This
   *  is what `switch` compiles to: one indirect jump, however many cases.
   *  番号をポップし、targets[番号]へ分岐する。範囲を超えていれば `other` へ分岐
   *  する。`switch` をコンパイルするとこの命令になる。case がいくつあっても、
   *  間接ジャンプ 1 回で済む。 */
  brTable(targets: readonly Label[], other: Label): this {
    this.byte(0x0e).u(targets.length);
    for (const t of targets) this.u(this.distance(t));
    return this.u(this.distance(other));
  }

  /** Put another function's code in front of this one's. It must have been
   *  written in terms of this one's locals.
   *  別の関数のコードを、この関数のコードの前に入れる。そのコードは、この関数の
   *  ローカル変数を使って書かれていなければならない。 */
  prepend(code: Func): this {
    const mine = this.bytes().slice();
    this.len = 0;
    for (const b of code.bytes()) this.byte(b);
    for (const b of mine) this.byte(b);
    return this;
  }

  /** Size-prefixed body: locals (in groups of one type), code, final `end`.
   *  先頭にサイズを付けた関数本体: ローカル変数（同じ型ごとにまとめる）、
   *  コード、最後の `end`。 */
  encode(): Uint8Array {
    if (this.depth !== 0) throw new Error("unbalanced wasm control flow");
    const head = new Func([], []);
    // Consecutive locals of one type share an entry.
    // 同じ型のローカル変数が続くときは、1 つの項目にまとめる。
    const groups: [number, ValType][] = [];
    for (const t of this.localTypes) {
      const last = groups[groups.length - 1];
      if (last && last[1] === t) last[0]++;
      else groups.push([1, t]);
    }
    head.u(groups.length);
    for (const [n, t] of groups) head.u(n).byte(t);
    const locals = head.bytes();
    const size = new Func([], []).u(locals.length + this.len + 1).bytes();
    const out = new Uint8Array(size.length + locals.length + this.len + 1);
    out.set(size);
    out.set(locals, size.length);
    out.set(this.bytes(), size.length + locals.length);
    out[out.length - 1] = 0x0b;
    return out;
  }

  private bytes(): Uint8Array {
    return this.buf.subarray(0, this.len);
  }
}

/** A function the module expects to be given. / モジュールが外から受け取る関数。 */
export interface ImportedFunc {
  name: string;
  params: readonly ValType[];
  results: readonly ValType[];
}

/**
 * Assemble a module that imports the machine's memory (as env.memory) plus some
 * functions (and env.table if `table`), and exports each of `funcs` by name.
 * Function indices for call(): imports first, in order, then `funcs` in order.
 *
 * A module is a header and a series of numbered sections, each prefixed with
 * its length so that a reader can skip what it doesn't know:
 *
 *    1 types      signatures, referred to by number from then on
 *    2 imports    what must be supplied to create an instance
 *    3 functions  the signature of each function defined here
 *    7 exports    names for the outside
 *   10 code       the function bodies, in the same order
 *
 * The result is for `new WebAssembly.Module(bytes)`, which compiles it, and
 * `new WebAssembly.Instance(module, { env: {...} })`, which connects the
 * imports; `instance.exports` then has plain JavaScript functions.
 *
 * (There are asynchronous versions of both, which compile on another thread.
 * Web pages normally use those. We want the code now, and it is small: a
 * function of a few kilobytes takes well under a millisecond.)
 *
 * モジュールを組み立てる。インポートするのは、本体のメモリ（env.memory）と
 * いくつかの関数（`table` が true なら env.table も）。エクスポートするのは
 * `funcs` の各関数で、名前もそのまま使う。call() に渡す関数番号は、先に
 * インポートした関数、続いて `funcs` の関数の順に付く。
 *
 * モジュールはヘッダと、番号の付いたセクションの並びでできている。各セクション
 * の先頭には長さが書かれているので、読む側は知らないセクションを飛ばせる。
 *
 *    1 型            シグネチャ。これ以降は番号で参照する
 *    2 インポート    インスタンスを作るときに渡す必要があるもの
 *    3 関数          ここで定義する各関数のシグネチャ
 *    7 エクスポート  外から見える名前
 *   10 コード        関数本体。順番は同じ
 *
 * 結果は `new WebAssembly.Module(bytes)` に渡すとコンパイルされ、`new
 * WebAssembly.Instance(module, { env: {...} })` でインポートがつながる。
 * すると、`instance.exports` に普通の JavaScript 関数が入っている。
 *
 * （どちらにも、別のスレッドでコンパイルする非同期版があり、Web ページでは普通
 * そちらを使う。ここではコードがすぐに必要で、サイズも小さい。数 KB の関数なら
 * 1 ミリ秒もかからない。）
 */
export function buildModule(
  imports: readonly ImportedFunc[],
  funcs: Readonly<Record<string, Func>>,
  memory: { readonly pages: number; readonly shared: boolean },
  table = false,
): Uint8Array<ArrayBuffer> {
  const out: Uint8Array[] = [];
  const text = new TextEncoder();
  const enc = (fill: (f: Func) => void): Uint8Array => {
    const f = new Func([], []);
    fill(f);
    return f["bytes"]();
  };
  const name = (f: Func, s: string): void => {
    const b = text.encode(s);
    f.u(b.length).op(...b);
  };
  const section = (id: number, body: Uint8Array): void => {
    out.push(enc((f) => f.byte(id).u(body.length)), body);
  };
  const defs = Object.entries(funcs);
  const signatures = [...imports, ...defs.map(([, f]) => f)];

  out.push(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])); // "\0asm", version 1
                                                                              // "\0asm"、バージョン 1
  section(1, enc((f) => { // one type per function; duplicates are harmless
                          // 関数ごとに型を 1 つ。重複しても害はない
    f.u(signatures.length);
    for (const s of signatures) f.byte(0x60).u(s.params.length).op(...s.params).u(s.results.length).op(...s.results);
  }));
  section(2, enc((f) => {
    // Importing the memory is what makes all of this work: every module gets
    // the same one, the machine's, instead of having its own.
    // 全体が成り立つのは、メモリをインポートしているから。どのモジュールも独自
    // のメモリは持たず、同じ 1 つのメモリ、つまり本体のメモリを使う。
    f.u(imports.length + (table ? 2 : 1));
    name(f, "env");
    name(f, "memory");
    // 0x02: a memory. Then flags: 1 = has a maximum size, 2 = shared between
    // threads. They have to agree with the memory that is passed in later.
    // The loads and stores are the same for both kinds.
    // 0x02 はメモリを表す。次はフラグで、1 = 最大サイズあり、2 = スレッド間で
    // 共有。後で渡すメモリと一致していなければならない。ロードとストアの命令
    // は、どちらの種類のメモリでも同じ。
    f.op(0x02, memory.shared ? 0x03 : 0x01).u(memory.pages).u(memory.pages);
    if (table) {
      name(f, "env");
      name(f, "table");
      f.op(0x01, 0x70, 0x00).u(1); // table of functions, any size / 関数のテーブル。サイズは自由
    }
    imports.forEach((imp, i) => {
      name(f, "env");
      name(f, imp.name);
      f.byte(0x00).u(i);
    });
  }));
  section(3, enc((f) => {
    f.u(defs.length);
    defs.forEach((_, i) => f.u(imports.length + i));
  }));
  section(7, enc((f) => {
    f.u(defs.length);
    defs.forEach(([n], i) => {
      name(f, n);
      f.byte(0x00).u(imports.length + i);
    });
  }));
  const bodies = defs.map(([, f]) => f.encode());
  const codeSize = bodies.reduce((n, b) => n + b.length, 0);
  const count = enc((f) => f.u(bodies.length));
  out.push(enc((f) => f.byte(10).u(count.length + codeSize)), count, ...bodies);

  const total = out.reduce((n, b) => n + b.length, 0);
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const b of out) {
    bytes.set(b, at);
    at += b.length;
  }
  return bytes;
}
