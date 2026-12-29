/**
 * What is worth keeping on the device from one time a game runs to the next.
 *
 * Two things have to be compiled while a game runs, and make it stutter: the
 * hot places in its code (jit/cpu.ts), and a shader program for each
 * combination of graphics settings (gx/shader.ts). A PC game has a list of its
 * shaders, so they can be compiled when it starts. A GameCube game has none:
 * nobody knows what it will use before it does. But it uses mostly the same
 * each time, so we write the lists ourselves, and compile what is on them
 * before the game starts the next time.
 *
 * Only the lists are kept: addresses and settings. WebGL can't hand out the
 * compiled programs. Browsers keep those by themselves, if they want to, and
 * then "compiling" one again is fast.
 *
 * The lists are in IndexedDB, a database that every site has in the browser,
 * and that workers can use as well. It isn't available everywhere (private
 * windows), and all this is only for speed, so errors don't matter.
 *
 * Names look like "GALE01-2/code" and "GALE01-2/shaders": game, version, and
 * which of the two lists. The game's worker keeps the first (session.ts), the
 * one that draws the second (render-worker.ts).
 *
 * ゲームを次に動かすときのために、端末に保存しておく価値のあるもの。
 *
 * ゲームの実行中にコンパイルが必要で、カクつきの原因になるものが 2 つある。
 * ゲームのコードのうちよく実行される部分（jit/cpu.ts）と、グラフィックスの設定
 * の組み合わせごとに作るシェーダープログラム（gx/shader.ts）である。PC のゲーム
 * には自分が使うシェーダーの一覧があり、起動時にコンパイルできる。
 * ゲームキューブのゲームにはそれがなく、実際に使うまで何が使われるかわから
 * ない。ただし、使うものは毎回ほとんど同じなので、こちらで一覧を作っておき、次
 * のときはゲームが始まる前に、一覧にあるものをコンパイルする。
 *
 * 保存するのは一覧だけで、中身はアドレスと設定。WebGL からは、コンパイル済みの
 * プログラムを取り出せない。ブラウザが自分の判断で保存していることはあり、その
 * 場合は、もう一度「コンパイル」してもすぐに終わる。
 *
 * 一覧は IndexedDB に入れる。どのサイトもブラウザの中に持てるデータベースで、
 * ワーカーからも使える。使えない場合（プライベートウィンドウ）もあるが、速く
 * するためだけのものなので、エラーは無視してよい。
 *
 * 名前は"GALE01-2/code"や"GALE01-2/shaders"のようになる。ゲーム、バージョン、
 * どちらの一覧かを表す。前者はゲームを動かすワーカーが（session.ts）、後者は
 * 描画するワーカーが（render-worker.ts）保存する。
 */

/** Change this when old lists don't fit any more. It's part of the names, so
 *  then nobody finds them.
 *  古い一覧が使えなくなったら、この値を変える。名前の一部なので、古いものは見つ
 *  からなくなる。 */
const VERSION = 1;

/** `use` gets the place with all lists; the result of its request is returned.
 *  IndexedDB answers through events, and this turns them into a promise. The
 *  1 is the database's version: if there is none yet, or an older one, the
 *  browser first calls onupgradeneeded, the only place where a store can be
 *  created. What was written counts when the transaction is complete.
 *  `use` は、すべての一覧が入ったストアを受け取る。返したリクエストの結果が、
 *  この関数の結果になる。IndexedDB はイベントで答えるので、それを Promise に
 *  変換する。1 はデータベースのバージョン。まだ存在しないときや古いときは、
 *  ブラウザが先に onupgradeneeded を呼ぶ。ストアを作れるのはその中だけ。書いた
 *  内容は、トランザクションが完了した時点で確定する。 */
function request<T>(mode: IDBTransactionMode, use: (lists: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("tsnes-gamecube", 1);
    open.onupgradeneeded = () => void open.result.createObjectStore("lists");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const base = open.result;
      const transaction = base.transaction("lists", mode);
      const asked = use(transaction.objectStore("lists"));
      transaction.oncomplete = () => {
        resolve(asked.result);
        base.close();
      };
      transaction.onabort = () => {
        reject(transaction.error);
        base.close();
      };
    };
  });
}

/** `name` is the game's and what the list is for.
 *  `name` は、ゲームの名前と一覧の用途。 */
export async function recall<T>(name: string): Promise<T | null> {
  try {
    return ((await request("readonly", (lists) => lists.get(`${VERSION}/${name}`))) as T | undefined) ?? null;
  } catch {
    return null;
  }
}

/** Keep a list, in place of the one with this name.
 *  一覧を保存する。同じ名前のものは置き換える。 */
export async function remember(name: string, list: unknown): Promise<void> {
  try {
    await request("readwrite", (lists) => lists.put(list, `${VERSION}/${name}`));
  } catch { // then the next time is like the first / 次のときも、初回と同じになるだけ
  }
}
