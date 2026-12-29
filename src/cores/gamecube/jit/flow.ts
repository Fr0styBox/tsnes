/**
 * Control flow for a recompiler: jumps between numbered pieces of code, in a
 * language without goto.
 *
 * WebAssembly only has jumps out of a `block` and back to the top of a
 * `loop`. If the pieces ("nodes") stay in address order, a forward jump
 * leaves a block that ends right before its target, and backward jumps make
 * a loop from their target to their source. What is left are jumps into the
 * middle of a loop, for example returning from a call made there. They go
 * to the top of the loop with the target's number in the local `entry`, and
 * the loop starts with a jump table on that. ../../n64/jit/cpu-code.ts does
 * the same, and docs/WEBASSEMBLY.md has a picture.
 *
 * Three nodes, of which node 1 is a loop, become
 *
 *     block                  ;; leave it to get to node 2
 *       block                ;; ... to the loop
 *         block              ;; ... to node 0
 *         end
 *         (node 0)
 *       end
 *       loop
 *         block              ;; ... to node 1
 *         end
 *         (node 1)           ;; `br` to the loop: once more
 *       end
 *     end
 *     (node 2)
 *
 * A block costs nothing. It only gives a place in the code a name, and
 * those without a use are gone once the browser has compiled it. If node 1
 * can also be entered from outside, a jump table goes into the first empty
 * block: `br_table` takes a number from the stack and a list of blocks, and
 * leaves the one with that number.
 *
 * 再コンパイラの制御フロー: goto のない言語で、番号の付いたコードの断片の間を
 * ジャンプする方法。
 *
 * WebAssembly には、`block` の外に出るジャンプと、`loop` の先頭に戻るジャンプ
 * しかない。断片（「ノード」）をアドレス順に並べておくと、前へのジャンプは、飛
 * び先の直前で終わるブロックから出ることで実現できる。後ろへのジャンプがあれ
 * ば、飛び先からジャンプ元までを 1 つのループにする。残るのはループの途中への
 * ジャンプで、例えばループの中で呼んだ関数から戻ってくる場合がある。このとき
 * は、飛び先の番号をローカル変数 `entry` に入れてループの先頭へ飛び、ループの
 * 最初にあるジャンプテーブルで振り分ける。../../n64/jit/cpu-code.ts も同じ方法
 * を使っていて、docs/WEBASSEMBLY.ja.md に図がある。
 *
 * 3 つのノードがあり、ノード 1 がループになっている場合は、次のようになる。
 *
 *     block                  ;; ここから出るとノード 2 へ
 *       block                ;; ... ループへ
 *         block              ;; ... ノード 0 へ
 *         end
 *         (ノード 0)
 *       end
 *       loop
 *         block              ;; ... ノード 1 へ
 *         end
 *         (ノード 1)         ;; loop への `br` で、もう 1 周
 *       end
 *     end
 *     (ノード 2)
 *
 * ブロックにコストはかからない。コードの中の位置に名前を付けるだけで、使われ
 * ないブロックは、ブラウザがコンパイルすると消えてしまう。ノード 1 に外から入る
 * こともある場合は、最初の空のブロックにジャンプテーブルを置く。`br_table` は、
 * スタックから番号を取り出し、並べられたブロックの中からその番号のものを選んで
 * 外に出る。
 */

import { type Func, type Label, Op } from "../../n64/jit/wasm";

/** A stretch of nodes entered from the top; `loop` if jumps from inside it
 *  go back there.
 *  先頭から入る、ひと続きのノード。中から先頭に戻るジャンプがあれば、`loop` が
 *  true になる。 */
interface Group {
  readonly first: number;
  readonly last: number;
  readonly loop: boolean;
  /** What is in it, in order: nodes, and smaller loops.
   *  中身を順に並べたもの。ノードと、内側の小さなループ。 */
  readonly parts: (number | Group)[];
  /** While it is being written: the loop itself, and for each part the block
   *  that ends where it begins.
   *  書き出している間だけ使う。ループそのものと、各部分について、その直前で
   *  終わるブロック。 */
  top: Label | null;
  starts: Label[];
}
const firstOf = (p: number | Group): number => (typeof p === "number" ? p : p.first);
const lastOf = (p: number | Group): number => (typeof p === "number" ? p : p.last);

export class Flow {
  /** What to put in `entry` to get to a node; for those that need it.
   *  各ノードに行くために `entry` に入れる値。必要なノードだけ。 */
  readonly numbers = new Map<number, number>();
  private readonly root: Group;
  /** The groups we are in while writing, from the outside in.
   *  書き出し中に、今いるグループ。外側から順に並ぶ。 */
  private readonly groups: Group[] = [];

