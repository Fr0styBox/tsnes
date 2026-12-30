/**
 * What the Game Boy Advance's test ROMs have in common: how to load them, and
 * how to find out what they say.
 *
 * None of them sends its results anywhere. They write on the screen, as they
 * would on a console, so we read it there. There are two ways of writing:
 *
 *  - into a bitmap, pixel by pixel. All ROMs that do this use the same kind of
 *    font: 8 bytes for each character, in the order of ASCII. So we look for
 *    the font in the ROM, and compare.
 *  - with tiles. There, the number of a tile is the character's code.
 *
 * ゲームボーイアドバンスのテスト ROM に共通するもの。読み込み方と、結果の
 * 読み取り方。
 *
 * どのテスト ROM も、結果をどこかへ送ったりはしない。実機と同じように画面に
 * 書くので、そこから読み取る。書き方は 2 通りある。
 *
 *  - ビットマップに、1 ピクセルずつ。これをする ROM はすべて同じ種類の
 *    フォントを使う。1 文字 8 バイトで、ASCII の順に並ぶ。そこで ROM の中の
 *    フォントを探して、比べる。
 *  - タイルで。タイルの番号が、そのまま文字コードになる。
 */

import { existsSync, readFileSync } from "node:fs";
import { Gba } from "../src/cores/gba/gba";
import { romPath } from "./helpers";

export function haveGbaTests(folder: string): boolean {
  return existsSync(romPath(`gba-tests/${folder}`));
}

/** `path` is relative to roms/gba-tests/.
 *  `path` は roms/gba-tests/ からの相対パス。 */
export function loadGba(path: string): Gba {
  return new Gba(new Uint8Array(readFileSync(romPath(`gba-tests/${path}`))));
}

export function runFrames(gba: Gba, frames: number): void {
  for (let i = 0; i < frames; i++) gba.runFrame();
}

const WIDTH = 240;
const FIRST = 32; // the first character of the font is the space / フォントの最初の文字は空白

/** Bit 0 becomes bit 7, and so on.
 *  ビット 0 がビット 7 になる、というように並びを逆にする。 */
function mirror(byte: number): number {
  let result = 0;
  for (let i = 0; i < 8; i++) if (byte & (1 << i)) result |= 0x80 >> i;
  return result;
}

const fonts = new WeakMap<Gba, Map<string, string>>();

/** The font in the ROM: for the 8 bytes of a character, which one it is.
 *  ROM の中のフォント。文字の 8 バイトから、どの文字かを引く。 */
function fontOf(gba: Gba): Map<string, string> {
  const known = fonts.get(gba);
  if (known) return known;
  const characters = new Map<string, string>();
  fonts.set(gba, characters);
  // It begins with a space, which is empty, and an exclamation mark.
  // 空の空白と、感嘆符から始まる。
  const start = [0, 0, 0, 0, 0, 0, 0, 0, 0x18, 0x18, 0x18, 0x18, 0x18, 0, 0x18, 0];
  const rom = Buffer.from(gba.cart.rom16.buffer);
  const font = rom.indexOf(Buffer.from(start));
  if (font < 0) return characters;
  const glyph = (c: number): number[] => [...rom.subarray(font + (c - FIRST) * 8, font + (c - FIRST) * 8 + 8)];
  // In some fonts, the leftmost pixel is the lowest bit; in others, the highest.
  // The vertical line of an F is on the left.
  // 左端のピクセルが最下位ビットのフォントと、最上位ビットのフォントがある。F
  // の縦線は左にある。
  const mirrored = glyph("F".charCodeAt(0))[4] >= 0x20;
  for (let c = 126; c >= FIRST; c--) {
    characters.set((mirrored ? glyph(c).map(mirror) : glyph(c)).join(), String.fromCharCode(c));
  }
  return characters;
}

/** One line of text that was drawn into the bitmap of mode 4, 8 pixels high.
 *  `left` is where it begins, or 4 or 8 or 12... pixels before that.
 *  モード 4 のビットマップに描かれた、高さ 8 ピクセルの 1 行。`left` は、
 *  その始まり。またはそれより 4、8、12... ピクセル左。 */
export function drawnText(gba: Gba, top: number, left = 0): string {
  const font = fontOf(gba);
  let line = "";
  for (let x = left; x + 8 <= WIDTH; x += 4) {
    const cell: number[] = [];
    for (let row = 0; row < 8; row++) {
      let bits = 0;
      for (let i = 0; i < 8; i++) if (gba.ppu.memory.vram[(top + row) * WIDTH + x + i] !== 0) bits |= 1 << i;
      cell.push(bits);
    }
    const character = font.get(cell.join());
    if (character === undefined) continue;
    line += character;
    if (character !== " ") x += 4;
  }
  return line.trim().replace(/ +/g, " ");
}

/** Text made of tiles, on background `n`. `offset`: what to add to a tile's
 *  number to get the character's code.
 *  背景 `n` のタイルで書かれた文字。`offset` は、タイルの番号に足すと文字
 *  コードになる数。 */
export function tileText(gba: Gba, n: number, offset = 0): string {
  const map = ((gba.ppu.read(8 + 2 * n) >>> 8) & 31) * 0x400;
  const lines: string[] = [];
  for (let y = 0; y < 32; y++) {
    let line = "";
    for (let x = 0; x < 32; x++) {
      const code = (gba.ppu.memory.vram16[map + y * 32 + x] & 0x3ff) + offset;
      line += code >= FIRST && code < 127 ? String.fromCharCode(code) : " ";
    }
    if (line.trim()) lines.push(line.trim());
  }
  return lines.join("\n");
}

/** Run until `text` finds what it is looking for, or time is up. Returns the
 *  last text either way.
 *  `text` が探しているものを見つけるか、時間切れになるまで動かす。どちらの
 *  場合も最後の文字を返す。 */
export function runUntil(gba: Gba, text: () => string, wanted: RegExp, maxFrames: number): string {
  let now = "";
  for (let i = 0; i < maxFrames; i++) {
    gba.runFrame();
    now = text();
    if (wanted.test(now)) break;
  }
  return now;
}

/** The tests by jsmolka and those by alyosha, which use jsmolka's framework:
 *  the verdict is in the middle of the screen. The number in "Failed test 045"
 *  can be found in the test's source.
 *  jsmolka 氏のテストと、その枠組みを使う alyosha 氏のテスト。判定は画面の
 *  中央に出る。"Failed test 045"の番号は、テストのソースで調べられる。 */
export function verdict(gba: Gba, maxFrames = 300): string {
  const text = runUntil(gba, () => drawnText(gba, 76), /passed|test \d+/, maxFrames);
  return text === "All tests passed" ? "passed" : text || "no result";
}
