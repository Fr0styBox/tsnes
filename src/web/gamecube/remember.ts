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
 */

/** Change this when old lists don't fit any more. It's part of the names, so
 *  then nobody finds them. */
const VERSION = 1;

/** `use` gets the place with all lists; the result of its request is returned.
 *  IndexedDB answers through events, and this turns them into a promise. The
 *  1 is the database's version: if there is none yet, or an older one, the
 *  browser first calls onupgradeneeded, the only place where a store can be
 *  created. What was written counts when the transaction is complete. */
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

/** `name` is the game's and what the list is for. */
export async function recall<T>(name: string): Promise<T | null> {
  try {
    return ((await request("readonly", (lists) => lists.get(`${VERSION}/${name}`))) as T | undefined) ?? null;
  } catch {
    return null;
  }
}

/** Keep a list, in place of the one with this name. */
export async function remember(name: string, list: unknown): Promise<void> {
  try {
    await request("readwrite", (lists) => lists.put(list, `${VERSION}/${name}`));
  } catch { // then the next time is like the first
  }
}
