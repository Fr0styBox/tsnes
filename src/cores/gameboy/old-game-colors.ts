/**
 * Colours for games that don't have any.
 *
 * A Game Boy Color also runs the old, black-and-white games, and shows them in
 * colour. The boot ROM chooses the colours, before the game starts: ten in
 * all, four for the background and three for each kind of sprite. Nintendo
 * picked nice ones for about ninety of its own games.
 *
 * To recognize a game, the boot ROM adds up the 16 bytes of the title. If
 * two games have the same sum, the title's fourth letter decides. It only
 * looks if the publisher is Nintendo; everybody else, and everything unknown,
 * gets green and blue with red sprites. (Holding a direction and a button
 * while the logo is shown selects one of twelve by hand. That is left out
 * here.)
 *
 * The tables below are from the boot ROM that comes with the SameBoy emulator
 * (BootROMs/cgb_boot.asm), which chooses the same as the original. Its licence:
 *
 *   Copyright (c) 2015-2026 Lior Halphon
 *
 *   Permission is hereby granted, free of charge, to any person obtaining a
 *   copy of this software and associated documentation files (the "Software"),
 *   to deal in the Software without restriction, including without limitation
 *   the rights to use, copy, modify, merge, publish, distribute, sublicense,
 *   and/or sell copies of the Software, and to permit persons to whom the
 *   Software is furnished to do so, subject to the following conditions:
 *
 *   The above copyright notice and this permission notice shall be included in
 *   all copies or substantial portions of the Software.
 *
 *   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 *   IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 *   FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL
 *   THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 *   LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
 *   FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER
 *   DEALINGS IN THE SOFTWARE.
 *
 * 色を持たないゲームのための色。
 *
 * ゲームボーイカラーでは古い白黒のゲームも動き、色が付いて表示される。色を選ぶ
 * のはブート ROM で、ゲームが始まる前に決まる。全部で 10 色。背景に 4 色、2
 * 種類のスプライトに 3 色ずつ。任天堂は、自社のゲームの約 90 本に、よく合う色を
 * 用意した。
 *
 * ゲームを見分けるために、ブート ROM はタイトルの 16 バイトを合計する。合計が
 * 同じゲームがあるときは、タイトルの 4 文字目で決める。調べるのは、発売元が
 * 任天堂の場合だけ。ほかの会社のゲームや知らないゲームでは、緑と青に、赤い
 * スプライトになる。（ロゴが出ている間に方向とボタンを押していると、12 種類から
 * 自分で選べる。ここでは省いた。）
 *
 * 下の表は、SameBoy エミュレーターに付属するブート ROM（BootROMs/cgb_boot.asm）
 * のもの。選ばれる色は、本物と同じ。ライセンスは上に示したとおり。
 */

/** Sum of the title, its fourth letter if that matters, and a number in
 *  COMBINATIONS.
 *  タイトルの合計、必要ならその 4 文字目、COMBINATIONS での番号。 */
