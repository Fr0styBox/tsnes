/**
 * Savestate serialization primitives.
 *
 * A savestate is a binary snapshot of *every* piece of mutable machine
 * state — CPU registers, RAM, PPU/APU internals, mapper banking, even
 * in-flight DMA. Each component implements `saveState(w)`/`loadState(r)`
 * and writes its fields in a fixed order; the format is therefore defined
 * by code order, which keeps the hot path trivial (no field names, no
 * schema) at the cost of needing a version bump whenever any component's
 * layout changes.
 *
 * Determinism note: loading a state must reproduce the machine *bit
 * exactly* — TAS replay and the determinism test suite depend on it. If
 * you add a mutable field to any core component, serialize it here-style
 * and bump STATE_VERSION, or the determinism tests will catch you.
 */

/** Bump on ANY change to any component's serialized layout. */
export const STATE_VERSION = 3; // 3: S-PPU m7bLatest (2: S-DSP FIR history)

const MAGIC = 0x54534e53; // "TSNS"

/** Appends numbers to a growing buffer, little-endian. */
export class StateWriter {
  private buf = new Uint8Array(64 * 1024);
  private view = new DataView(this.buf.buffer);
  private pos = 0;

  // Make room for n more bytes. Doubling keeps the number of copies small
  // however long the state gets.
  private ensure(n: number): void {
    if (this.pos + n <= this.buf.length) return;
    let cap = this.buf.length * 2;
    while (cap < this.pos + n) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(this.buf.subarray(0, this.pos));
    this.buf = next;
    this.view = new DataView(next.buffer);
  }

  u8(v: number): void {
    this.ensure(1);
    this.view.setUint8(this.pos, v);
    this.pos += 1;
  }

  u16(v: number): void {
    this.ensure(2);
    this.view.setUint16(this.pos, v, true);
    this.pos += 2;
  }

  u32(v: number): void {
    this.ensure(4);
    this.view.setUint32(this.pos, v >>> 0, true);
    this.pos += 4;
  }

  i32(v: number): void {
    this.ensure(4);
    this.view.setInt32(this.pos, v | 0, true);
    this.pos += 4;
  }

  /** For cycle counters etc. that exceed 32 bits over long sessions. */
  f64(v: number): void {
    this.ensure(8);
    this.view.setFloat64(this.pos, v, true);
    this.pos += 8;
  }

  bool(v: boolean): void {
    this.u8(v ? 1 : 0);
  }

  bytes(arr: Uint8Array): void {
    this.ensure(arr.length);
    this.buf.set(arr, this.pos);
    this.pos += arr.length;
  }

  i32s(arr: Int32Array): void {
    for (let i = 0; i < arr.length; i++) this.i32(arr[i]);
  }

  finish(): Uint8Array {
    return this.buf.slice(0, this.pos);
  }
}

/** The mirror image of StateWriter. The two must be called in the same order. */
export class StateReader {
  private view: DataView;
  private pos = 0;

  constructor(private data: Uint8Array) {
    // A Uint8Array may start in the middle of its buffer, hence the offset.
    this.view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  }

  u8(): number {
    const v = this.view.getUint8(this.pos);
    this.pos += 1;
    return v;
  }

  u16(): number {
    const v = this.view.getUint16(this.pos, true);
    this.pos += 2;
    return v;
  }

  u32(): number {
    const v = this.view.getUint32(this.pos, true);
    this.pos += 4;
    return v;
  }

  i32(): number {
    const v = this.view.getInt32(this.pos, true);
    this.pos += 4;
    return v;
  }

  f64(): number {
    const v = this.view.getFloat64(this.pos, true);
    this.pos += 8;
    return v;
  }

  bool(): boolean {
    return this.u8() !== 0;
  }

  /** Reads into an existing buffer so component arrays keep their identity. */
  bytes(out: Uint8Array): void {
    out.set(this.data.subarray(this.pos, this.pos + out.length));
    this.pos += out.length;
  }

  i32s(out: Int32Array): void {
    for (let i = 0; i < out.length; i++) out[i] = this.i32();
  }

  /** Sanity check: a correct load consumes the entire snapshot. */
  expectEnd(): void {
    if (this.pos !== this.data.length) {
      throw new Error(
        `savestate not fully consumed: ${this.pos}/${this.data.length} bytes`,
      );
    }
  }
}

/** What a chip implements to take part in savestates. */
export interface Serializable {
  saveState(w: StateWriter): void;
  loadState(r: StateReader): void;
}

/** Writes the savestate envelope (magic + version) around a body. */
export function writeEnvelope(w: StateWriter): void {
  w.u32(MAGIC);
  w.u16(STATE_VERSION);
}

/** Validates the envelope; throws on foreign or stale snapshots. */
export function readEnvelope(r: StateReader): void {
  if (r.u32() !== MAGIC) throw new Error("not a tsnes savestate");
  const version = r.u16();
  if (version !== STATE_VERSION) {
    throw new Error(
      `savestate version ${version} unsupported (current ${STATE_VERSION})`,
    );
  }
}
