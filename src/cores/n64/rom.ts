/**
 * N64 cartridge image parsing.
 *
 * There is one cartridge format, but ROM files come in three byte orders, left
 * over from the dumping hardware of the 90s:
 *
 * - .z64: big-endian, the cartridge's native order (the VR4300 boots
 *   big-endian; this is what the PI actually reads).
 * - .v64: 16-bit byteswapped (Doctor V64 backup unit).
 * - .n64: 32-bit little-endian (early PC dumpers).
 *
 * We detect the order from the first word and normalize to big-endian once at
 * load, so the rest of the core only ever sees the .z64 layout. That word, at
 * offset 0, is the PI BSD DOM1 configuration: 0x80371240 on every licensed
 * cart. (It programs the PI's bus timing, and all carts use ROM chips with the
 * same timing.)
 *
 * N64 のカートリッジの ROM イメージを読み取る。
 *
 * カートリッジの形式は 1 つだが、ROM ファイルのバイト順は 3 種類ある。90 年代の
 * 吸い出し機器の名残だ。
 *
 * - .z64: ビッグエンディアン。カートリッジ本来の順序（VR4300 は
 *   ビッグエンディアンで起動し、PI が実際に読むのもこの順序）。
 * - .v64: 16 ビット単位でバイトを入れ替えたもの（バックアップ装置 Doctor
 *   V64）。
 * - .n64: 32 ビットのリトルエンディアン（初期の PC 用の吸い出し機器）。
 *
 * 最初のワードから順序を判定し、読み込むときに一度だけビッグエンディアンに
 * 揃える。そのため、コアのほかの部分が扱うのは.z64 の並びだけになる。オフセット
 * 0 にあるこのワードは、PI の BSD DOM1 の設定値で、ライセンスを受けた
 * カートリッジではどれも 0x80371240。（PI のバスのタイミングを設定する値で、
 * どのカートリッジも ROM チップのタイミングは同じ。）
 */

export type N64ByteOrder = "z64" | "v64" | "n64";

export interface N64Rom {
  /** Big-endian (normalized) image. / ビッグエンディアンに揃えたイメージ。 */
  readonly data: Uint8Array;
  readonly byteOrder: N64ByteOrder;
  /** Internal name (header 0x20-0x33, ASCII, space-padded).
   *  内部の名前（ヘッダの 0x20〜0x33、ASCII、余りは空白）。 */
  readonly name: string;
  /** Game code (header 0x3B-0x3E, e.g. "NSME" = Super Mario 64 NTSC).
   *  ゲームコード（ヘッダの 0x3B〜0x3E。例: "NSME"はスーパーマリオ 64 の NTSC
   *  版）。 */
  readonly gameCode: string;
  /** ROM version (header 0x3F). / ROM のバージョン（ヘッダの 0x3F）。 */
  readonly version: number;
  /** Boot address from header 0x08. IPL3 jumps there after loading the first
   *  megabyte, less the CIC's displacement.
   *  ヘッダの 0x08 にある起動アドレス。IPL3 は最初の 1MB を読み込んだ後、ここ
   *  から CIC の displacement を引いたアドレスにジャンプする。 */
  readonly entryPC: number;
  /** Header CRCs (0x10/0x14): the checksum that IPL3 expects for the start of
   *  the ROM. Also useful to tell ROMs apart in saves and movies.
   *  ヘッダの CRC（0x10/0x14）。ROM の先頭部分のチェックサムとして、IPL3 が期待
   *  する値。セーブやムービーの情報の中で ROM を見分けるのにも使える。 */
  readonly crc1: number;
  readonly crc2: number;
  readonly cic: Cic;
  readonly tv: TvStandard;
}

/**
 * The CIC is a small chip on the cartridge that talks to its twin in the
 * console all the time; without the right answers the console locks up. That
 * was to keep others from making cartridges. Five kinds were made (each with
 * a different number for PAL), and each comes with its own boot code, IPL3,
 * at the start of the ROM. What a game can notice is this:
 *
 * CIC はカートリッジにある小さなチップで、本体にある対のチップと常に通信して
 * いる。正しい応答がなければ、本体は止まってしまう。他社にカートリッジを作らせ
 * ないための仕組みだった。5 種類あり（PAL 用にはそれぞれ別の番号がついて
 * いる）、種類ごとに専用のブートコード IPL3 が ROM の先頭に入っている。ゲーム
 * から分かる違いは次のもの。
 */
export interface Cic {
  readonly name: string;
  /** The number that unlocks the boot code. It ends up in a register and in
   *  low memory, where some games check it.
   *  ブートコードを解除する数。レジスタとメモリの先頭近くに残り、それを確認する
   *  ゲームもある。 */
  readonly seed: number;
  /** This boot code loads the game this much lower than the header says. An
   *  obstacle for people reading the ROM, presumably.
   *  このブートコードは、ヘッダに書かれたアドレスより、これだけ低い位置にゲーム
   *  を読み込む。おそらく、ROM を解析する人への妨害。 */
  readonly displacement: number;
}

const CIC_6101: Cic = { name: "6101", seed: 0x3f, displacement: 0 };
const CIC_6102: Cic = { name: "6102", seed: 0x3f, displacement: 0 };
/** Each boot code by the sum of its 1008 words.
 *  ブートコードを、その 1008 ワードの合計で見分ける。 */
