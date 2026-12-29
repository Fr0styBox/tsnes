/**
 * GameShark codes (outside America: Action Replay).
 *
 * The GameShark sat between console and cartridge. It hooked itself into the
 * game's interrupt handler, and so got to run its own little program many times
 * per second: a list of codes, each of which changes something in RAM. Because
 * it does so again and again, the game can't change it back.
 *
 * A code is TTAAAAAA VVVV: a type, an address in RAM and a value.
 *
 *   80, 81    write 8 or 16 bits
 *   A0, A1    the same, past the CPU's cache (no difference here)
 *   88, 89    the same, but only while the GameShark's button is pressed
 *   D0, D1    do the next code only if there are these 8 or 16 bits at the
 *             address
 *   D2, D3    ... only if there aren't
 *   F0, F1    write once, when the console is switched on
 *   50        5000NNSS IIII: do the next code NN times, with the address
 *             going up by SS and the value by IIII each time
 *
 * The D codes and 50 only mean something together with the code behind them. So
 * one cheat may be several codes, entered in one go: with line breaks, spaces,
 * or nothing in between, as every code has 12 digits.
 *
 * GameShark のコード（アメリカ以外での名前は Action Replay）。
 *
 * GameShark は、本体とカートリッジの間に挿す機器。ゲームの割り込みハンドラに
 * 入り込み、1 秒間に何度も自分の小さなプログラムを実行する。その内容はコードの
 * 一覧で、コードはそれぞれ RAM のどこかを書き換える。何度も書き直すので、ゲーム
 * が値を元に戻しても効果は続く。
 *
 * コードは TTAAAAAA VVVV という形で、種類、RAM のアドレス、値を表す。
 *
 *   80, 81    8 ビットまたは 16 ビットを書き込む
 *   A0, A1    同じだが、CPU のキャッシュを通さない（ここでは違いはない）
 *   88, 89    同じだが、GameShark のボタンが押されている間だけ
 *   D0, D1    アドレスの 8 ビットまたは 16 ビットが値と等しいときだけ、
 *             次のコードを実行する
 *   D2, D3    ... 等しくないときだけ
 *   F0, F1    本体の電源を入れたときに 1 回だけ書き込む
 *   50        5000NNSS IIII: 次のコードを NN 回実行する。1 回ごとに
 *             アドレスは SS、値は IIII ずつ増える
 *
 * D で始まるコードと 50 は、後ろのコードと組み合わせて初めて意味を持つ。
 * そのため、1 つのチートが複数のコードからなることがあり、まとめて入力する。
 * どのコードも 12 桁なので、間は改行でも空白でもよく、何もなくてもよい。
 */

import type { Cheat } from "../shared/cheats";

const enum Kind {
  Write,
  /** While the button is pressed. / ボタンが押されている間。 */
  Button,
  Equal,
  NotEqual,
  /** At power-on. / 電源投入時。 */
  Boot,
  Repeat,
}

export interface Code {
  readonly kind: Kind;
  /** Is it about 16 bits? / 16 ビットを対象にするか。 */
  readonly wide: boolean;
  /** In RDRAM. / RDRAM 内のアドレス。 */
  readonly address: number;
  readonly value: number;
}

const KINDS: Readonly<Record<number, Kind>> = {
  0x80: Kind.Write, 0xa0: Kind.Write, 0x88: Kind.Button, 0xa8: Kind.Button,
  0xd0: Kind.Equal, 0xd2: Kind.NotEqual, 0xf0: Kind.Boot, 0x50: Kind.Repeat,
};

/** The codes in a text. Throws if it isn't one or they make no sense.
 *  文字列に含まれるコードを返す。コードでない場合や、組み合わせが意味をなさない
 *  場合は例外を投げる。 */
