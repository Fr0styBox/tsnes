/**
 * Writes an MP4 file: puts compressed pictures and sound, as they come out of
 * the browser's encoders, into one file that players understand.
 *
 * == What is in such a file ==
 *
 * Nothing but boxes: a length, a name of four letters, then the content, which
 * is often more boxes. There are three on the outside:
 *
 *   ftyp   which kind of MP4 this is
 *   moov   the table of contents
 *   mdat   the compressed pictures and sound, one after the other
 *
 * The data in mdat has no separators. Only moov says where each picture begins,
 * how long it is shown, and what a decoder has to know to make sense of it. It
 * can only be written at the end, when all of that is known, but we put it in
 * front: a player on the web can then start before it has the whole file.
 *
 * moov has one "trak" for the pictures and one for the sound, with these tables:
 *
 *   stsd   the codec and its settings
 *   stts   how long each sample lasts, as runs of equal lengths
 *   ctts   if samples aren't stored in the order they are shown: how far apart
 *          the two are
 *   stss   the pictures that can be decoded without the ones before them (key
 *          frames), to which a player can jump
 *   stsz   the size of each sample in bytes
 *   co64   where each one is in the file, as 64-bit numbers, so that it can be
 *          bigger than 4 GB
 *   stsc   how many samples each of those places has: always one here
 *
 * A "sample" in this format is one picture, or one packet of sound with about
 * 20 ms. It isn't what a sample is everywhere else in this emulator. The
 * standard is ISO/IEC 14496-12, with 14496-14 for AAC and 14496-15 for H.264.
 *
 * MP4 ファイルを書く。ブラウザのエンコーダーから出てくる圧縮済みの映像と音を、
 * プレーヤーが理解できる 1 つのファイルにまとめる。
 *
 * == ファイルの中身 ==
 *
 * すべてが「ボックス」でできている。長さ、4 文字の名前、中身の順に並び、中身がさ
 * らにボックスになっていることも多い。いちばん外側には次の 3 つがある。
 *
 *   ftyp   MP4 の種類
 *   moov   目次
 *   mdat   圧縮された映像と音を、順に並べたもの
 *
 * mdat の中のデータに区切りはない。それぞれの画像がどこから始まり、どれだけの
 * 時間表示され、デコーダーがそれを読むのに何を知っている必要があるかは、moov に
 * しか書かれていない。moov は、すべてがわかる最後にならないと書けないが、ここでは
 * ファイルの先頭に置く。こうすると、ウェブ上のプレーヤーは、ファイル全体が届く前に
 * 再生を始められる。
 *
 * moov には、映像用と音用の「trak」が 1 つずつあり、それぞれに次の表が入る。
 *
 *   stsd   コーデックとその設定
 *   stts   各サンプルの長さ。同じ長さが続く部分をまとめて書く
 *   ctts   サンプルの格納順が表示順と違う場合に、両者のずれを表す
 *   stss   前の画像がなくてもデコードできる画像（キーフレーム）。プレーヤーは
 *          ここに飛べる
 *   stsz   各サンプルのバイト数
 *   co64   各サンプルのファイル内での位置。64 ビットなので、ファイルが 4 GB を超え
 *          てもよい
 *   stsc   その位置 1 つにつき、サンプルがいくつあるか。ここでは常に 1 つ
 *
 * この形式でいう「サンプル」は、1 枚の画像、または約 20 ms 分の音のパケット 1 つ
 * のこと。このエミュレーターのほかの場所でいうサンプルとは意味が違う。規格は
 * ISO/IEC 14496-12 で、AAC については 14496-14、H.264 については 14496-15 にある。
 */

/** Ticks per second, for all times in the file. It is also the sample rate of
 *  the sound, so times can be counted in sound samples, without rounding.
 *  ファイル内のすべての時間の単位。1 秒あたりの刻みの数。音のサンプルレートと同じ
 *  なので、時間を音のサンプル数で数えることができ、丸め誤差が出ない。 */
