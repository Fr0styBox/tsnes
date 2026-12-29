/**
 * The cheat codes of the NES: Game Genie codes, written in letters, and raw hex
 * codes. This file only knows how NES codes are written. The engine that
 * applies them is shared by all systems; see ../shared/cheats.ts.
 *
 * In a Game Genie code, each of the 16 letters (APZLGITYEOXUKSVN) stands for a
 * nibble, and the bits of the nibbles are spread over different positions. To
 * decode a code, it is enough to put the bits back in order.
 *
 * NES（ファミコン）のチートコード: 文字で書く Game Genie のコードと、16 進数で
 * 直接書くコード。このファイルが扱うのは NES のコードの書き方だけで、実際に適用
 * する部分は全機種共通（../shared/cheats.ts を参照）。
 *
 * Game Genie のコードでは、16 種類の文字（APZLGITYEOXUKSVN）がそれぞれ 4 ビット
 * の値を表し、そのビットがいろいろな位置に散らばっている。解読するには、ビット
 * を元の位置に並べ直せばよい。
 */

import type { Cheat, DecodedCode } from "../shared/cheats";

const LETTERS = "APZLGITYEOXUKSVN";

/** Decode a 6- or 8-letter Game Genie code. Throws on bad input.
 *  6 文字または 8 文字の Game Genie コードを解読する。正しくない入力では例外を
 *  投げる。 */
export function decodeGameGenie(codeRaw: string): DecodedCode {
  const code = codeRaw.toUpperCase().trim();
  if (!/^[APZLGITYEOXUKSVN]{6}$|^[APZLGITYEOXUKSVN]{8}$/.test(code)) {
    throw new Error(`not a Game Genie code: "${codeRaw}"`);
  }
  // Letter -> number 0-15.
  // 文字 → 0〜15 の数。
  const n = [...code].map((ch) => LETTERS.indexOf(ch));

  // Which bit of which letter goes where is fixed by the device.
  // どの文字のどのビットがどこに入るかは、装置で決まっている。
  const address =
    0x8000 |
    ((n[3] & 7) << 12) |
    ((n[5] & 7) << 8) |
    ((n[4] & 8) << 8) |
    ((n[2] & 7) << 4) |
    ((n[1] & 8) << 4) |
    (n[4] & 7) |
    (n[3] & 8);

  // Six letters replace the byte at an address. Eight letters add a compare
  // value: replace it only where the original byte matches, so the code
  // leaves other banks at the same address alone.
  // 6 文字のコードは、あるアドレスのバイトを置き換える。8 文字のコードには比較
  // 値が加わり、元のバイトがその値と同じときだけ置き換える。そのため、同じ
  // アドレスに現れる別のバンクには影響しない。
  if (n.length === 6) {
    const value = ((n[1] & 7) << 4) | ((n[0] & 8) << 4) | (n[0] & 7) | (n[5] & 8);
    return { address, value, compare: null };
  }
  const value = ((n[1] & 7) << 4) | ((n[0] & 8) << 4) | (n[0] & 7) | (n[7] & 8);
  const compare =
    ((n[7] & 7) << 4) | ((n[6] & 8) << 4) | (n[6] & 7) | (n[5] & 8);
  return { address, value, compare };
}

/** Parse user input: a Game Genie code or "AAAA:VV" / "AAAA?CC:VV" hex.
 *  入力を解釈する: Game Genie のコードか、16 進の"AAAA:VV" / "AAAA?CC:VV"。 */
export function parseCheat(input: string, label = ""): Cheat {
  const text = input.trim();
  const rawMatch = /^([0-9a-fA-F]{1,4})(?:\?([0-9a-fA-F]{1,2}))?:([0-9a-fA-F]{1,2})$/.exec(
    text,
  );
  if (rawMatch) {
    const address = parseInt(rawMatch[1], 16);
    return {
      source: text,
      label: label || text,
      enabled: true,
      address,
      value: parseInt(rawMatch[3], 16),
      compare: rawMatch[2] !== undefined ? parseInt(rawMatch[2], 16) : null,
      // Below $8000 is RAM, where a value has to be written again every
      // frame. Above it is ROM, where the read itself is intercepted.
      // $8000 より下は RAM なので、値を毎フレーム書き直す必要がある。それより上
      // は ROM なので、読み込んだ値のほうを差し替える。
      isRamFreeze: address < 0x8000,
    };
  }
  const decoded = decodeGameGenie(text);
  return {
    source: text.toUpperCase(),
    label: label || text.toUpperCase(),
    enabled: true,
    ...decoded,
    isRamFreeze: false,
  };
}

