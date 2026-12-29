/**
 * Does our AX (src/cores/gamecube/sound/ax.ts) calculate what the real one
 * does? Here are voices of every kind, made up at random, and lists that
 * play them. scripts/record-ax-golden.ts has them played by the original
 * program, which Dolphin runs on an exact emulation of the DSP, and keeps
 * the results. gamecube-sound.spec.ts plays them on ours and compares.
 *
 * Nintendo's program is not in here. The script takes it from a game's disc.
 *
 * Each case is 64 KB of RAM: its lists, voices, and all that they read and
 * write. Results are simply that memory afterwards. Of most cases, only a
 * checksum is kept, as they have to be the same to the last bit. Voices that
 * go through the filters can't be, because the console's table for those is
 * in a ROM that we don't have (sound/filters.ts). Of these, the sound itself
 * is kept.
 *
 * このエミュレーターの AX（src/cores/gamecube/sound/ax.ts）は、本物と同じ計算を
 * するか。ここでは、あらゆる種類のボイスをランダムに作り、それを鳴らすリストも
 * 用意する。scripts/record-ax-golden.ts は、DSP を正確にエミュレートする
 * Dolphin の上で、本物のプログラムにそれを鳴らさせ、結果を保存する。
 * gamecube-sound.spec.ts は、同じものをこのエミュレーターの AX で鳴らして
 * 比べる。
 *
 * 任天堂のプログラムはここには入っていない。スクリプトがゲームのディスクから
 * 取り出す。
 *
 * 1 つのケースは 64 KB の RAM で、リスト、ボイス、それらが読み書きするものが
 * すべて入る。結果は、実行後のそのメモリそのもの。ほとんどのケースは最後の 1
 * ビットまで一致しなければならないので、チェックサムだけを残す。フィルタを通る
 * ボイスは一致しない。フィルタ用の本体の表が ROM の中にあり、ここにはその ROM
 * がないからだ（sound/filters.ts）。そのケースでは、音そのものを残す。
 */

import { checksum } from "../src/cores/gamecube/hw/dsp";
import { GameCubeMemory } from "../src/cores/gamecube/memory";
import { Ax } from "../src/cores/gamecube/sound/ax";
import { Rng } from "./n64_cpu_gen";

export const CASE = 0x10000;
export const CASES_AT = 0x80400000;
/** Within a case. / ケースの中での位置。 */
const LISTS = 0x0000; //    256 bytes each / 1 つ 256 バイト
const LEVELS = 0x0800; //   what buses begin with, 64 bytes for each list
                       //   バスの最初の値。リストごとに 64 バイト
const VOICES = 0x1000; //   256 bytes each / 1 つ 256 バイト
const CHANGES = 0x2000; //  128 bytes each / 1 つ 128 バイト
const DELAYS = 0x2800; //   64 bytes each / 1 つ 64 バイト
const EFFECTS = 0x3000; //  what "the game's effects" have made / 「ゲームのエフェクト」が作ったもの
/** Results of each list from here on. / ここから先に、リストごとの結果が入る。 */
const RESULTS = 0x5000;
const RESULT = 0x2000;
/** Lists in a case: the same voices go on.
 *  1 ケースの中のリスト数。同じボイスが鳴り続ける。 */
export const LISTS_PER_CASE = 5;
const BUS = 0x280; // 160 samples of 4 bytes / 4 バイトのサンプルが 160 個

export interface AxCase {
  name: string;
  /** Its memory before. / 実行前のメモリ。 */
  ram: Uint8Array;
  /** Has voices that use the filters from the console's ROM.
   *  本体の ROM にあるフィルタを使うボイスを含むか。 */
  filtered: boolean;
  /** Parts of the memory that are left out of the comparison: [from, to].
   *  比較から外すメモリの範囲: [from, to]。 */
  ignore: [number, number][];
}

/** All cases, and the ARAM that they share, with the sounds.
 *  全ケースと、それらが共有する、音の入った ARAM。 */
export interface AxGolden {
  aram: Uint8Array;
  cases: AxCase[];
}
/** The address of a list in the console's memory.
 *  本体のメモリでの、リストのアドレス。 */
export const listAt = (i: number, list: number): number => CASES_AT + CASE * i + LISTS + 256 * list;

const word = (rng: Rng): number => ((rng.next() << 16) ^ rng.next()) >>> 0;

