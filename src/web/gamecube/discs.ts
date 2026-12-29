/**
 * Discs on this device: recognizing a file as one, and keeping a copy in the
 * browser.
 *
 * All other games are small enough to be loaded as a whole and put into the
 * browser's database. A disc has up to 1.4 GB. So a game normally runs from
 * the file that the player picked, but a page loses that when it's closed, and
 * the file has to be picked again the next time. Whoever has the space can
 * keep a copy here instead.
 *
 * It goes to the "origin private file system" (OPFS): folders and files that
 * belong to one site, which nobody else sees. Browsers may throw such things
 * away when the device runs out of space, unless the site has asked for
 * "persistent" storage and got it.
 *
 * Who does what: the page calls recognize() and keepDisc(), and shows the
 * progress (../discs.tsx). keep-worker.ts makes the copy. The game's worker
 * reads it (disc-file.ts).
 */

import { Disc, HEAD_BYTES, looksLikeDisc } from "../../cores/gamecube/disc";
import { Storage } from "../storage";

export interface DiscInfo {
  /** Game and version, "GALE01-2". What belongs to a game is stored by this. */
  key: string;
  title: string;
  bytes: number;
}

/** Read and write a file in OPFS at once, without promises. Only workers can,
 *  so it's missing in TypeScript's description of pages. */
export interface AccessHandle {
  read(into: Uint8Array, options: { at: number }): number;
  write(from: Uint8Array, options: { at: number }): number;
  flush(): void;
  close(): void;
}
/** `mode`: normally, nobody else can open the file meanwhile. Reading in two
 *  tabs is fine, though; browsers that don't know this option ignore it. */
interface Accessible {
  createSyncAccessHandle(options?: { mode: "read-only" }): Promise<AccessHandle>;
}

/** What disc is it? Null if it isn't one; throws if we can't play it. A File
 *  only stands for what is on the disk, and slice() reads nothing yet, so this
 *  looks at 33 KB of the 1.4 GB. */
export async function recognize(file: File): Promise<DiscInfo | null> {
  if (/\.(rvz|wia|gcz|wbfs|nkit\.iso)$/i.test(file.name)) {
    throw new Error("this disc image is compressed: Dolphin can convert it to .iso (right-click the game, Convert File)");
  }
  const head = new Uint8Array(await file.slice(0, HEAD_BYTES).arrayBuffer());
  if (!looksLikeDisc(head)) return null;
  const disc = new Disc((offset, length) => head.subarray(offset, offset + length));
  const { id, version, number, title } = disc;
  return { key: `${id}-${version}${number ? `-disc${number + 1}` : ""}`, title, bytes: file.size };
}

// ---- copies ----------------------------------------------------------------------------

/** The list of complete copies is a setting. A file that isn't on it is what
 *  remained of a copy that was interrupted. */
const LIST = "discs";
/** The files are in a folder of that name, and each has its key as its name. */
const folder = async (): Promise<FileSystemDirectoryHandle> =>
  (await navigator.storage.getDirectory()).getDirectoryHandle("discs", { create: true });

/** The copies there are. */
export async function keptDiscs(): Promise<DiscInfo[]> {
  return (await Storage.loadSetting<DiscInfo[]>(LIST)) ?? [];
}

/** Remove what remained of interrupted copies. (One that another tab is making
 *  right now can't be removed: its file is in use.) */
async function tidy(): Promise<void> {
  const place = await folder();
  const complete = new Set((await keptDiscs()).map((d) => d.key));
  const names: string[] = [];
  // Browsers have this, but TypeScript's description doesn't.
  for await (const name of (place as unknown as { keys(): AsyncIterable<string> }).keys()) names.push(name);
  for (const name of names) if (!complete.has(name)) await place.removeEntry(name).catch(() => {});
}

/** Bytes that this site may still store. */
export async function freeSpace(): Promise<number> {
  const { quota = 0, usage = 0 } = await navigator.storage.estimate();
  return quota - usage;
}

/** Copy a disc. `progress` gets values from 0 to 1. To stop it, terminate the
 *  worker, which `started` gets. The copy is put on the list at the very end,
 *  so whatever goes wrong before, there is never half a disc on it. */
export async function keepDisc(
  file: File, info: DiscInfo, progress: (part: number) => void, started: (worker: Worker) => void = () => {},
): Promise<void> {
  // Browsers decide by themselves or ask the player. Without it, the copy is
  // still worth having.
  await navigator.storage.persist?.().catch(() => false);
  await forgetDisc(info.key);
  await tidy();
  if ((await freeSpace()) < file.size) throw new Error("there isn't enough space for a copy");
  const worker = new Worker(new URL("./keep-worker.ts", import.meta.url), { type: "module" });
  started(worker);
  try {
    await new Promise<void>((resolve, reject) => {
      worker.onmessage = (e: MessageEvent<number | string>) => {
        if (typeof e.data === "string") reject(new Error(e.data));
        else if (e.data < 1) progress(e.data);
        else resolve();
      };
      worker.onerror = (e) => reject(new Error(e.message || "copying failed"));
      const message: Keep = { file, key: info.key };
      worker.postMessage(message);
    });
  } catch (e) {
    await forgetDisc(info.key);
    throw e;
  } finally {
    worker.terminate();
  }
  await Storage.saveSetting(LIST, [...(await keptDiscs()).filter((d) => d.key !== info.key), info]);
}

/** Remove a copy, first from the list. */
export async function forgetDisc(key: string): Promise<void> {
  await Storage.saveSetting(LIST, (await keptDiscs()).filter((d) => d.key !== key));
  await (await folder()).removeEntry(key).catch(() => {}); // or it wasn't there
}

// ---- in workers ------------------------------------------------------------------------

/** What keep-worker.ts gets. */
export interface Keep {
  file: File;
  key: string;
}

/** Open a copy. `direct` is the fast way; null if the browser doesn't let us.
 *  Then it can still be read like a file that was picked. */
export async function openKept(key: string): Promise<{ file: File; direct: AccessHandle | null }> {
  const handle = await (await folder()).getFileHandle(key);
  const file = await handle.getFile();
  const access = handle as unknown as Accessible;
  const direct = await access.createSyncAccessHandle({ mode: "read-only" }).catch(() => null);
  return { file, direct };
}

/** Make a copy, piece by piece, so that it's never in memory as a whole. */
export async function copy({ file, key }: Keep, progress: (part: number) => void): Promise<void> {
  const handle = await (await folder()).getFileHandle(key, { create: true });
  const access = await (handle as unknown as Accessible).createSyncAccessHandle();
  try {
    const PART = 0x400000; // 4 MB
    for (let at = 0; at < file.size; at += PART) {
      const part = new Uint8Array(await file.slice(at, at + PART).arrayBuffer());
      if (access.write(part, { at }) !== part.length) throw new Error("there isn't enough space for the copy");
      progress(Math.min((at + PART) / file.size, 0.999)); // 1 means that it's really done
    }
    access.flush(); // from the system's memory to the disk
  } finally {
    access.close();
  }
}