const CICS = new Map<number, Cic>([
  [0xd0027fdf31, CIC_6101], // Star Fox 64 / スターフォックス 64
  [0xcffb631223, CIC_6101], // its PAL version, the only game with a 7102
                            // その PAL 版。7102 を使う唯一のゲーム
  [0xd057c85244, CIC_6102], // nine out of ten games / 10 本中 9 本のゲーム
  [0xd6497e414b, { name: "6103", seed: 0x78, displacement: 0x100000 }],
  [0x11a49f60e96, { name: "6105", seed: 0x91, displacement: 0 }], // has two more tricks: Pif.challenge(), N64.leftovers6105()
                                                                  // ほかに 2 つの仕掛けがある: Pif.challenge()、
                                                                  // N64.leftovers6105()
  [0xd6d5be5580, { name: "6106", seed: 0x85, displacement: 0x200000 }],
]);

/**
 * Televisions differed by region, and the console with them. Everything about
 * the picture's timing and the sample rate of sound derives from one clock,
 * chosen to suit the color signal.
 *
 * テレビの方式は地域ごとに違い、本体もそれに合わせてある。映像のタイミングも、
 * 音のサンプリング周波数も、すべて 1 つのクロックから作られる。そのクロックは、
 * カラー信号に合わせて選ばれている。
 */
export interface TvStandard {
  readonly name: "NTSC" | "PAL" | "MPAL";
  /** As the boot code tells the game (osTvType).
   *  ブートコードがゲームに伝える値（osTvType）。 */
  readonly type: number;
  /** The VI's clock in Hz. / VI のクロック（Hz）。 */
  readonly clock: number;
  /** What libultra puts into VI_V_SYNC and VI_H_SYNC: half lines per field
   *  and clocks per line, both less one.
   *  libultra が VI_V_SYNC と VI_H_SYNC に入れる値。1 フィールドの半走査線の数
   *  と、1 走査線のクロック数で、どちらも 1 を引いてある。 */
  readonly vSync: number;
  readonly hSync: number;
}

const PAL: TvStandard = { name: "PAL", type: 0, clock: 49656530, vSync: 625, hSync: 3177 };
const NTSC: TvStandard = { name: "NTSC", type: 1, clock: 48681812, vSync: 525, hSync: 3093 };
/** Brazil: PAL's colors at NTSC's speed.
 *  ブラジル: 色は PAL 方式、速度は NTSC と同じ。 */
const MPAL: TvStandard = { name: "MPAL", type: 2, clock: 48628316, vSync: 525, hSync: 3089 };

/** By the last letter of the game code: Germany, France, the Netherlands,
 *  Italy, Europe, Spain, Australia, Scandinavia, and more of Europe.
 *  ゲームコードの最後の文字で決める。ドイツ、フランス、オランダ、イタリア、
 *  ヨーロッパ、スペイン、オーストラリア、北欧、その他のヨーロッパ。 */
function tvStandard(region: string): TvStandard {
  if (region === "B") return MPAL;
  return "DFHILPSUWXYZ".includes(region) ? PAL : NTSC;
}

/** Identify the dump's byte order from the PI config word, or null if
 *  this isn't an N64 image.
 *  PI の設定ワードから、ROM ファイルのバイト順を判定する。N64 のイメージ
 *  でなければ null。 */
export function sniffN64(bytes: Uint8Array): N64ByteOrder | null {
  if (bytes.length < 0x1000) return null;
  const [a, b, c, d] = [bytes[0], bytes[1], bytes[2], bytes[3]];
  if (a === 0x80 && b === 0x37 && c === 0x12 && d === 0x40) return "z64";
  if (a === 0x37 && b === 0x80 && c === 0x40 && d === 0x12) return "v64";
  if (a === 0x40 && b === 0x12 && c === 0x37 && d === 0x80) return "n64";
  return null;
}

export function parseN64Rom(bytes: Uint8Array): N64Rom {
  const byteOrder = sniffN64(bytes);
  if (!byteOrder) throw new Error("not an N64 ROM (bad PI config word)");

  // Normalize to big-endian. Copy even for .z64 so the core never
  // aliases the caller's buffer.
  // ビッグエンディアンに揃える。.z64 でもコピーを作り、呼び出し側のバッファを
  // コアが共有しないようにする。
  const data = new Uint8Array(bytes.length);
  if (byteOrder === "z64") {
    data.set(bytes);
  } else if (byteOrder === "v64") {
    for (let i = 0; i + 1 < bytes.length; i += 2) {
      data[i] = bytes[i + 1];
      data[i + 1] = bytes[i];
    }
  } else {
    for (let i = 0; i + 3 < bytes.length; i += 4) {
      data[i] = bytes[i + 3];
      data[i + 1] = bytes[i + 2];
      data[i + 2] = bytes[i + 1];
      data[i + 3] = bytes[i];
    }
  }

  const be32 = (off: number) =>
    ((data[off] << 24) | (data[off + 1] << 16) | (data[off + 2] << 8) | data[off + 3]) >>> 0;

  let name = "";
  for (let i = 0x20; i < 0x34; i++) {
    const ch = data[i];
    name += ch >= 0x20 && ch < 0x7f ? String.fromCharCode(ch) : " ";
  }
  name = name.trim();

  let gameCode = "";
  for (let i = 0x3b; i < 0x3f; i++) {
    const ch = data[i];
    gameCode += ch >= 0x20 && ch < 0x7f ? String.fromCharCode(ch) : "?";
  }

  let ipl3 = 0;
  for (let i = 0x40; i < 0x1000; i += 4) ipl3 += be32(i);

  return {
    data,
    byteOrder,
    name,
    gameCode,
    version: data[0x3f],
    entryPC: be32(0x08),
    crc1: be32(0x10),
    crc2: be32(0x14),
    cic: CICS.get(ipl3) ?? CIC_6102,
    tv: tvStandard(gameCode[3]),
  };
}