const GAMES: readonly (readonly [sum: number, letter: string, combination: number])[] = [
  [0x88, "", 4], // ALLEY WAY
  [0x16, "", 5], // YAKUMAN
  [0x36, "", 35], // BASEBALL, (Game and Watch 2)
  [0xd1, "", 34], // TENNIS
  [0xdb, "", 3], // TETRIS
  [0xf2, "", 31], // QIX
  [0x3c, "", 15], // DR.MARIO
  [0x8c, "", 10], // RADARMISSION
  [0x92, "", 5], // F1RACE
  [0x3d, "", 19], // YOSSY NO TAMAGO
  [0x5c, "", 36],
  [0x58, "", 7], // X
  [0xc9, "", 37], // MARIOLAND2
  [0x3e, "", 30], // YOSSY NO COOKIE
  [0x70, "", 44], // ZELDA
  [0x1d, "", 21],
  [0x59, "", 32],
  [0x69, "", 31], // TETRIS FLASH
  [0x19, "", 20], // DONKEY KONG
  [0x35, "", 5], // MARIO'S PICROSS
  [0xa8, "", 33],
  [0x14, "", 13], // POKEMON RED, (GAMEBOYCAMERA G)
  [0xaa, "", 14], // POKEMON GREEN
  [0x75, "", 5], // PICROSS 2
  [0x95, "", 29], // YOSSY NO PANEPON
  [0x99, "", 5], // KIRAKIRA KIDS
  [0x34, "", 18], // GAMEBOY GALLERY
  [0x6f, "", 9], // POCKETCAMERA
  [0x15, "", 3],
  [0xff, "", 2], // BALLOON KID
  [0x97, "", 26], // KINGOFTHEZOO
  [0x4b, "", 25], // DMG FOOTBALL
  [0x90, "", 25], // WORLD CUP
  [0x17, "", 41], // OTHELLO
  [0x10, "", 42], // SUPER RC PRO-AM
  [0x39, "", 26], // DYNABLASTER
  [0xf7, "", 45], // BOY AND BLOB GB2
  [0xf6, "", 42], // MEGAMAN
  [0xa2, "", 45], // STAR WARS-NOA
  [0x49, "", 36],
  [0x4e, "", 38], // WAVERACE
  [0x43, "", 26],
  [0x68, "", 42], // LOLO2
  [0xe0, "", 30], // YOSHI'S COOKIE
  [0x8b, "", 41], // MYSTIC QUEST
  [0xf0, "", 34],
  [0xce, "", 34], // TOPRANKINGTENNIS
  [0x0c, "", 5], // MANSELL
  [0x29, "", 42], // MEGAMAN3
  [0xe8, "", 6], // SPACE INVADERS
  [0xb7, "", 5], // GAME&WATCH
  [0x86, "", 33], // DONKEYKONGLAND95
  [0x9a, "", 25], // ASTEROIDS/MISCMD
  [0x52, "", 42], // STREET FIGHTER 2
  [0x01, "", 42], // DEFENDER/JOUST
  [0x9d, "", 40], // KILLERINSTINCT95
  [0x71, "", 2], // TETRIS BLAST
  [0x9c, "", 16], // PINOCCHIO
  [0xbd, "", 25],
  [0x5d, "", 42], // BA.TOSHINDEN
  [0x6d, "", 42], // NETTOU KOF 95
  [0x67, "", 5],
  [0x3f, "", 0], // TETRIS PLUS
  [0x6b, "", 39], // DONKEYKONGLAND 3
  [0xb3, "B", 36],
  [0x46, "E", 22], // SUPER MARIOLAND
  [0x28, "F", 25], // GOLF
  [0xa5, "A", 6], // SOLARSTRIKER
  [0xc6, "A", 32], // GBWARS
  [0xd3, "R", 12], // KAERUNOTAMENI
  [0x27, "B", 36],
  [0x61, "E", 11], // POKEMON BLUE
  [0x18, "K", 39], // DONKEYKONGLAND
  [0x66, "E", 18], // GAMEBOY GALLERY2
  [0x6a, "K", 39], // DONKEYKONGLAND 2
  [0xbf, " ", 24], // KID ICARUS
  [0x0d, "R", 31], // TETRIS2
  [0xf4, "-", 50],
  [0xb3, "U", 17], // MOGURANYA
  [0x46, "R", 46],
  [0x28, "A", 6], // GALAGA&GALAXIAN
  [0xa5, "R", 27], // BT2RAGNAROKWORLD
  [0xc6, " ", 0], // KEN GRIFFEY JR
  [0xd3, "I", 47],
  [0x27, "N", 41], // MAGNETIC SOCCER
  [0x61, "A", 41], // VEGAS STAKES
  [0x18, "I", 0],
  [0x66, "L", 0], // MILLI/CENTI/PEDE
  [0x6a, "I", 19], // MARIO & YOSHI
  [0xbf, "C", 34], // SOCCER
  [0x0d, "E", 23], // POKEBOM
  [0xf4, " ", 18], // G&W GALLERY
  [0xb3, "R", 29], // TETRIS ATTACK
];

/** Three places in COLORS: where the four colours of OBJ palette 0, OBJ
 *  palette 1 and the background start. Mostly multiples of four, but some
 *  begin a colour earlier, so that they overlap.
 *  COLORS の中の 3 つの位置。OBJ パレット 0、OBJ パレット 1、背景の 4 色が、
 *  それぞれどこから始まるか。ほとんどは 4 の倍数だが、1 色手前から始まり、隣と
 *  重なるものもある。 */