/** ARAM: noise, except that ADPCM frames have headers that make sense.
 *  ARAM の中身。ADPCM フレームのヘッダだけは意味のある値にし、残りはノイズに
 *  する。 */
export const SOUNDS = 0x20000;
const sounds = (rng: Rng): Uint8Array => {
  const out = new Uint8Array(SOUNDS);
  for (let i = 0; i < SOUNDS; i++) out[i] = i % 8 ? word(rng) : ((word(rng) & 7) << 4) | (word(rng) % 12);
  return out;
};

const pick = <T>(rng: Rng, from: readonly T[]): T => rng.pick(from);
const upTo = (rng: Rng, n: number): number => rng.below(n);

/** What a case is to test. The numbers are those that a voice's block has: see
 *  V in sound/ax.ts. The rest of the case is random.
 *  ケースで何を試すか。数は、ボイスのブロックに入る値（sound/ax.ts の V を
 *  参照）。ケースの残りの部分はランダム。 */
export interface Kind {
  name: string;
  converter: number;
  mix: number;
  format: number;
  voices: number;
  /** What a game shouldn't do. / ゲームがしてはいけないこと。 */
  odd?: boolean;
  /** Where the end and the loop's start are within an ADPCM frame.
   *  ADPCM フレームの中での、終わりとループの始まりの位置。 */
  end?: number;
  loop?: number;
}

/** Formats: see sound/samples.ts. / フォーマット。sound/samples.ts を参照。 */
const ADPCM = 0x00;
const WIDE = 0x0a;
const NARROW = 0x19;

/** Fill a case's memory. `put` and `wide` write to a voice's block, by the
 *  numbers of V in sound/ax.ts; commands are those of Do.
 *  ケースのメモリを埋める。`put` と `wide` は、sound/ax.ts の V の番号を使って
 *  ボイスのブロックに書き込む。コマンドの番号は Do のもの。 */
