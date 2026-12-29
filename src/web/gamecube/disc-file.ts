/**
 * The file with a disc's contents, for the game's worker.
 *
 * It's read in pieces of 256 KB, which are kept for a while, as games read
 * neighbouring things.
 *
 * The emulated drive needs its data at a fixed time, or the game would not
 * run the same way each time. So `read` has to have it at once. Workers may
 * read files and URLs synchronously, which pages may not, but then everything
 * stands still, for a tenth of a second on some phones. That is only the last
 * resort: `ahead` is called when the drive gets the command, and fetches the
 * piece, and some after it, in the background. The drive takes its time
 * (hw/di.ts), and usually the piece is there before it's done. If not,
 * `ready` waits for it. Call that before a field in which the drive will be
 * done. (Emulated time doesn't pass then, so the game doesn't notice.)
 *
 * A copy in the browser's own storage (discs.ts) is simpler: workers can read
 * those directly, without any delay worth mentioning.
 *
 * ディスクの内容が入ったファイル。ゲームを動かすワーカーが使う。
 *
 * 256 KB ずつ読み、しばらく保存しておく。ゲームは近くにあるデータを続けて読む
 * ことが多いため。
 *
 * エミュレートしているドライブは、決まった時刻にデータを必要とする。そう
 * でないと、ゲームの動きが毎回同じにならない。そのため `read` は、すぐにデータ
 * を返さなければならない。ページと違い、ワーカーはファイルや URL を同期的に
 * 読めるが、その間はすべてが止まり、スマートフォンによっては 0.1 秒もかかる。
 * これは最後の手段にする。普段は、ドライブがコマンドを受け取った時点で `ahead`
 * が呼ばれ、必要な部分とその少し先までをバックグラウンドで読む。ドライブの動作
 * には時間がかかるので（hw/di.ts）、たいていは終わる前にデータがそろう。間に合
 * わないときは `ready` が待つ。`ready` は、ドライブの読み込みが終わるフィールド
 * の前に呼ぶ。（待っている間、エミュレーション内の時間は進まないので、ゲームは
 * 気づかない。）
 *
 * ブラウザのストレージにコピーがあれば（discs.ts）、もっと簡単になる。ワーカー
 * はそれを直接、ほとんど待たずに読める。
 */

import { type AccessHandle, openKept } from "./discs";

/** A file the player picked; a URL; or the name of a copy in the browser's
 *  storage.
 *  プレイヤーが選んだファイル、URL、またはブラウザのストレージにあるコピーの
 *  名前。 */
export type DiscSource = File | string | { kept: string };

/** Only in workers, so TypeScript's description of pages doesn't have it.
 *  ワーカーにしかないので、TypeScript のページ用の型定義には含まれていない。 */
declare class FileReaderSync {
  readAsArrayBuffer(blob: Blob): ArrayBuffer;
}

const PIECE = 0x40000; // 256 KB
/** Pieces to keep: 64 MB. / 保存しておく数。合計 64 MB。 */
const MOST = 256;
/** Pieces per command to fetch before the game asks for them: 1 MB.
 *  コマンドごとに、ゲームが要求するより先に読んでおく数。合計 1 MB。 */
const MORE = 4;
/** What the emulated drive reads in a field, at most: at 3 MB per second
 *  (hw/di.ts), 50,000 bytes and some reserve.
 *  エミュレートしているドライブが 1 フィールドに読む最大のバイト数。毎秒 3 MB
 *  なので（hw/di.ts）50,000 バイト、それに少し余裕を持たせてある。 */
const PER_FIELD = 60_000;

/** For a URL: ask the server for one piece only. If it can do that, it answers
 *  with status 206, "partial content"; 200 would be the whole disc.
 *  URL から読むとき、1 つ分だけをサーバーに要求する。対応しているサーバーは
 *  ステータス 206（"partial content"、部分的な内容）で答える。200 ならディスク
 *  全体が返ってくることになる。 */
const range = (at: number): string => `bytes=${at * PIECE}-${(at + 1) * PIECE - 1}`;

export class DiscFile {
  /** Milliseconds spent waiting for the file, and how often.
   *  ファイルを待った時間（ミリ秒）と、その回数。 */
  waited = 0;
  waits = 0;
  /** How long each piece took that was read in the background.
   *  バックグラウンドで読んだ各部分にかかった時間。 */
  readonly times: number[] = [];

  /** By number: those that are here, and those that are on their way.
   *  番号で引く。読み込み済みのものと、読み込み中のもの。 */
  private readonly pieces = new Map<number, Uint8Array>();
  private readonly coming = new Map<number, Promise<void>>();
  /** Pieces for commands that aren't done. / まだ終わっていないコマンドに必要な部分。 */
  private readonly wanted = new Set<number>();

  private constructor(
    private readonly source: File | string, private readonly direct: AccessHandle | null, private readonly slow: number,
  ) {}