const COMBINATIONS: readonly (readonly [obj0: number, obj1: number, bg: number])[] = [
  [16, 16, 116], [72, 72, 72], [80, 80, 80], [96, 96, 96], [36, 36, 36], [0, 0, 0],
  [108, 108, 108], [20, 20, 20], [48, 48, 48], [104, 104, 104], [64, 32, 32], [16, 112, 112],
  [16, 8, 8], [12, 16, 16], [16, 116, 116], [112, 16, 112], [8, 68, 8], [64, 64, 32],
  [16, 16, 28], [16, 16, 72], [16, 16, 80], [76, 76, 36], [15, 15, 44], [68, 68, 8],
  [16, 16, 8], [16, 16, 12], [112, 112, 0], [12, 12, 0], [0, 0, 4], [72, 88, 72],
  [80, 88, 80], [96, 88, 96], [64, 88, 32], [68, 16, 52], [111, 0, 56], [111, 16, 60],
  [76, 91, 36], [64, 112, 40], [16, 92, 112], [68, 88, 8], [16, 0, 8], [16, 112, 12],
  [112, 12, 0], [12, 112, 16], [84, 112, 16], [12, 112, 0], [100, 12, 112], [0, 112, 32],
  [16, 12, 112], [112, 12, 24], [16, 112, 116],
];

/** Fifteen bits each: blue, green, red, from high to low.
 *  1 色 15 ビット。上位から順に青、緑、赤。 */
const COLORS: readonly number[] = [
  0x7fff, 0x32bf, 0x00d0, 0x0000,
  0x639f, 0x4279, 0x15b0, 0x04cb,
  0x7fff, 0x6e31, 0x454a, 0x0000,
  0x7fff, 0x1bef, 0x0200, 0x0000,
  0x7fff, 0x421f, 0x1cf2, 0x0000,
  0x7fff, 0x5294, 0x294a, 0x0000,
  0x7fff, 0x03ff, 0x012f, 0x0000,
  0x7fff, 0x03ef, 0x01d6, 0x0000,
  0x7fff, 0x42b5, 0x3dc8, 0x0000,
  0x7e74, 0x03ff, 0x0180, 0x0000,
  0x67ff, 0x77ac, 0x1a13, 0x2d6b,
  0x7ed6, 0x4bff, 0x2175, 0x0000,
  0x53ff, 0x4a5f, 0x7e52, 0x0000,
  0x4fff, 0x7ed2, 0x3a4c, 0x1ce0,
  0x03ed, 0x7fff, 0x255f, 0x0000,
  0x036a, 0x021f, 0x03ff, 0x7fff,
  0x7fff, 0x01df, 0x0112, 0x0000,
  0x231f, 0x035f, 0x00f2, 0x0009,
  0x7fff, 0x03ea, 0x011f, 0x0000,
  0x299f, 0x001a, 0x000c, 0x0000,
  0x7fff, 0x027f, 0x001f, 0x0000,
  0x7fff, 0x03e0, 0x0206, 0x0120,
  0x7fff, 0x7eeb, 0x001f, 0x7c00,
  0x7fff, 0x3fff, 0x7e00, 0x001f,
  0x7fff, 0x03ff, 0x001f, 0x0000,
  0x03ff, 0x001f, 0x000c, 0x0000,
  0x7fff, 0x033f, 0x0193, 0x0000,
  0x0000, 0x4200, 0x037f, 0x7fff,
  0x7fff, 0x7e8c, 0x7c00, 0x0000,
  0x7fff, 0x1bef, 0x6180, 0x0000,
];

/** Two games of unknown name expect the logo still to be in video memory. The
 *  boot ROM otherwise clears it on this console.
 *  名前のわからない 2 つのゲームは、ロゴがまだ VRAM に残っていることを前提にし
 *  ている。カラーのブート ROM は、ほかのゲームではロゴを消す。 */
const NEED_LOGO = [0x58, 0x43];

export interface OldGameColors {
  /** Four colours each. / それぞれ 4 色。 */
  readonly bg: readonly number[];
  readonly obj0: readonly number[];
  readonly obj1: readonly number[];
  /** The sum of the title, or 0. The boot ROM leaves it in register B.
   *  タイトルの合計か 0。ブート ROM はこれをレジスタ B に残す。 */
  readonly titleSum: number;
  readonly needsLogo: boolean;
}

export function colorsForOldGame(rom: Uint8Array): OldGameColors {
  const nintendo = rom[0x14b] === 0x33 ? rom[0x144] === 0x30 && rom[0x145] === 0x31 : rom[0x14b] === 1;
  let sum = 0;
  if (nintendo) for (let i = 0x134; i < 0x144; i++) sum = (sum + rom[i]) & 0xff;
  const letter = String.fromCharCode(rom[0x137]);
  const game = nintendo ? GAMES.find(([s, l]) => s === sum && (l === "" || l === letter)) : undefined;
  const [obj0, obj1, bg] = COMBINATIONS[game ? game[2] : 0].map((at) => COLORS.slice(at, at + 4));
  return { bg, obj0, obj1, titleSum: sum, needsLogo: game !== undefined && NEED_LOGO.includes(sum) };
}
