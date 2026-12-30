/**
 * The cartridge header: what a Game Boy game says about itself.
 *
 * NES ROM files need a header that somebody added later (iNES), because the
 * cartridge says nothing about its own chips. Game Boy cartridges do. Every one
 * has these fields in its ROM:
 *
 *   $0100-$0103  the first instructions, usually "NOP, JP $0150"
 *   $0104-$0133  the Nintendo logo, as a picture of 48 x 8 dots
 *   $0134-$0143  the title, in capital letters
 *   $0143        $80: also has colours; $C0: only for the Game Boy Color
 *                (the last letter of the title in older games)
 *   $0144-$0145  who published it, as two letters...
 *   $0147        which chips are on the board (see factory.ts)
 *   $0148        size of the ROM: 32 KB, doubled this many times
 *   $0149        size of the RAM
 *   $014B        ...or as one number, in older games
 *   $014D        checksum of $0134-$014C
 *
 * The logo is there for lawyers. The boot ROM inside the console scrolls it
 * down the screen, compares it with its own copy, and refuses to start the
 * game if they differ. So everybody who wanted to sell a game without a
 * licence had to print Nintendo's trademark. (A court later decided, in a case
 * about Sega's version of this trick, that such a use is fair.)
 *
 * カートリッジのヘッダ。ゲームボーイのゲームが、自分自身について書いている
 * 情報。
 *
 * NES の ROM ファイルには、後から誰かが付けたヘッダ（iNES）が必要になる。
 * カートリッジには、自分のチップについて何も書かれていないからだ。ゲームボーイ
 * のカートリッジには書いてある。どのカートリッジも、ROM の中に次の項目を持って
 * いる。
 *
 *   $0100〜$0103  最初の命令。たいてい"NOP, JP $0150"
 *   $0104〜$0133  任天堂のロゴ。48 x 8 ドットの画像
 *   $0134〜$0143  タイトル。大文字
 *   $0143         $80: カラーにも対応、$C0: ゲームボーイカラー専用
 *                 （古いゲームでは、タイトルの最後の文字）
 *   $0144〜$0145  発売元。2 文字で表す
 *   $0147         基板に載っているチップ（factory.ts を参照）
 *   $0148         ROM の大きさ。32 KB を、この回数だけ 2 倍にする
 *   $0149         RAM の大きさ
 *   $014B         発売元。古いゲームでは、ここに 1 つの数で入っている
 *   $014D         $0134〜$014C のチェックサム
 *
 * ロゴは法律上の理由で入っている。本体のブート ROM は、このロゴを画面の上から下
 * ろしながら、自分が持っているものと比べ、違っていればゲームを始めない。
 * つまり、ライセンスなしでゲームを売るには、任天堂の商標を入れるしかなかった。
 * （後に、セガの同じような仕組みをめぐる裁判で、このような使い方はフェアユース
 * だと判断された。）
 */

export interface GameBoyRom {
  readonly bytes: Uint8Array;
  readonly title: string;
  /** What the game knows about the Game Boy Color.
   *  ゲームボーイカラーに対応しているか。 */
  readonly color: "none" | "supported" | "only";
  /** The byte at $0147. / $0147 のバイト。 */
  readonly type: number;
  readonly ramSize: number;
}

const LOGO = 0x104;
const LOGO_SIZE = 48;

/** Sizes of RAM that $0149 stands for. (1 was never used by a real game, but
 *  some home-made ones mean 2 KB by it.)
 *  $0149 の値が表す RAM の大きさ。（1 は市販のゲームでは使われていないが、自作
 *  のゲームには 2 KB の意味で使うものがある。） */
const RAM_SIZES = [0, 0x800, 0x2000, 0x8000, 0x20000, 0x10000];

/** The boot ROM checks this sum, too, and hangs if it is wrong.
 *  ブート ROM はこの値も調べ、違っていれば止まる。 */
export function headerChecksum(bytes: Uint8Array): number {
  let sum = 0;
  for (let i = 0x134; i < 0x14d; i++) sum = (sum - bytes[i] - 1) & 0xff;
  return sum;
}

/** Could these bytes be a Game Boy game? One file in 256 passes by chance.
 *  このデータはゲームボーイのゲームかもしれないか。無関係なファイルでも、256 個
 *  に 1 個は偶然一致する。 */
export function looksLikeGameBoy(bytes: Uint8Array): boolean {
  return bytes.length >= 0x8000 && bytes[0x14d] === headerChecksum(bytes);
}

export function parseGameBoyRom(bytes: Uint8Array): GameBoyRom {
  if (bytes.length < 0x150) throw new Error("too short for a Game Boy ROM");
  const flag = bytes[0x143];
  let title = "";
  for (let i = 0x134; i < 0x144; i++) {
    if (bytes[i] < 0x20 || bytes[i] > 0x7e) break;
    title += String.fromCharCode(bytes[i]);
  }
  return {
    bytes,
    title: title.trim(),
    color: !(flag & 0x80) ? "none" : flag & 0x40 ? "only" : "supported",
    type: bytes[0x147],
    ramSize: RAM_SIZES[bytes[0x149]] ?? 0,
  };
}

/** The logo in the header, which is where the boot ROM takes it from, too.
 *  ヘッダのロゴ。ブート ROM も、ここから読んで表示する。 */
export function logoOf(bytes: Uint8Array): Uint8Array {
  return bytes.subarray(LOGO, LOGO + LOGO_SIZE);
}

/**
 * Cartridges with several games on them have a complete header, logo included,
 * at the start of each game. That is how a MBC1 board with its unusual wiring
 * (mbc1.ts) can be recognized; the main header doesn't tell.
 *
 * 複数のゲームが入ったカートリッジでは、それぞれのゲームの先頭に、ロゴも含めた
 * 完全なヘッダがある。配線の違う MBC1 の基板（mbc1.ts）は、これで見分けられる。
 * 先頭のヘッダを見てもわからない。
 */
export function hasLogoAt(bytes: Uint8Array, gameStart: number): boolean {
  const start = gameStart + LOGO;
  if (start + LOGO_SIZE > bytes.length) return false;
  return logoOf(bytes).every((b, i) => b === bytes[start + i]);
}
