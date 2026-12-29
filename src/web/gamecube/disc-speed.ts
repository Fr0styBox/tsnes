/**
 * How fast can a disc be read, from the file the player picked and from a copy
 * in the browser's own storage? The app offers to make such a copy ("keep on
 * this device"), and this says if that is only for convenience, or also makes
 * games load faster.
 *
 * A page never gets a file's path, only an object that stands for it. On
 * Android, each read through it goes to another process and from there to
 * whichever app has the file, which takes much longer than the reading itself.
 *
 * The browser's own storage for files is the "origin private file system",
 * OPFS: folders and files that only this site can see. Workers can read those
 * in two ways: as a File, like one that was picked, or through an "access
 * handle", which works like files in other programs, without any waiting for
 * promises.
 *
 * What was just written or read is still in memory, and reading it again says
 * nothing about the disk. So the picked file is read twice as well: its second
 * time compares with the copy's.
 *
 * game-worker.ts runs this at the end of a test. For how the app uses both
 * ways, see disc-file.ts and discs.ts.
 *
 * ディスクはどれくらいの速さで読めるのか。プレイヤーが選んだファイルから読む
 * 場合と、ブラウザのストレージに作ったコピーから読む場合を比べる。アプリには
 * コピーを作る機能がある（"keep on this device"）。それが便利なだけなのか、
 * ゲームの読み込みも速くするのかがこれでわかる。
 *
 * ページが受け取るのはファイルのパスではなく、ファイルを表すオブジェクトだけ。
 * Android では、それを通した読み込みのたびに別のプロセスへ、さらにそのファイル
 * を持つアプリへと要求が渡るので、読み込みそのものよりずっと時間がかかる。
 *
 * ブラウザが持つファイル用のストレージは「オリジンプライベート
 * ファイルシステム」（origin private file system、OPFS）という。このサイトから
 * しか見えないフォルダとファイルである。ワーカーからの読み方は 2 つある。選ばれ
 * たファイルと同じように File として読む方法と、「アクセスハンドル」（access
 * handle）を使う方法で、後者は普通のプログラムのファイル操作と同じように動き、
 * Promise を待つ必要がない。
 *
 * 書いた直後や読んだ直後のデータはまだメモリに残っているので、もう一度読んでも
 * ディスクの速さはわからない。そこで、選ばれたファイルのほうも 2 回読む。コピー
 * の結果と比べるのは、その 2 回目。
 *
 * game-worker.ts がテストの最後にこれを実行する。アプリが 2 つの方法をどう
 * 使っているかは、disc-file.ts と discs.ts を参照。
 */

const PIECE = 0x40000; // 256 KB, as in disc-file.ts / 256 KB。disc-file.ts と同じ
const PIECES = 200; // 50 MB
const NAME = "speed-test";

/** Not in TypeScript's description of pages, as only workers have it.
 *  ワーカーにしかないので、TypeScript のページ用の型定義には含まれていない。 */
interface AccessHandle {
  read(into: Uint8Array, options: { at: number }): number;
  write(from: Uint8Array, options: { at: number }): number;
  flush(): void;
  close(): void;
}

/** The middle one and the slow ones, as text: a few very slow ones would
 *  spoil an average.
 *  中央の値と、遅いほうの値を文字列にする。平均では、非常に遅いものが少しある
 *  だけで結果がゆがむ。 */
const median = (times: number[]): string => {
  times.sort((a, b) => a - b);
  return `${times[times.length >> 1].toFixed(1)} ms (slowest 5% from ${times[Math.floor(times.length * 0.95)].toFixed(1)})`;
};

/** Read all pieces, one after the other, and say how long one takes.
 *  すべての部分を 1 つずつ順に読み、1 つにかかる時間を返す。 */
async function timed(read: (piece: number) => unknown): Promise<string> {
  const times: number[] = [];
  // Not in order, or the system would guess what comes next. 77 has no
  // divisor in common with 200, so this gets to each piece once.
  // 順番どおりには読まない。次に何が来るかを、システムが予測してしまうため。77
  // と 200 には共通の約数がないので、どの部分もちょうど 1 回ずつ読むことに
  // なる。
  for (let i = 0; i < PIECES; i++) {
    const start = performance.now();
    await read((i * 77) % PIECES);
    times.push(performance.now() - start);
  }
  return median(times);
}

/** Try everything, on 50 MB from this file. Takes a few seconds, and leaves
 *  nothing behind. The result is one line for the report.
 *  このファイルの 50 MB で、すべての方法を試す。数秒かかり、あとには何も残さ
 *  ない。結果はレポートの 1 行になる。 */
export async function discSpeed(file: File): Promise<string> {
  // From the middle, where the game hasn't been.
  // 真ん中あたりから。ゲームがまだ読んでいない場所を使う。
  const start = Math.floor(file.size / PIECE / 2) * PIECE;
  const part = (of: File, first: number) => (piece: number) =>
    of.slice(first + piece * PIECE, first + (piece + 1) * PIECE).arrayBuffer();
  const lines = [
    `reading 256 KB of the disc's file: ${await timed(part(file, start))}`,
    `the same again: ${await timed(part(file, start))}`,
  ];
  try {
    const folder = await navigator.storage.getDirectory();
    const handle = await folder.getFileHandle(NAME, { create: true });
    try {
      const open = async (): Promise<AccessHandle> =>
        (handle as unknown as { createSyncAccessHandle(): Promise<AccessHandle> }).createSyncAccessHandle();
      let access = await open();
      try {
        const began = performance.now();
        // In larger parts, as a real copy would be made.
        // 実際にコピーを作るときと同じように、大きめの単位で書く。
        const PART = 16 * PIECE;
        for (let at = 0; at < PIECES * PIECE; at += PART) {
          const bytes = await file.slice(start + at, start + Math.min(at + PART, PIECES * PIECE)).arrayBuffer();
          access.write(new Uint8Array(bytes), { at });
        }
        access.flush();
        lines.push(`copying: ${((PIECES * PIECE) / 1e6 / ((performance.now() - began) / 1000)).toFixed(0)} MB/s`);
      } finally {
        access.close();
      }
      lines.push(`the copy, as a file: ${await timed(part(await handle.getFile(), 0))}`);
      access = await open();
      try {
        const into = new Uint8Array(PIECE);
        lines.push(`the copy, directly: ${await timed((piece) => access.read(into, { at: piece * PIECE }))}`);
      } finally {
        access.close();
      }
    } finally {
      await folder.removeEntry(NAME);
    }
    const { quota = 0, usage = 0 } = await navigator.storage.estimate();
    lines.push(`this site may store ${((quota - usage) / 1e9).toFixed(0)} GB`);
  } catch (error) {
    lines.push(`no copy: ${error instanceof Error ? error.message : String(error)}`);
  }
  return `Disc: ${lines.join("; ")}`;
}
