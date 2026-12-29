/**
 * Save states of the GameCube as a file: compressed, as they are 42 MB and more. Most of
 * that is memory, and a third to a half of it repeats itself or is empty.
 *
 * Browsers have a compressor built in (CompressionStream), the same as in .zip files. It
 * needs a second or more for a state on a phone. The game must not stand still for that,
 * and neither may the page, so this happens in a worker of its own (pack-worker.ts), which
 * starts when it's first needed.
 *
 * The file: 12 bytes with "TSGC" and the two lengths, then both parts, compressed as one.
 *
 * ゲームキューブのステートセーブを 1 つのファイルにする。42 MB 以上あるので圧縮する。
 * ほとんどはメモリの内容で、その 3 分の 1 から半分は、くり返しか空の部分。
 *
 * ブラウザには圧縮の機能（CompressionStream）があり、方式は .zip ファイルと同じ。
 * スマートフォンでは、1 つのステートに 1 秒以上かかる。その間にゲームが止まってはならず、
 * ページも同じなので、専用のワーカー（pack-worker.ts）で行う。ワーカーは、最初に必要に
 * なったときに起動する。
 *
 * ファイルの構成: 先頭の 12 バイトに"TSGC"と 2 つの長さ。その後に両方の部分が、1 つに
 * まとめて圧縮されている。
 */

import type { SavedState } from "./session";

const MAGIC = 0x54534743; // "TSGC"
const HEAD = 12;

/** What goes into a stream comes out changed at the other end, piece by piece. A Response is
 *  the short way to collect the pieces.
 *  ストリームに入れたものは、変換されて、反対側から少しずつ出てくる。Response を使うと、
 *  それを簡単に 1 つにまとめられる。 */
const through = (parts: Uint8Array[], change: CompressionStream | DecompressionStream): ReadableStream<Uint8Array> =>
  new Blob(parts as BlobPart[]).stream().pipeThrough(change as unknown as ReadableWritablePair<Uint8Array, Uint8Array>);

export async function pack({ core, images }: SavedState): Promise<Uint8Array<ArrayBuffer>> {
  const head = new DataView(new ArrayBuffer(HEAD));
  [MAGIC, core.length, images.length].forEach((v, i) => head.setUint32(4 * i, v));
  const packed = await new Response(through([core, images], new CompressionStream("deflate"))).blob();
  return new Uint8Array(await new Blob([head, packed]).arrayBuffer());
}

/** Both parts are in the same buffer. / 2 つの部分は、同じバッファの中にある。 */
export async function unpack(file: Uint8Array): Promise<SavedState> {
  const head = new DataView(file.buffer, file.byteOffset, file.length);
  if (file.length < HEAD || head.getUint32(0) !== MAGIC) throw new Error("this is no savestate of a GameCube game");
  const [core, images] = [head.getUint32(4), head.getUint32(8)];
  const all = new Uint8Array(core + images);
  const reader = through([file.subarray(HEAD)], new DecompressionStream("deflate")).getReader();
  let at = 0;
  for (let part = await reader.read(); !part.done; part = await reader.read()) {
    if (at + part.value.length > all.length) throw new Error("this savestate is damaged");
    all.set(part.value, at);
    at += part.value.length;
  }
  if (at !== all.length) throw new Error("this savestate is incomplete");
  return { core: all.subarray(0, core), images: all.subarray(core) };
}

// ---- the worker / ワーカー ----------------------------------------------------------------

/** To the worker: a file to unpack or a state to pack. The answers have the same `id`.
 *  ワーカーに渡すもの。展開するファイルか、圧縮するステート。返事には同じ `id` が付く。 */
export type PackRequest = { id: number } & ({ pack: SavedState } | { unpack: Uint8Array });
export type PackReply = { id: number } & ({ value: Uint8Array | SavedState } | { error: string });

/** The page's end. / ページ側の端。 */
export class Packer {
  private worker: Worker | null = null;
  private nextId = 1;
  private readonly waiting = new Map<number, { resolve: (v: never) => void; reject: (e: Error) => void }>();

  /** `state` is handed over: it's gone here afterwards. / `state` は所有権ごと渡すので、後で使うことはできない。 */
  pack(state: SavedState): Promise<Uint8Array> {
    return this.ask({ id: 0, pack: state }, [state.core.buffer, state.images.buffer]);
  }
  /** `file` is copied: whoever saved it may load it again. / `file` はコピーする。同じものを、また読み込むかもしれないため。 */
  unpack(file: Uint8Array): Promise<SavedState> {
    return this.ask({ id: 0, unpack: file }, []);
  }

  private ask<T>(request: PackRequest, transfer: ArrayBufferLike[]): Promise<T> {
    this.worker ??= this.start();
    const id = this.nextId++;
    this.worker.postMessage({ ...request, id }, transfer as ArrayBuffer[]);
    return new Promise<T>((resolve, reject) => this.waiting.set(id, { resolve, reject }));
  }

  private start(): Worker {
    const worker = new Worker(new URL("./pack-worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = ({ data }: MessageEvent<PackReply>) => {
      const waiting = this.waiting.get(data.id);
      this.waiting.delete(data.id);
      if ("error" in data) waiting?.reject(new Error(data.error));
      else waiting?.resolve(data.value as never);
    };
    worker.onerror = (e) => this.stop(e.message || "the worker for savestates failed");
    return worker;
  }

  stop(why = "stopped"): void {
    this.worker?.terminate();
    this.worker = null;
    for (const { reject } of this.waiting.values()) reject(new Error(why));
    this.waiting.clear();
  }
}