  /** A copy in the browser's storage is read `direct`ly, if the browser lets us.
   *  Then there are no pieces, and nothing is fetched ahead.
   *
   *  `slow`: milliseconds to add to everything that is read in the
   *  background, to see on a fast computer what a phone does.
   *
   *  ブラウザのストレージにあるコピーは、ブラウザが許せば直接（`direct`）読む。
   *  その場合は、分けて保存することも先読みすることもない。
   *
   *  `slow` は、バックグラウンドでの読み込みのたびに加える時間（ミリ秒）。
   *  スマートフォンで起きることを、速いコンピューターで確かめるためのもの。 */
  static async open(source: DiscSource, slow = 0): Promise<DiscFile> {
    if (typeof source === "string" || source instanceof File) return new DiscFile(source, null, slow);
    const { file, direct } = await openKept(source.kept);
    return new DiscFile(file, direct, slow);
  }

  // Disc (cores/gamecube/disc.ts) takes these two as functions.
  // 次の 2 つは、Disc（cores/gamecube/disc.ts）に関数として渡す。

  /** The drive is done, and needs its data now.
   *  ドライブの読み込みが終わり、すぐにデータが必要。 */
  readonly read = (offset: number, length: number): Uint8Array => {
    const out = new Uint8Array(length);
    if (this.direct) {
      this.direct.read(out, { at: offset });
      return out;
    }
    for (let done = 0; done < length;) {
      const at = Math.floor((offset + done) / PIECE);
      const piece = this.pieces.get(at) ?? this.keep(at, this.now(at));
      const inside = (offset + done) % PIECE;
      const part = piece.subarray(inside, inside + length - done);
      if (!part.length) break; // past the end / ディスクの終わりを越えた
      out.set(part, done);
      done += part.length;
    }
    return out;
  };

  /** The drive has begun to read this. / ドライブがこの範囲を読み始めた。 */
  readonly ahead = (offset: number, length: number): void => {
    if (this.direct) return;
    const first = Math.floor(offset / PIECE);
    const last = Math.floor((offset + length - 1) / PIECE);
    // What comes next on the disc can be read in the same field.
    // ディスク上でこの次にあるデータも、同じフィールドのうちに読まれるかもしれ
    // ない。
    const next = Math.floor((offset + length + PER_FIELD) / PIECE);
    for (let at = first; at <= next; at++) this.wanted.add(at);
    for (let at = first; at <= last + MORE; at++) {
      if (!this.pieces.has(at) && !this.coming.has(at)) this.coming.set(at, this.later(at));
    }
  };

  /** Wait for what the drive needs now. / ドライブがいま必要としているデータを待つ。 */
  async ready(): Promise<void> {
    const needed = [...this.wanted].flatMap((at) => this.coming.get(at) ?? []);
    this.wanted.clear();
    if (!needed.length) return;
    const start = performance.now();
    await Promise.all(needed);
    this.waited += performance.now() - start;
    this.waits++;
  }

  /** Remember a piece. (A Map lists its keys in the order in which they were
   *  put in, so the first one is the oldest.)
   *  読んだ部分を保存しておく。（Map はキーを入れた順に並べるので、先頭が最も
   *  古い。） */
  private keep(at: number, piece: Uint8Array): Uint8Array {
    const { pieces } = this;
    if (pieces.size >= MOST) pieces.delete(pieces.keys().next().value!); // the oldest one / 最も古いもの
    pieces.set(at, piece);
    return piece;
  }

  /** Read a piece while everything waits. / すべてを待たせて読む。 */
  private now(at: number): Uint8Array {
    const { source } = this;
    const start = performance.now();
    let result: ArrayBuffer;
    if (typeof source !== "string") {
      result = new FileReaderSync().readAsArrayBuffer(source.slice(at * PIECE, (at + 1) * PIECE));
    } else {
      const request = new XMLHttpRequest();
      request.open("GET", source, false);
      request.responseType = "arraybuffer";
      request.setRequestHeader("Range", range(at));
      request.send();
      if (request.status !== 206) throw new Error(`reading the disc: status ${request.status}`);
      result = request.response as ArrayBuffer;
    }
    this.waited += performance.now() - start;
    this.waits++;
    return new Uint8Array(result);
  }

  /** Read a piece in the background. / バックグラウンドで読む。 */
  private async later(at: number): Promise<void> {
    const { source, slow } = this;
    const start = performance.now();
    try {
      if (slow) await new Promise((resolve) => setTimeout(resolve, slow));
      let result: ArrayBuffer;
      if (typeof source !== "string") result = await source.slice(at * PIECE, (at + 1) * PIECE).arrayBuffer();
      else {
        const response = await fetch(source, { headers: { Range: range(at) } });
        if (response.status !== 206) return;
        result = await response.arrayBuffer();
      }
      if (!this.pieces.has(at)) this.keep(at, new Uint8Array(result));
    } catch { // then `read` tries again, and says what is wrong
              // あとで `read` がもう一度読み、何が悪いかを知らせる
    } finally {
      this.coming.delete(at);
      this.times.push(performance.now() - start);
    }
  }
}
