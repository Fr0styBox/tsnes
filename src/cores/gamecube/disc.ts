/**
 * A GameCube disc: 1.4 GB, of which a game reads small parts at a time. So
 * this never loads an image; it asks for pieces of it.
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
 */

/** Get `length` bytes at `offset` of a file. At once: the emulated machine
 *  has to do the same thing each time, however long the real disk takes. */
export type ReadFile = (offset: number, length: number) => Uint8Array;

const CISO_HEADER = 0x8000;

export class Disc {
  private readonly blockSize: number = 0;
  /** For each block, which one of the file it is; -1 if it's left out. */
  private readonly blocks: Int32Array = new Int32Array(0);

  constructor(private readonly file: ReadFile) {
    const head = file(0, CISO_HEADER);
    if (String.fromCharCode(...head.subarray(0, 4)) === "CISO") {
      this.blockSize = new DataView(head.buffer, head.byteOffset).getUint32(4, true);
      this.blocks = new Int32Array(CISO_HEADER - 8);
      let n = 0;
      for (let i = 0; i < this.blocks.length; i++) this.blocks[i] = head[8 + i] ? n++ : -1;
    }
    const magic = this.read(0x1c, 4);
    if (new DataView(magic.buffer, magic.byteOffset).getUint32(0) !== 0xc2339f3d) throw new Error("not a GameCube disc");
  }

  /** "GALE01": the game, who made it, and where it's sold. */
  get id(): string {
    return String.fromCharCode(...this.read(0, 6));
  }

  read(offset: number, length: number): Uint8Array {
    if (!this.blockSize) return this.file(offset, length);
    const out = new Uint8Array(length);
    for (let done = 0; done < length;) {
      const block = Math.floor((offset + done) / this.blockSize);
      const inside = (offset + done) % this.blockSize;
      const n = Math.min(length - done, this.blockSize - inside);
      const at = this.blocks[block] ?? -1;
      if (at >= 0) out.set(this.file(CISO_HEADER + at * this.blockSize + inside, n), done);
      done += n;
    }
    return out;
  }
}