function makeCase(rng: Rng, index: number, kind: Kind): AxCase {
  const ram = new Uint8Array(CASE);
  const view = new DataView(ram.buffer);
  const base = CASES_AT + CASE * index;
  const ignore: [number, number][] = [];

  for (let i = 0; i < kind.voices; i++) {
    const at = VOICES + 256 * i;
    const put = (k: number, v: number): void => view.setUint16(at + 2 * k, v & 0xffff);
    const wide = (k: number, v: number): void => view.setUint32(at + 2 * k, v >>> 0);
    wide(0, i + 1 < kind.voices ? base + VOICES + 256 * (i + 1) : 0);
    wide(2, base + at);
    put(4, kind.converter);
    put(5, upTo(rng, 3));
    put(6, kind.mix);
    put(7, upTo(rng, 8) ? 1 : 0);
    put(8, upTo(rng, 4) ? 0 : 1);
    for (let k = 0; k < 9; k++) {
      put(9 + 2 * k, pick(rng, [0, 0x8000, 0xffff, upTo(rng, 0x8000), upTo(rng, 0x8000), upTo(rng, 0x10000)]));
      put(10 + 2 * k, pick(rng, [0, upTo(rng, 200) - 100, upTo(rng, 0x10000)]));
    }
    // Left and right at different times.
    // 左右の時間差。
    put(27, upTo(rng, 3) ? 0 : 1);
    wide(28, base + DELAYS + 64 * i);
    for (let k = 0; k < 4; k++) put(30 + k, upTo(rng, 33));
    for (let k = 0; k < 32; k++) view.setInt16(DELAYS + 64 * i + 2 * k, word(rng) << 16 >> 16);
    // Changes before some of the steps: volumes, the envelope, and on and off.
    // いくつかのステップの前に入る変更。音量、エンベロープ、オンとオフ。
    let n = 0;
    for (let step = 0; step < 5; step++) {
      const count = upTo(rng, 3) ? 0 : 1 + upTo(rng, 3);
      put(34 + step, count);
      for (let k = 0; k < count; k++, n++) {
        const [place, v] = pick(rng, [[7, 1], [7, 0], [50, upTo(rng, 0x8000)], [9 + 2 * upTo(rng, 9), upTo(rng, 0x10000)], [51, upTo(rng, 200) - 100]] as [number, number][]);
        view.setUint16(CHANGES + 128 * i + 4 * n, place);
        view.setUint16(CHANGES + 128 * i + 4 * n + 2, v & 0xffff);
      }
    }
    wide(39, base + CHANGES + 128 * i);
    for (let k = 41; k < 50; k++) put(k, word(rng));
    put(50, pick(rng, [0x7fff, upTo(rng, 0x8000), word(rng)]));
    put(51, pick(rng, [0, 0, upTo(rng, 200) - 100, word(rng)]));

    // The sound. Addresses count nibbles, bytes, or halfwords.
    // 音。アドレスは、ニブル、バイト、ハーフワードのどれかで数える。
    put(55, upTo(rng, 3) ? 1 : 0);
    put(56, kind.format);
    const units = kind.format === ADPCM ? 2 * SOUNDS : kind.format === WIDE ? SOUNDS / 2 : SOUNDS;
    // ADPCM addresses must not point at a frame's header.
    // ADPCM のアドレスは、フレームのヘッダを指してはいけない。
    const place = (v: number): number => (kind.format === ADPCM && !kind.odd && (v & 15) < 2 ? v + 2 : v);
    const start = 0x100 + upTo(rng, units - 0x2000);
    const inside = (v: number, at?: number): number => (at === undefined ? place(v) : (v & ~15) | at);
    const length = kind.end !== undefined ? 40 + upTo(rng, 60) : pick(rng, [20 + upTo(rng, 60), 200 + upTo(rng, 800), 4000]);
    const end = inside(start + length, kind.end);
    wide(57, inside(start + upTo(rng, length >> 1), kind.loop));
    wide(59, end);
    wide(61, place(start + upTo(rng, length)));
    for (let k = 0; k < 8; k++) {
      put(63 + 2 * k, kind.format === ADPCM || kind.odd ? upTo(rng, 6000) - 2000 : 0);
      put(64 + 2 * k, kind.format === ADPCM || kind.odd ? upTo(rng, 3000) - 2000 : 0);
    }
    put(79, kind.format === ADPCM ? 0 : kind.odd ? word(rng) : kind.format === WIDE ? 0x800 : 0x100);
    put(80, kind.format === ADPCM ? (upTo(rng, 8) << 4) | upTo(rng, 12) : 0);
    put(81, word(rng));
    put(82, word(rng));
    wide(83, pick(rng, [0x10000, 0x8000 + upTo(rng, 0x10000), upTo(rng, 0x40001), 0x40000, upTo(rng, 0x8000)]));
    put(85, word(rng));
    for (let k = 86; k < 90; k++) put(k, word(rng));
    put(90, kind.format === ADPCM ? (upTo(rng, 8) << 4) | upTo(rng, 12) : 0);
    put(91, word(rng));
    put(92, word(rng));
    put(93, upTo(rng, 10));
    // Straight lines only need two old samples, and AX then saves two words
    // that have nothing to do with it as the others.
    // 直線補間に必要なのは、古いサンプル 2 つだけ。それでも AX は、残りの 2 つ
    // の場所に関係のない 2 ワードを保存する。
    if (kind.converter === 1) ignore.push([at + 2 * 86, at + 2 * 88]);
  }

  for (let i = 0; i < 3 * 4 * 160 * 2; i += 4) view.setInt32(EFFECTS + i, (word(rng) | 0) >> 18);
  for (let list = 0; list < LISTS_PER_CASE; list++) {
    const levels = LEVELS + 64 * list;
    for (let k = 0; k < 9; k++) {
      view.setInt32(levels + 6 * k, upTo(rng, 3) ? 0 : (word(rng) | 0) >> (8 + upTo(rng, 16)));
      view.setInt16(levels + 6 * k + 4, upTo(rng, 400) - 200);
    }
    const words: number[] = [];
    const command = (what: number, ...addresses: number[]): void => {
      words.push(what);
      for (const a of addresses) words.push((base + a) >>> 16, (base + a) & 0xffff);
    };
    const to = RESULTS + RESULT * list;
    command(0, levels);
    if (upTo(rng, 4) === 0) {
      command(1, EFFECTS);
      for (let k = 0; k < 3; k++) words.push(pick(rng, [0, 0x8000, word(rng) & 0xffff]));
    }
    command(2, VOICES);
    command(3);
    const effect = pick(rng, [4, 4, 16, 9]);
    if (effect === 9) command(9, EFFECTS + 3 * BUS);
    else command(effect, to, EFFECTS + 3 * BUS);
    command(5, to + 3 * BUS, EFFECTS);
    if (upTo(rng, 6) === 0) command(6, to); // left, right, surround before the end
                                            // 終わりの前に左、右、サラウンド
    if (upTo(rng, 8) === 0) command(pick(rng, [7, 17]), EFFECTS + BUS);
    command(14, to + 6 * BUS, to + 7 * BUS);
    command(15);
    words.forEach((w, k) => view.setUint16(LISTS + 256 * list + 2 * k, w));
  }
  return { name: `${index} ${kind.name}`, ram, filtered: kind.converter === 0, ignore };
}