export const TICKS = 48000;

// ---- bytes / バイト列 --------------------------------------------------------------

type Bytes = Uint8Array | readonly number[];

/** Numbers in this format are big-endian: the high byte comes first.
 *  この形式の数値はビッグエンディアンで、上位のバイトが先に来る。 */
const u16 = (value: number): number[] => [(value >> 8) & 0xff, value & 0xff];
const u32 = (value: number): number[] => [...u16(value >>> 16), ...u16(value)];
const zeros = (count: number): number[] => new Array<number>(count).fill(0);
const text = (letters: string): number[] => [...letters].map((c) => c.charCodeAt(0));

function join(parts: readonly Bytes[]): Uint8Array<ArrayBuffer> {
  const all = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    all.set(part, at);
    at += part.length;
  }
  return all;
}

const box = (name: string, ...content: Bytes[]): Uint8Array<ArrayBuffer> => {
  const inside = join(content);
  return join([u32(8 + inside.length), text(name), inside]);
};

/** Many boxes begin with a version and 24 flags.
 *  多くのボックスは、バージョンと 24 個のフラグで始まる。 */
const fullBox = (name: string, version: number, flags: number, ...content: Bytes[]): Uint8Array<ArrayBuffer> =>
  box(name, u32((version << 24) | flags), ...content);

/** A table with a row of 32-bit numbers for each entry. It can have hundreds of
 *  thousands of rows, so it doesn't go through u32().
 *  1 項目につき 32 ビットの数が 1 行並ぶ表。何十万行にもなることがあるので、u32()
 *  は使わない。 */
function table(rows: number, numbers: readonly number[]): Uint8Array {
  const view = new DataView(new ArrayBuffer(4 + 4 * numbers.length));
  view.setUint32(0, rows);
  numbers.forEach((number, i) => view.setUint32(4 + 4 * i, number));
  return new Uint8Array(view.buffer);
}

// ---- tracks / トラック --------------------------------------------------------------

/** The samples of one trak, in the order they are stored.
 *  1 つの trak のサンプル。格納する順に並ぶ。 */
class Track {
  readonly sizes: number[] = [];
  /** From the beginning of mdat's data. / mdat のデータの先頭からの位置。 */
  readonly places: number[] = [];
  /** When each is shown or heard. / それぞれが表示される、または鳴る時刻。 */
  readonly starts: number[] = [];
  readonly keys: number[] = [];
  private lastEnd = 0;

  add(size: number, place: number, key: boolean, start: number, length: number): void {
    this.sizes.push(size);
    this.places.push(place);
    this.starts.push(start);
    if (key) this.keys.push(this.sizes.length); // counted from 1 / 1 から数える
    this.lastEnd = Math.max(this.lastEnd, start + length);
  }

  get length(): number {
    return this.lastEnd;
  }

  /**
   * The tables about time. Each sample lasts until the next one, so there are no
   * gaps that could add up.
   *
   * Encoders may store a picture before one that is shown earlier, if that one
   * is described with the help of both its neighbours (a "B-frame"). The file
   * then has to give two times: when to decode, which only goes up, and by how
   * much that differs from when to show. The encoders of Chrome and Safari don't
   * do that on a Mac, but WebCodecs allows it.
   *
   * 時間についての表。各サンプルは次のサンプルまで続くことにするので、すき間がたま
   * っていくことはない。
   *
   * エンコーダーは、ある画像を、それより先に表示する画像の前に格納することがある。
   * 先に表示する画像が、前後両方の画像を使って表されている場合（B フレーム）。その
   * ときは、2 つの時刻が必要になる。増えていくだけのデコードの時刻と、それが表示の
   * 時刻とどれだけ違うか。Mac 上の Chrome と Safari のエンコーダーはそうしないが、
   * WebCodecs では許されている。
   */
  times(): Uint8Array[] {
    const inOrder = [...this.starts].sort((a, b) => a - b);
    const runs: number[] = [];
    inOrder.forEach((start, i) => {
      const length = (inOrder[i + 1] ?? this.lastEnd) - start;
      if (runs.at(-1) === length) runs[runs.length - 2]++;
      else runs.push(1, length);
    });
    const boxes = [fullBox("stts", 0, 0, table(runs.length / 2, runs))];

    const shifts = this.starts.map((start, i) => start - inOrder[i]);
    if (shifts.some((shift) => shift !== 0)) {
      // Version 1, in which they may be negative.
      // 負の値も使える、バージョン 1 で書く。
      boxes.push(fullBox("ctts", 1, 0, table(shifts.length, shifts.flatMap((shift) => [1, shift]))));
    }
    return boxes;
  }
}

