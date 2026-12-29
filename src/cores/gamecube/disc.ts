/**
 * A GameCube disc: 1.4 GB, of which a game reads small parts at a time. So
 * this never loads an image; it asks for pieces of it.
 *
 * This is only about what is on the disc. The drive, and how long it takes to
 * read, is in hw/di.ts.
 *
 * == What's on a disc ==
 *
 *   0x000  header: game ID ("GALE01": Melee, USA, by Nintendo), a magic
 *          number, the name, and where to find the program and file table
 *   0x440  "BI2": debugging options, region
 *   0x2440 the apploader: a small program that loads the game (boot.ts)
 *   ...    the program itself (a DOL), the file table (FST), files
 *
 * == CISO ==
 *
 * Discs are padded with garbage to their full size. A .ciso leaves that out:
 * a header of 32 KB, "CISO", the block size, and one byte per block that
 * says if the file has it; then those blocks, one after the other.
 *
 * Numbers on the disc are big-endian, as the console's processor is. Those in
 * the header of a CISO are little-endian: it was made on a PC.
 */

/** Get `length` bytes at `offset` of a file. At once: the emulated machine
 *  has to do the same thing each time, however long the real disk takes. */
export type ReadFile = (offset: number, length: number) => Uint8Array;

const CISO_HEADER = 0x8000;
/** At 0x1c on every GameCube disc. */
const MAGIC = 0xc2339f3d;

const text = (bytes: Uint8Array): string => String.fromCharCode(...bytes);

/** Is this the beginning of a disc image? 32 bytes are enough. (Of a CISO, it
 *  may still be one for another console: the header doesn't say.) */
export function looksLikeDisc(head: Uint8Array): boolean {
  if (head.length < 32) return false;
  return text(head.subarray(0, 4)) === "CISO" || new DataView(head.buffer, head.byteOffset).getUint32(0x1c) === MAGIC;
}

/** So much from the beginning of a file is enough to create a Disc and ask
 *  for its id, version and title. */
export const HEAD_BYTES = CISO_HEADER + 0x440;

export class Disc {
  /** Of a CISO, in bytes. 0: it's a plain image. */
  private readonly blockSize: number = 0;
  /** For each block, which one of the file it is; -1 if it's left out. */
  private readonly blocks: Int32Array = new Int32Array(0);

  /** `ahead`: these bytes will be needed soon. Whoever reads a slow file can
   *  begin to fetch them. */
  constructor(private readonly file: ReadFile, private readonly ahead: (offset: number, length: number) => void = () => {}) {
    const head = file(0, CISO_HEADER);
    if (text(head.subarray(0, 4)) === "CISO") {
      this.blockSize = new DataView(head.buffer, head.byteOffset).getUint32(4, true);
      this.blocks = new Int32Array(CISO_HEADER - 8);
      let n = 0;
      for (let i = 0; i < this.blocks.length; i++) this.blocks[i] = head[8 + i] ? n++ : -1;
    }
    const magic = this.read(0x1c, 4);
    if (new DataView(magic.buffer, magic.byteOffset).getUint32(0) !== MAGIC) throw new Error("not a GameCube disc");
  }

  /** "GALE01": the game, who made it, and where it's sold. */
  get id(): string {
    return text(this.read(0, 6));
  }
  /** Which edition: 0 for the first. A new one has fixes, so its program is
   *  different, and what's known about addresses in one isn't true for the
   *  other. */
  get version(): number {
    return this.read(7, 1)[0];
  }
  /** Of games with two discs, which one this is: 0 or 1. */
  get number(): number {
    return this.read(6, 1)[0];
  }
  /** Its name in plain letters. It ends with a 0, like all texts in C. */
  get title(): string {
    return text(this.read(0x20, 0x60)).replace(/\0.*$/s, "").trim();
  }

  /** What is on the disc from `offset` on. Zeros where a CISO left it out. */
  read(offset: number, length: number): Uint8Array {
    if (!this.blockSize) return this.file(offset, length);
    const out = new Uint8Array(length);
    this.pieces(offset, length, (at, n, done) => {
      if (at >= 0) out.set(this.file(at, n), done);
    });
    return out;
  }

  /** read() will be called with the same numbers later: tell whoever reads
   *  the file. */
  prepare(offset: number, length: number): void {
    this.pieces(offset, length, (at, n) => {
      if (at >= 0) this.ahead(at, n);
    });
  }

  /** Where a part of the disc is in the file, piece by piece: -1 if it's left
   *  out. `done`: bytes before this piece. */
  private pieces(offset: number, length: number, each: (at: number, n: number, done: number) => void): void {
    if (!this.blockSize) {
      each(offset, length, 0);
      return;
    }
    for (let done = 0; done < length;) {
      const block = Math.floor((offset + done) / this.blockSize);
      const inside = (offset + done) % this.blockSize;
      const n = Math.min(length - done, this.blockSize - inside);
      const at = this.blocks[block] ?? -1;
      each(at < 0 ? -1 : CISO_HEADER + at * this.blockSize + inside, n, done);
      done += n;
    }
  }
}
