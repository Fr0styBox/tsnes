/**
 * The building blocks of savestates.
 *
 * A savestate is a binary snapshot of everything in the machine that can
 * change: CPU registers, RAM, the insides of the PPU and APU, the mapper's
 * banks, even a DMA in progress. Each component implements
 * `saveState(w)`/`loadState(r)` and writes its fields in a fixed order, so the
 * order of the code defines the format. That keeps saving and loading simple
 * and fast (no field names, no schema), but whenever the layout of a component
 * changes, the version has to be raised.
 *
 * Loading a state must reproduce the machine bit for bit, because TAS replay
 * and the determinism tests depend on it. If you add a field that can change to
 * a component of a core, serialize it in the same way and raise STATE_VERSION.
 * Otherwise the determinism tests will fail.
 *
 * ステートセーブの土台になる部分。
 *
 * ステートセーブは、本体の中の変化するものすべてを、バイナリで写し取ったもの。
 * CPU のレジスタ、RAM、PPU と APU の内部、マッパーのバンク、さらには実行途中の
 * DMA まで含む。各部品は `saveState(w)`/`loadState(r)` を実装し、フィールドを決
 * まった順序で書く。つまり、コードの順序がそのまま形式になる。フィールド名も
 * スキーマもないので、処理は単純で速い。その代わり、部品の保存内容が変
 * わったら、必ずバージョンを上げなければならない。
 *
 * ステートを読み込んだら、1 ビットも違わず同じ状態に戻らなければならない。TAS
 * の再生と決定性のテストが、これを前提にしている。コアの部品に、変化する
 * フィールドを追加したら、同じように保存し、STATE_VERSION を上げること。忘れる
 * と、決定性のテストが失敗する。
 */

/** Raise this on any change to the serialized layout of a component.
 *  どの部品でも、保存する内容の並びを変えたら、必ず上げること。 */
export const STATE_VERSION = 3; // 3: S-PPU m7bLatest (2: S-DSP FIR history)
                                // 3: S-PPU の m7bLatest を追加（2: S-DSP の FIR の履歴）

const MAGIC = 0x54534e53; // "TSNS"

/** Appends numbers to a growing buffer, little-endian.
 *  数値をリトルエンディアンで、伸びていくバッファの末尾に追加する。 */
export class StateWriter {
  private buf: Uint8Array<ArrayBuffer>;
  private view: DataView;
  private pos = 0;

  /** `size`: room for so many bytes from the start. It grows if that isn't enough,
   *  but for a big state, knowing it saves copying.
   *  `size`: 最初から確保しておくバイト数。足りなければ伸びるが、大きなステートで
   *  は、先に分かっていればコピーを減らせる。 */
  constructor(size = 64 * 1024) {
    this.buf = new Uint8Array(size);
    this.view = new DataView(this.buf.buffer);
  }

  // Make room for n more bytes. Doubling keeps the number of copies small
  // however long the state gets.
  // あと n バイト入る場所を確保する。大きさを 2 倍にしていくので、ステートが
  // どれだけ長くなっても、コピーの回数は少なくて済む。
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

  /** For cycle counters etc. that exceed 32 bits over long sessions.
   *  サイクルカウンタなど、長く動かすと 32 ビットを超える値のため。 */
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

  /** An array of any type of number, as the bytes it has in memory. (All computers that
   *  this runs on are little-endian.)
   *  どの型の数の配列でも、メモリにあるバイト列のまま書く。（これが動くコンピュータ
   *  は、すべてリトルエンディアン。） */
  array(arr: ArrayBufferView): void {
    this.bytes(new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength));
  }

  /** Its length, and the text in UTF-8. / 長さと、UTF-8 の文字列。 */
  text(s: string): void {
    const bytes = new TextEncoder().encode(s);
    this.u32(bytes.length);
    this.bytes(bytes);
  }

  finish(): Uint8Array<ArrayBuffer> {
    return this.buf.slice(0, this.pos);
  }
}

/** The mirror image of StateWriter. The two must be called in the same order.
 *  StateWriter の逆。両方を同じ順序で呼ばなければならない。 */
export class StateReader {
  private view: DataView;
  private pos = 0;

  constructor(private data: Uint8Array) {
    // A Uint8Array may start in the middle of its buffer, hence the offset.
    // Uint8Array はバッファの途中から始まることもあるので、オフセットを渡す。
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

  /** Reads into an existing buffer so component arrays keep their identity.
   *  既存のバッファに読み込むので、部品の配列は同じオブジェクトのまま変わら
   *  ない。 */
  bytes(out: Uint8Array): void {
    out.set(this.data.subarray(this.pos, this.pos + out.length));
    this.pos += out.length;
  }

  i32s(out: Int32Array): void {
    for (let i = 0; i < out.length; i++) out[i] = this.i32();
  }

  array(out: ArrayBufferView): void {
    this.bytes(new Uint8Array(out.buffer, out.byteOffset, out.byteLength));
  }

  text(): string {
    const bytes = new Uint8Array(this.u32());
    this.bytes(bytes);
    return new TextDecoder().decode(bytes);
  }

  /** Sanity check: a correct load consumes the entire snapshot.
   *  確認: 正しく読み込めば、データをちょうど最後まで使い切る。 */
  expectEnd(): void {
    if (this.pos !== this.data.length) {
      throw new Error(
        `savestate not fully consumed: ${this.pos}/${this.data.length} bytes`,
      );
    }
  }
}

/** What a chip implements to take part in savestates.
 *  チップがステートセーブに対応するために実装するもの。 */
export interface Serializable {
  saveState(w: StateWriter): void;
  loadState(r: StateReader): void;
}

/** Writes the savestate envelope (magic + version) around a body.
 *  ステートの先頭に付ける目印とバージョン（マジックナンバー + バージョン）を
 *  書く。 */
export function writeEnvelope(w: StateWriter): void {
  w.u32(MAGIC);
  w.u16(STATE_VERSION);
}

/** Validates the envelope; throws on foreign or stale snapshots.
 *  先頭の目印とバージョンを確かめる。別の種類のデータや、古いステートなら例外を
 *  投げる。 */
export function readEnvelope(r: StateReader): void {
  if (r.u32() !== MAGIC) throw new Error("not a tsnes savestate");
  const version = r.u16();
  if (version !== STATE_VERSION) {
    throw new Error(
      `savestate version ${version} unsupported (current ${STATE_VERSION})`,
    );
  }
}