/** For the pictures: H.264, as WebCodecs describes it.
 *  映像について。H.264 で、内容は WebCodecs が示すもの。 */
export interface PictureFormat {
  width: number;
  height: number;
  /** What a decoder needs before the first picture: the content of "avcC".
   *  デコーダーが最初の画像の前に必要とする情報。avcC の中身になる。 */
  description: Uint8Array;
  color?: VideoColorSpaceInit;
}

export interface SoundFormat {
  codec: "aac" | "opus";
  channels: number;
  description: Uint8Array;
  /** So many ticks at the beginning aren't ours: see soundDelay() in
   *  encoders.ts.
   *  先頭のこの長さ（刻み数）は、元の音にはない部分。encoders.ts の soundDelay()
   *  を参照。 */
  delay: number;
}

// Colors are stored as brightness and two differences, and there is more than one
// way to calculate them. A player that isn't told guesses from the size of the
// picture, and shows slightly wrong colors if it guesses wrong. These are the
// numbers that ISO/IEC 23091-2 gives to what WebCodecs has names for.
// 色は、明るさと 2 つの色差で記録される。その計算方法は 1 つではない。方法が書かれ
// ていないと、プレーヤーは画像の大きさから推測し、外れると色が少しずれる。WebCodecs
// が名前で表すものに、ISO/IEC 23091-2 が割り当てている番号は、次のとおり。
const PRIMARIES: Record<string, number> = { bt709: 1, bt470bg: 5, smpte170m: 6 };
const TRANSFER: Record<string, number> = { bt709: 1, smpte170m: 6, linear: 8, "iec61966-2-1": 13 };
const MATRIX: Record<string, number> = { rgb: 0, bt709: 1, bt470bg: 5, smpte170m: 6 };

function colorBox(color: VideoColorSpaceInit | undefined): Uint8Array {
  const primaries = PRIMARIES[color?.primaries ?? ""];
  const transfer = TRANSFER[color?.transfer ?? ""];
  const matrix = MATRIX[color?.matrix ?? ""];
  if (primaries === undefined || transfer === undefined || matrix === undefined) return new Uint8Array(0);
  return box("colr", text("nclx"), u16(primaries), u16(transfer), u16(matrix), [color?.fullRange ? 0x80 : 0]);
}

const pictureEntry = ({ width, height, description, color }: PictureFormat): Uint8Array =>
  box(
    "avc1",
    zeros(6), u16(1), // which entry of dref the data is in: this file / データの場所を示す dref の項目。このファイル自身
    zeros(16), u16(width), u16(height),
    u32(0x0048_0000), u32(0x0048_0000), // 72 dpi, by convention / 慣例で 72 dpi
    zeros(4), u16(1), zeros(32), u16(24), u16(0xffff),
    box("avcC", description),
    colorBox(color),
  );

/** AAC settings are wrapped in descriptors from an older standard (14496-1):
 *  each is a number for its kind, a length, and the content.
 *  AAC の設定は、より古い規格（14496-1）の記述子に包まれている。それぞれ、種類を
 *  表す番号、長さ、中身の順に並ぶ。 */