export function axGolden(): AxGolden {
  const rng = new Rng(20261230);
  const aram = sounds(rng);
  const kinds: Kind[] = [];
  const formats = [["ADPCM", ADPCM], ["16 bit", WIDE], ["8 bit", NARROW]] as const;
  // Every format with every way of changing the pitch, one voice each.
  // すべてのフォーマットと、すべての音程の変え方の組み合わせ。ボイスは 1 つ
  // ずつ。
  for (const [name, format] of formats)
    for (const [how, converter] of [["as it is", 2], ["lines", 1], ["filter", 0]] as const)
      for (let i = 0; i < 6; i++) kinds.push({ name: `${name}, ${how}`, format, converter, mix: 0, voices: 1 });
  // Every combination of buses.
  // バスのすべての組み合わせ。
  for (let mix = 0; mix < 32; mix++) kinds.push({ name: `mix ${mix}`, format: ADPCM, converter: 1, mix, voices: 1 });
  // Several voices.
  // 複数のボイス。
  for (let i = 0; i < 12; i++) kinds.push({ name: "voices", format: pick(rng, formats)[1], converter: i % 3, mix: upTo(rng, 18), voices: 2 + (i % 4) });
  // Things a game shouldn't do.
  // ゲームがしてはいけないこと。
  for (let i = 0; i < 24; i++) kinds.push({ name: "odd", format: formats[i >> 3][1], converter: 1 + (i % 2), mix: 0, voices: 1, odd: true });
  // Ends and loops in every place of a frame, even in its header.
  // 終わりとループの位置を、フレームのあらゆる場所に置く。ヘッダの中も含む。
  for (let i = 0; i < 16; i++) kinds.push({ name: `end ${i}`, format: ADPCM, converter: 2 - (i & 1), mix: 0, voices: 1, end: i, loop: 2 });
  for (let i = 0; i < 8; i++) kinds.push({ name: `loop ${i}`, format: ADPCM, converter: 2, mix: 0, voices: 1, end: [15, 0, 1, 9][i >> 1], loop: i & 1 });
  return { aram, cases: kinds.map((kind, i) => makeCase(rng, i, kind)) };
}

/** Play all cases on our AX. Returns each one's memory afterwards.
 *  全ケースをこのエミュレーターの AX で鳴らす。それぞれの実行後のメモリを返す。 */
export function playCases({ aram, cases }: AxGolden, filters?: Int16Array): Uint8Array[] {
  const mem = new GameCubeMemory();
  const all = new Uint8Array(16 << 20);
  all.set(aram);
  const ax = new Ax(mem, all, filters);
  return cases.map((c, i) => {
    mem.store(CASES_AT + CASE * i, c.ram);
    for (let list = 0; list < LISTS_PER_CASE; list++) ax.run(listAt(i, list) & 0x1ffffff);
    return mem.load(CASES_AT + CASE * i, CASE);
  });
}

/** A checksum of a case's result, without the parts that don't count.
 *  ケースの結果のチェックサム。比較に含めない部分は除く。 */
export const sumOf = (c: AxCase, after: Uint8Array): number => {
  const copy = after.slice();
  for (const [from, to] of c.ignore) copy.fill(0, from, to);
  return checksum(copy);
};
/** What went to the speakers, all lists one after the other.
 *  スピーカーに出た音。全リストの分を順につなげたもの。 */
export const soundOf = (after: Uint8Array): Int16Array => {
  const view = new DataView(after.buffer, after.byteOffset);
  return Int16Array.from({ length: LISTS_PER_CASE * 320 }, (_, i) =>
    view.getInt16(RESULTS + RESULT * Math.floor(i / 320) + 7 * BUS + 2 * (i % 320)));
};
