/**
 * Cheats for the GameCube. There were two devices, and each has its own format:
 * Gecko codes (gecko-codes.ts) and Action Replay codes (action-replay.ts). This
 * file takes apart what somebody typed, and executes all cheats once per field.
 *
 * Both kinds are lines of two words, and even look the same: 04001000 00000063
 * writes 32 bits in both. But most of the others mean different things. So it has
 * to be said which kind it is. Encrypted Action Replay codes can be recognized by
 * their dashes, and for others, "AR" comes first. All else is Gecko.
 *
 * A cheat may also have the lines that Dolphin uses in its files: "$" and the
 * name, and "*" with a note.
 *
 * ゲームキューブのチート。装置が 2 種類あり、それぞれに独自の形式がある。Gecko コード
 * （gecko-codes.ts）と Action Replay のコード（action-replay.ts）だ。このファイルは、入
 * 力された文字列を解釈し、1 フィールドに 1 回、すべてのチートを実行する。
 *
 * どちらも 2 つのワードからなる行の並びで、見た目も同じ。04001000 00000063 なら、どちら
 * でも 32 ビットを書き込む。しかし、ほかのほとんどは意味が違うので、どちらなのかを示す必
 * 要がある。暗号化された Action Replay のコードは、ハイフンがあるのでわかる。暗号化されて
 * いないものには、先頭に「AR」を付ける。それ以外は Gecko とみなす。
 *
 * Dolphin のファイルで使われる行があってもよい。「$」で始まる名前と、「*」で始まる説明。
 */

import { type Cheat, CheatEngine } from "../../shared/cheats";
import type { StateReader, StateWriter } from "../../shared/serialize";
import { checkActionReplay, decryptActionReplay, runActionReplay } from "./action-replay";
import { checkGecko, GeckoHandler } from "./gecko-codes";

/** Bytes that are read or written at once. / 一度に読み書きするバイト数。 */
export type Size = 1 | 2 | 4;

/** What cheats can do to the console. / チートが本体に対してできること。 */
export interface CheatMemory {
  /** With addresses as the program uses them. Where there's no RAM, it's 0, and
   *  nothing is written. Bits of the value that don't fit are left out.
   *  アドレスはプログラムが使うもの。RAM のない場所では、読むと 0 で、書いても何も起こら
   *  ない。値のうち、入りきらないビットは無視する。 */
  read(address: number, size: Size): number;
  write(address: number, size: Size, value: number): void;
  /** Run a function that is in memory. Throws if it doesn't return, or can't be executed.
   *  メモリにある関数を実行する。戻ってこないか、実行できなければ例外を投げる。 */
  call(address: number): void;
}

/** A cheat, taken apart. / 解釈したチート。 */
interface Codes {
  readonly kind: "gecko" | "action-replay";
  readonly words: readonly number[];
}

/** Where the lines of Gecko codes are. The console's system leaves this part of
 *  its memory alone, and Gecko OS uses it as well.
 *  Gecko コードの行を置く場所。本体のシステムはメモリのこの部分を使わず、Gecko OS もここを
 *  使う。 */
const ROOM = 0x80001800;
const ROOM_END = 0x80003000;

const EXPECTED = "expected Gecko codes like 0445BF28 000003E7, or Action Replay codes like G12C-TMX0-WRT5C";

/** Take apart a text. Throws if it isn't a cheat or makes no sense.
 *  文字列を解釈する。チートでないか、意味をなさなければ例外を投げる。 */