  /** `next[i]`: where node i can jump to. `outside`: nodes that can be
   *  entered from outside. `top` is the most important one: number 1.
   *  `next[i]`: ノード i のジャンプ先。`outside`: 外から入れるノード。`top`:
   *  いちばん重要なノードで、番号は 1 になる。 */
  constructor(next: readonly (readonly number[])[], outside: ReadonlySet<number>, top: number) {
    const n = next.length;
    const ends = new Int32Array(n).fill(-1); // last node of the loop starting here
                                             // ここから始まるループの最後のノード
    next.forEach((to, i) => to.forEach((j) => {
      if (j <= i) ends[j] = Math.max(ends[j], i);
    }));
    // Where loops overlap, the earlier one grows to contain the later.
    // ループどうしが重なるときは、先に始まる方を、後の方を含むまで広げる。
    for (let again = true; again; ) {
      again = false;
      for (let i = 0; i < n; i++) {
        for (let j = i + 1; j <= ends[i]; j++) {
          if (ends[j] > ends[i]) {
            ends[i] = ends[j];
            again = true;
          }
        }
      }
    }
    const group = (first: number, last: number, loop: boolean): Group => {
      const parts: (number | Group)[] = [];
      for (let i = first; i <= last; i++) {
        if (ends[i] < 0 || (loop && i === first)) parts.push(i);
        else {
          parts.push(group(i, ends[i], true));
          i = ends[i];
        }
      }
      return { first, last, loop, parts, top: null, starts: [] };
    };
    // Give a number to each node that can't always be reached by leaving a
    // block: entrances, and those in the middle of a loop (which begins at h)
    // that something outside of it jumps to.
    // ブロックから出るだけでは行けないことがあるノードに、番号を付ける。外から
    // の入口と、ループ（h から始まる）の途中にあって、そのループの外から
    // ジャンプされるノードがそうだ。
    const number = (i: number): void => {
      if (!this.numbers.has(i)) this.numbers.set(i, this.numbers.size + 1);
    };
    number(top);
    for (let i = 0; i < n; i++) {
      if (outside.has(i)) number(i);
      for (const j of next[i]) for (let h = 0; h < j; h++) if (ends[h] >= j && (i < h || i > ends[h])) number(j);
    }
    this.root = group(0, n - 1, false);
  }

  /** Write it all; `node` writes one piece.
   *  全体を書き出す。`node` は、断片を 1 つ書き出す関数。 */
  write(f: Func, entry: number, node: (i: number) => void): void {
    this.writeGroup(this.root, f, entry, node);
  }

  /** Write a loop, or the whole, and everything in it.
   *  1 つのループ、または全体を、中身も含めて書き出す。 */
  private writeGroup(g: Group, f: Func, entry: number, node: (i: number) => void): void {
    this.groups.push(g);
    g.top = g.loop ? f.loop() : null;
    g.starts = [];
    for (let p = g.parts.length - 1; p >= 0; p--) g.starts[p] = f.block();
    // Where to go for each number. If the node is in a smaller loop, that is its
    // top, where there is another table. Those that aren't in here at all can't
    // occur.
    // 番号ごとの行き先。ノードが内側のループにあれば、そのループの先頭へ行く。
    // そこにも別のテーブルがある。この中にないノードの番号が来ることはない。
    const table: Label[] = [g.starts[0]];
    let needed = false;
    for (const [i, no] of this.numbers) {
      const p = g.parts.findIndex((part) => i >= firstOf(part) && i <= lastOf(part));
      table[no] = g.starts[Math.max(p, 0)];
      if (p > 0) needed = true;
    }
    if (needed) {
      // Nearly always it's just the next time around, and `entry` is 0. A test
      // for that is quicker than a jump through a table.
      // ほとんどの場合は次の周に入っただけで、`entry` は 0。先にそれを調べる方
      // が、テーブルを引いてジャンプするより速い。
      if (g.loop) f.get(entry).op(Op.i32_eqz).brIf(g.starts[0]);
      f.get(entry).brTable(table, g.starts[0]);
    }
    for (const part of g.parts) {
      f.end();
      if (typeof part === "number") {
        if (this.numbers.has(part)) f.i32(0).set(entry); // it has done its work / もう役目は済んだ
        node(part);
      } else this.writeGroup(part, f, entry, node);
    }
    if (g.loop) f.end();
    this.groups.pop();
  }

  /** Jump to node j. `behind`: we are at the very end of the node before it,
   *  and can just go on. Otherwise, look for it from the inside out: in the
   *  smallest group that has it, it's the top, a part, or inside a part.
   *  ノード j へジャンプする。`behind`: 直前のノードの末尾にいるので、そのまま
   *  進めばよい。そうでなければ、内側から外側へ探していく。j を含む最小の
   *  グループの中で、j はその先頭か、部分の 1 つか、部分の中にある。 */
  goto(f: Func, entry: number, j: number, behind = false): void {
    if (behind) return;
    for (let d = this.groups.length - 1; ; d--) {
      const g = this.groups[d];
      if (j < g.first || j > g.last) continue;
      if (g.loop && j === g.first) {
        f.br(g.top!);
        return;
      }
      const p = g.parts.findIndex((part) => j <= lastOf(part));
      if (j !== firstOf(g.parts[p])) f.i32(this.numbers.get(j)!).set(entry);
      f.br(g.starts[p]);
      return;
    }
  }
}