export function parseGameShark(input: string): Code[] {
  const digits = input.replace(/[\s:+,;]/g, "");
  if (!/^([0-9a-f]{12})+$/i.test(digits)) {
    throw new Error("expected GameShark codes like 8011A5D9 00FF");
  }
  const codes: Code[] = [];
  for (let i = 0; i < digits.length; i += 12) {
    const type = parseInt(digits.slice(i, i + 2), 16);
    const address = parseInt(digits.slice(i + 2, i + 8), 16);
    const value = parseInt(digits.slice(i + 8, i + 12), 16);
    const kind = KINDS[type === 0x50 ? type : type & 0xfe];
    if (kind === undefined) {
      throw new Error(`GameShark codes of type ${digits.slice(i, i + 2).toUpperCase()} are not supported`);
    }
    const wide = (type & 1) === 1;
    if (!wide && value > 0xff && kind !== Kind.Repeat) {
      throw new Error("a code for 8 bits with a value over FF");
    }
    codes.push({ kind, wide, address, value });
  }
  codes.forEach(({ kind }, i) => {
    const next = codes[i + 1]?.kind;
    if (kind === Kind.Repeat && next !== Kind.Write && next !== Kind.Button && next !== Kind.Boot) {
      throw new Error("a 50 code needs one that writes behind it");
    }
    if ((kind === Kind.Equal || kind === Kind.NotEqual) && next === undefined) {
      throw new Error("a D0-D3 code needs another one behind it, which it is the condition for");
    }
  });
  return codes;
}

export function parseN64Cheat(input: string, label?: string): Cheat {
  const [first] = parseGameShark(input);
  const source = input.trim();
  return {
    source,
    label: label || source,
    // The shared list of cheats has room for one address and value. The rest
    // is in the text, from which GameShark (below) gets everything.
    // コアに共通のチートの一覧には、アドレスと値が 1 つずつしか入らない。残りは
    // 文字列のほうにあり、GameShark（下のクラス）はそこからすべてを読み取る。
    address: first.address,
    value: first.value,
    compare: null,
    enabled: true,
    isRamFreeze: true,
  };
}

/** Does what the codes say. / コードのとおりに実行する。 */
export class GameShark {
  /** Texts that were taken apart before. (This runs every frame.)
   *  一度解析した文字列。（この処理は毎フレーム動く。） */
  private readonly parsed = new Map<string, Code[]>();

  constructor(
    private readonly read: (address: number) => number,
    private readonly write: (address: number, value: number) => void,
  ) {}

  /** `boot`: the console is being switched on. Otherwise a frame is over.
   *  `boot`: 本体の電源が入るところなら true。そうでなければ、フレームが終
   *  わったところ。 */
  run(cheats: readonly Cheat[], button: boolean, boot: boolean): void {
    for (const cheat of cheats) {
      if (!cheat.enabled) continue;
      let codes = this.parsed.get(cheat.source);
      if (!codes) this.parsed.set(cheat.source, (codes = parseGameShark(cheat.source)));
      this.runCodes(codes, button, boot);
    }
  }

  private runCodes(codes: readonly Code[], button: boolean, boot: boolean): void {
    /** All conditions since the last code that did something.
     *  最後に何かを実行したコードより後にある、すべての条件が成り立っているか。 */
    let met = true;
    for (let i = 0; i < codes.length; i++) {
      let code = codes[i];
      if (code.kind === Kind.Equal || code.kind === Kind.NotEqual) {
        if ((this.at(code) === code.value) !== (code.kind === Kind.Equal)) met = false;
        continue;
      }
      let times = 1;
      let step = 0;
      let increase = 0;
      if (code.kind === Kind.Repeat) {
        times = (code.address >> 8) & 0xff;
        step = code.address & 0xff;
        increase = code.value;
        code = codes[++i];
      }
      const due = code.kind === Kind.Boot ? boot : !boot && (code.kind === Kind.Write || button);
      if (due && met) {
        for (let n = 0; n < times; n++) this.put(code.address + n * step, code.value + n * increase, code.wide);
      }
      met = true;
    }
  }

  private at({ address, wide }: Code): number {
    return wide ? (this.read(address) << 8) | this.read(address + 1) : this.read(address);
  }

  private put(address: number, value: number, wide: boolean): void {
    if (wide) this.write(address++, (value >> 8) & 0xff);
    this.write(address, value & 0xff);
  }
}