function parse(text: string): Codes & { name: string } {
  const lines = text.split("\n").map((line) => line.trim());
  const names = lines.filter((line) => line.startsWith("$"));
  if (names.length > 1) throw new Error("these are several cheats: please add them one by one");
  const name = (names[0] ?? "").slice(1).trim();
  let code = lines.filter((line) => !/^[$*#]/.test(line)).join(" ").toUpperCase().trim();
  if (code.includes("-")) {
    const all = code.replace(/[\s-]/g, "");
    if (!/^([0-9A-Z]{13})+$/.test(all)) throw new Error(EXPECTED);
    const words = decryptActionReplay(all.match(/.{13}/g)!);
    checkActionReplay(words);
    return { kind: "action-replay", words, name };
  }
  const isActionReplay = /^AR[\s:]/.test(code);
  if (isActionReplay) code = code.slice(3);
  const digits = code.replace(/\s/g, "");
  if (!/^([0-9A-F]{16})+$/.test(digits)) throw new Error(EXPECTED);
  const words = digits.match(/.{8}/g)!.map((word) => parseInt(word, 16));
  if (isActionReplay) {
    checkActionReplay(words);
    return { kind: "action-replay", words, name };
  }
  // Lists for Gecko OS begin with this line.
  // Gecko OS 用の一覧は、この行で始まる。
  if (words[0] === 0x00d0c0de && words[1] === 0x00d0c0de) words.splice(0, 2);
  const known = checkGecko(words);
  if (known.length === 0) throw new Error(EXPECTED);
  return { kind: "gecko", words: known, name };
}

const bytesOf = ({ kind, words }: Codes): number => (kind === "gecko" ? 4 * words.length : 0);

/** For the page: a new cheat, to be added to those that are there.
 *  ページ用。いまあるチートに追加する、新しいチートを作る。 */
export function parseGameCubeCheat(input: string, label = "", others: readonly Cheat[] = []): Cheat {
  const source = input.trim();
  const codes = parse(source);
  const all = new Set([source, ...others.map((cheat) => cheat.source)]);
  if ([...all].reduce((sum, text) => sum + bytesOf(parse(text)), 0) > ROOM_END - ROOM) {
    throw new Error("there is no room for so many Gecko codes: please remove some first");
  }
  const [first] = source.split("\n");
  return {
    source,
    label: label || codes.name || first,
    // The shared list has room for one address and value. Here, all is in the text.
    // コアに共通の一覧には、アドレスと値が 1 つずつしか入らない。ここでは、すべてが文字列
    // のほうにある。
    address: codes.words[0],
    value: codes.words[1],
    compare: null,
    enabled: true,
    isRamFreeze: true,
  };
}

export class GameCubeCheats extends CheatEngine {
  private readonly gecko: GeckoHandler;
  /** Which lines are where in the console's memory, by the text of the cheat. A
   *  place is kept when a cheat is switched off: the game may be in the middle of
   *  instructions that are there.
   *  どのチートの行が、本体のメモリのどこにあるか。チートの文字列で区別する。チートをオフ
   *  にしても、場所は残しておく。ゲームが、そこにある命令の途中を実行しているかもしれない
   *  ため。 */
  private readonly placed = new Map<string, number>();
  /** Has the list changed since the last field? / 前のフィールドのあとに一覧が変わったか。 */
  private changed = false;
  /** Texts that were taken apart before. / 一度解釈した文字列。 */
  private readonly known = new Map<string, Codes>();
  /** A cheat went wrong and was switched off. / チートが失敗し、オフにされた。 */
  onFailure: (cheat: Cheat, reason: string) => void = () => {};

  constructor(private readonly memory: CheatMemory) {
    super();
    this.gecko = new GeckoHandler(memory);
  }

  override refresh(): void {
    super.refresh();
    this.changed = true;
  }

  private codes(cheat: Cheat): Codes {
    let codes = this.known.get(cheat.source);
    if (!codes) this.known.set(cheat.source, (codes = parse(cheat.source)));
    return codes;
  }

  /** A field is over: do what the codes say. / フィールドの終わりに、コードを実行する。 */
  run(): void {
    if (this.changed) this.settle();
    for (const cheat of this.cheats) {
      if (!cheat.enabled) continue;
      try {
        this.execute(cheat);
      } catch (e) {
        // Codes contain programs, and those can have mistakes. The game goes on without.
        // コードにはプログラムが含まれ、間違いもありうる。ゲームは、そのチートなしで続ける。
        cheat.enabled = false;
        this.refresh();
        this.onFailure(cheat, e instanceof Error ? e.message : String(e));
      }
    }
  }

  private execute(cheat: Cheat): void {
    const codes = this.codes(cheat);
    if (codes.kind === "action-replay") return runActionReplay(codes.words, this.memory);
    const at = this.placed.get(cheat.source);
    if (at !== undefined) this.gecko.run(at, at + bytesOf(codes));
  }

  /** Bring memory in line with the list. / メモリを一覧に合わせる。 */
  private settle(): void {
    this.changed = false;
    const wanted = new Map(this.cheats.filter((c) => c.enabled).map((c) => [c.source, this.codes(c)] as const));
    for (const [source, at] of this.placed) {
      if (!wanted.has(source)) this.gecko.undo(at, at + bytesOf(this.known.get(source) ?? parse(source)));
    }
    if (this.place(wanted)) return;
    // It's full of old ones. Then these have to go, even though the game might just be in
    // one of them. There is no other room.
    // 古いものでいっぱいになった。ゲームがちょうどその中を実行しているおそれはあるが、
    // ほかに場所がないので片付ける。
    this.gecko.undo(ROOM, ROOM_END);
    this.placed.clear();
    this.place(wanted);
  }

  /** Copy those that aren't there yet, behind the others. False if they don't fit.
   *  まだないものを、ほかのものの後ろにコピーする。入りきらなければ false。 */
  private place(wanted: ReadonlyMap<string, Codes>): boolean {
    let end = ROOM;
    for (const [source, at] of this.placed) end = Math.max(end, at + bytesOf(this.known.get(source) ?? parse(source)));
    for (const [source, codes] of wanted) {
      if (codes.kind !== "gecko" || this.placed.has(source)) continue;
      if (end + bytesOf(codes) > ROOM_END) return false;
      codes.words.forEach((word, i) => this.memory.write(end + 4 * i, 4, word));
      this.placed.set(source, end);
      end += bytesOf(codes);
    }
    return true;
  }

  override saveState(w: StateWriter): void {
    super.saveState(w);
    this.gecko.saveState(w);
    w.u32(this.placed.size);
    for (const [source, at] of this.placed) {
      w.text(source);
      w.u32(at);
    }
  }
  override loadState(r: StateReader): void {
    super.loadState(r); // also says that the list has changed, so run() looks again
                        // 一覧が変わったことにもなるので、run()が調べ直す
    this.gecko.loadState(r);
    this.placed.clear();
    for (let n = r.u32(); n > 0; n--) this.placed.set(r.text(), r.u32());
  }
}