const descriptor = (kind: number, ...content: Bytes[]): Uint8Array => {
  const inside = join(content);
  return join([[kind, inside.length], inside]);
};

const aacBox = (settings: Uint8Array): Uint8Array =>
  fullBox(
    "esds", 0, 0,
    descriptor(
      3, u16(0), [0],
      // 0x40: AAC. 0x15: a stream of sound. Then buffer size and bit rates, which
      // may stay unknown.
      // 0x40 は AAC、0x15 は音のストリーム。続くバッファの大きさとビットレートは、
      // 不明のままでよい。
      descriptor(4, [0x40, 0x15], zeros(3), zeros(4), zeros(4), descriptor(5, settings)),
      descriptor(6, [2]),
    ),
  );

/** Encoders describe Opus with the header of an .ogg file. It has the same
 *  fields, but little-endian, and begins with "OpusHead".
 *  エンコーダーは、Opus の設定を.ogg ファイルのヘッダの形で渡してくる。項目は同じ
 *  だが、リトルエンディアンで、先頭に"OpusHead"が付いている。 */
function opusBox(head: Uint8Array, channels: number): Uint8Array {
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  return box("dOps", [0, channels], u16(view.getUint16(10, true)), u32(view.getUint32(12, true)), u16(view.getInt16(16, true)), [0]);
}

const soundEntry = ({ codec, channels, description }: SoundFormat): Uint8Array =>
  box(
    codec === "aac" ? "mp4a" : "Opus",
    zeros(6), u16(1), zeros(8), u16(channels), u16(16), zeros(4), u16(TICKS), u16(0),
    codec === "aac" ? aacBox(description) : opusBox(description, channels),
  );

// ---- the file / ファイル ----------------------------------------------------------------

/** No rotation, no scaling. / 回転も拡大縮小もしない。 */
const UPRIGHT = [0x1_0000, 0, 0, 0, 0x1_0000, 0, 0, 0, 0x4000_0000].flatMap(u32);

/** When this many bytes have come together, they go to the browser.
 *  これだけのバイト数がたまったら、ブラウザに預ける。 */
const ENOUGH = 8 << 20;

export class Mp4Writer {
  readonly pictures = new Track();
  readonly sound = new Track();
  private size = 0;
  private waiting: Uint8Array<ArrayBuffer>[] = [];
  private waitingBytes = 0;
  private readonly stored: Blob[] = [];

  /**
   * Append a sample to one of the two. Times are in ticks.
   *
   * An hour of video is more than should be in this program's memory. A Blob is
   * data that the browser looks after, and it moves big ones to the disk.
   *
   * 2 つのトラックのどちらかにサンプルを追加する。時間の単位は刻み。
   *
   * 1 時間の動画は、このプログラムのメモリに置いておくには大きすぎる。Blob はブラウ
   * ザが管理するデータで、大きいものはディスクに移される。
   */
  add(track: Track, data: Uint8Array<ArrayBuffer>, key: boolean, start: number, length: number): void {
    track.add(data.length, this.size, key, start, length);
    this.size += data.length;
    this.waiting.push(data);
    this.waitingBytes += data.length;
    if (this.waitingBytes >= ENOUGH) this.store();
  }

  private store(): void {
    this.stored.push(new Blob(this.waiting));
    this.waiting = [];
    this.waitingBytes = 0;
  }

  finish(pictures: PictureFormat, sound: SoundFormat): Blob {
    this.store();
    const ftyp = box("ftyp", text("isom"), u32(0x200), text("isomiso6avc1mp41"));
    // The table of contents has the places of all samples, which depend on how
    // long it is itself. Its length doesn't depend on them, though. So write it
    // once to know that, and then again with the right numbers.
    // 目次にはすべてのサンプルの位置が入るが、その位置は目次自身の長さで決まる。一方、
    // 目次の長さは、位置の値には左右されない。そこで、まず長さを知るために 1 回書き、
    // それから正しい値で書き直す。
    const length = this.contents(pictures, sound, 0).length;
    const moov = this.contents(pictures, sound, ftyp.length + length + 16);
    // A length of 1 means that the real one follows, with 64 bits.
    // 長さが 1 なら、本当の長さが 64 ビットで後に続く。
    const whole = 16 + this.size;
    const mdat = join([u32(1), text("mdat"), u32(Math.floor(whole / 2 ** 32)), u32(whole)]);
    return new Blob([ftyp, moov, mdat, ...this.stored], { type: "video/mp4" });
  }

