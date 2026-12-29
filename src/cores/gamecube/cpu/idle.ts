/**
 * Loops that only wait.
 *
 * For half of the time or more, a game has nothing to do and waits for the next
 * picture. The operating system's idle thread looks at a variable, over and
 * over, until an interrupt handler changes it:
 *
 *   again:  lwz    r0, 0(r3)
 *           cmpwi  r0, 0
 *           beq    again
 *
 * One time around such a loop changes nothing, so neither do a million. And
 * nothing else happens until the processor's turn is over (../gamecube.ts). So
 * when the jump back is taken, the rest of the turn can be skipped.
 *
 * That is true if the loop
 *
 *   - has no jumps but the last one, and only loads, compares and simple
 *     calculations;
 *   - doesn't use any register that it changed the last time around. Else it
 *     could be counting;
 *   - loads from RAM only. Hardware registers may depend on the time, or
 *     change when they are read. Which it is can only be seen when the load
 *     is executed: those that aren't from RAM leave their address in
 *     TOUCHED.
 *
 * This isn't an optimization in the compiler alone: the interpreter does it
 * too, and both skip at exactly the same places.
 *
 * 待つだけのループ。
 *
 * ゲームは、半分かそれ以上の時間はすることがなく、次の画面を待っている。
 * その間、OS のアイドルスレッドは、割り込みハンドラが書き換えるまで、ある変数を
 * 繰り返し調べている。
 *
 *   again:  lwz    r0, 0(r3)
 *           cmpwi  r0, 0
 *           beq    again
 *
 * このようなループは、1 周しても何も変えない。だから 100 万周しても同じことだ。
 * しかも、CPU の持ち時間が終わるまで、ほかには何も起きない（../gamecube.ts）。
 * したがって、後ろへのジャンプが成立したら、残りの持ち時間は飛ばしてよい。
 *
 * これが正しいのは、次の条件を満たすループに限られる。
 *
 * - 最後の 1 つを除いてジャンプがなく、ロードと比較と単純な計算だけでできて
 *   いる。
 * - 前の周で変えたレジスタの値を使わない。使っていれば、何かを数えているかもし
 *   れない。
 * - RAM からしかロードしない。ハードウェアレジスタは、時刻によって値が変
 *   わったり、読むことで値が変わったりする。どこから読むかはロードを実行する
 *   まで分からないので、RAM 以外から読んだロードは、自分のアドレスを TOUCHED に
 *   残す。
 *
 * これはコンパイラだけの最適化ではない。インタプリタも同じことをし、どちらも
 * まったく同じ場所で飛ばす。
 */

/**
 * Some games wait in loops of their own, too complicated for this: they call
 * functions, write to memory, turn interrupts off and on. By game (its ID and
 * version), the addresses of jumps back that mean "nothing to do yet".
 *
 * 独自の待ちループを持つゲームもある。関数を呼び、メモリに書き込み、割り込みを
 * 禁止したり許可したりするので、ここの判定では複雑すぎて扱えない。そこで、
 * 「まだすることがない」ことを意味する後ろへのジャンプのアドレスを、ゲーム（ID
 * とバージョン）ごとに並べておく。
 */
export const IDLE_JUMPS: Readonly<Record<string, readonly number[]>> = {
  // Melee, USA, 1.02: until the video interrupt has read the controllers.
  // 大乱闘スマッシュブラザーズ DX、北米版 1.02: ビデオ割り込みがコントローラー
  // を読み終えるまで。
  "GALE01-2": [0x801a4db4],
};

/** Longest loop to look at, in instructions. / 調べるループの最大の長さ（命令数）。 */
export const IDLE_LENGTH = 8;

/** Registers that an instruction reads and writes, as bits; null if it's not
 *  allowed in an idle loop. Those are stores, calls, anything with a carry, and
 *  loads that change their address ("with update").
 *  命令が読むレジスタと書くレジスタを、ビットで表す。待ちループにあってはなら
 *  ない命令なら null。ストア、関数呼び出し、キャリーを使う命令すべて、そして
 *  アドレスを更新するロード（"with update"）がそれにあたる。 */
function effect(op: number): { reads: number; writes: number } | null {
  const bit = (r: number): number => 1 << r;
  const d = bit((op >>> 21) & 31);
  const a = bit((op >>> 16) & 31);
  const b = bit((op >>> 11) & 31);
  const base = (op >>> 16) & 31 ? a : 0; // as a base address, 0 isn't a register
                                         // ベースアドレスでは、0 はレジスタではない
  switch (op >>> 26) {
    case 10: case 11: return { reads: a, writes: 0 }; // cmplwi, cmpwi
    case 14: case 15: return { reads: base, writes: d }; // addi, addis
    case 21: case 24: case 28: return { reads: d, writes: a }; // rlwinm, ori, andi.
    case 32: case 34: case 40: case 42: return { reads: base, writes: d }; // lwz, lbz, lhz, lha
    case 31:
      switch ((op >>> 1) & 0x3ff) {
        case 0: case 32: return { reads: a | b, writes: 0 }; // cmpw, cmplw
        case 28: case 444: return { reads: d | b, writes: a }; // and, or
        case 26: case 922: case 954: return { reads: d, writes: a }; // cntlzw, extsh, extsb
      }
  }
  return null;
}

/** Is the code from `start` to the jump at `end` an idle loop?
 *  `start` から `end` のジャンプまでのコードは、待ちループか。 */
export function isIdleLoop(start: number, end: number, fetch: (pc: number) => number): boolean {
  if (end < start || end - start >= 4 * IDLE_LENGTH) return false;
  const jump = fetch(end);
  // `b` (18) or `bc` (16). Not one that counts CTR down, or sets LR: the last
  // bit, and the one in BO that says "leave CTR alone".
  // `b`（18）か `bc`（16）であること。ただし、CTR を減らすものと LR に書き込む
  // ものは除く。それぞれ、BO の中の「CTR に触らない」ビットと、命令の最下位
  // ビットで分かる。
  if (jump & 1 || !(jump >>> 26 === 18 || (jump >>> 26 === 16 && jump & 0x800000))) return false;
  let written = 0;
  let early = 0; // read before they were written / 書き込まれる前に読まれたもの
  for (let pc = start; pc < end; pc += 4) {
    const e = effect(fetch(pc));
    if (!e) return false;
    early |= e.reads & ~written;
    written |= e.writes;
  }
  // A register in both sets carries something from one time around to the next.
  // 両方の集合に入っているレジスタは、ある周から次の周へ値を持ち越している。
  return (early & written) === 0;
}