  private contents(pictures: PictureFormat, sound: SoundFormat, dataAt: number): Uint8Array<ArrayBuffer> {
    const length = this.pictures.length;
    return box(
      "moov",
      fullBox(
        "mvhd", 0, 0,
        zeros(8), u32(TICKS), u32(length), u32(0x1_0000), u16(0x100), zeros(10), UPRIGHT, zeros(24), u32(3),
      ),
      this.trak(1, this.pictures, dataAt, {
        kind: "vide",
        header: fullBox("vmhd", 0, 1, zeros(8)),
        entry: pictureEntry(pictures),
        size: [u16(pictures.width), u16(0), u16(pictures.height), u16(0)],
      }),
      this.trak(2, this.sound, dataAt, {
        kind: "soun",
        header: fullBox("smhd", 0, 0, zeros(4)),
        entry: soundEntry(sound),
        size: [zeros(8)],
        // An "edit list" says which part of a track to play. This one leaves out
        // the beginning that isn't ours, and what sticks out at the end.
        // 「エディットリスト」は、トラックのどの部分を再生するかを示す。ここでは、
        // 元の音にはない先頭部分と、末尾のはみ出した部分を省く。
        edit: box("edts", fullBox("elst", 0, 0, table(1, [length, sound.delay, 0x1_0000]))),
      }),
    );
  }

  private trak(
    id: number, track: Track, dataAt: number,
    { kind, header, entry, size, edit = new Uint8Array(0) }: {
      kind: string; header: Uint8Array; entry: Uint8Array; size: Bytes[]; edit?: Uint8Array;
    },
  ): Uint8Array {
    const count = track.sizes.length;
    const isSound = kind === "soun";
    const places = track.places.flatMap((place) => [Math.floor((dataAt + place) / 2 ** 32), (dataAt + place) >>> 0]);
    return box(
      "trak",
      // Flags 3: switched on, and part of the film.
      // フラグ 3: 有効で、動画の一部であることを示す。
      fullBox(
        "tkhd", 0, 3,
        zeros(8), u32(id), zeros(4), u32(this.pictures.length), zeros(12), u16(isSound ? 0x100 : 0), zeros(2), UPRIGHT, ...size,
      ),
      edit,
      box(
        "mdia",
        fullBox("mdhd", 0, 0, zeros(8), u32(TICKS), u32(track.length), u16(0x55c4), zeros(2)), // 0x55c4: no language / 言語の指定なし
        fullBox("hdlr", 0, 0, zeros(4), text(kind), zeros(12), text("tsnes"), [0]),
        box(
          "minf",
          header,
          box("dinf", fullBox("dref", 0, 0, u32(1), fullBox("url ", 0, 1))), // 1: in this file / 1: このファイルの中
          box(
            "stbl",
            fullBox("stsd", 0, 0, u32(1), entry),
            ...track.times(),
            // Without this table every sample is a key frame, as it is with sound.
            // この表がなければ、すべてのサンプルがキーフレームになる。音はそれでよい。
            isSound ? [] : fullBox("stss", 0, 0, table(track.keys.length, track.keys)),
            fullBox("stsc", 0, 0, table(1, [1, 1, 1])),
            fullBox("stsz", 0, 0, u32(0), table(count, track.sizes)),
            fullBox("co64", 0, 0, table(count, places)),
          ),
        ),
      ),
    );
  }
}
