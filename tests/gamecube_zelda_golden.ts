/**
 * Does our "Zelda" program (src/cores/gamecube/sound/zelda-mixer.ts and
 * zelda-voice.ts) calculate what the real one does? As ax_golden.ts for AX: here
 * are voices of every kind, made up at random. scripts/record-zelda-golden.ts
 * has them played by the original program, which Dolphin runs on an exact
 * emulation of the DSP, and keeps checksums of the results.
 * gamecube-sound.spec.ts plays them on ours and compares.
 *
 * Nintendo's program is not in here, and neither are the tables that a game
 * gives to it: these are made up, too.
 *
 * Each case is 16 KB of RAM: 16 voices, and all that they read and write. It
 * plays a few frames. The result is that memory afterwards. The DSP isn't started
 * again in between, so echoes and the like go on from one case to the next. If one
 * is wrong, those after it may be, too: look at the first.
 *
 * このエミュレーターの「Zelda」プログラム
 * （src/cores/gamecube/sound/zelda-mixer.ts と zelda-voice.ts）は、本物と同じ
 * 計算をするか。AX 用の ax_golden.ts と同じように、あらゆる種類のボイスを乱数で
 * 作る。scripts/record-zelda-golden.ts がそれを、Dolphin の DSP の正確な
 * エミュレーションで動く本物のプログラムに鳴らさせ、結果のチェックサムを保存す
 * る。gamecube-sound.spec.ts は、同じものをこちらのプログラムで鳴らして比べる。
 *
 * 任天堂のプログラムはここに含まれない。ゲームがプログラムに渡す表も含まれず、
 * これも乱数で作っている。
 *
 * 1 つのケースは 16 KB の RAM で、16 個のボイスと、それが読み書きするもののすべ
 * てが入る。数フレーム鳴らした後のメモリが、結果になる。途中で DSP を起動し直さ
 * ないので、エコーなどは次のケースにも続く。1 つが間違っていれば、その後も間違
 * うことがある。最初のものを調べること。
 */

import { checksum } from "../src/cores/gamecube/hw/dsp";
import { GameCubeMemory } from "../src/cores/gamecube/memory";
import { ZeldaMixer } from "../src/cores/gamecube/sound/zelda-mixer";
import { Rng } from "./n64_cpu_gen";

export const CASE = 0x4000;
export const CASES_AT = 0x80400000;
/** Within a case. / ケースの中での配置。 */
const VOICES = 0x0000; //   0x180 bytes each / 1 個 0x180 バイト
const ECHOES = 0x1800; //   descriptions, 32 bytes each / エコーの設定。1 個 32 バイト
/** The words of both commands (sound/zelda.ts): 5 to set up, then 3 to play.
 *  2 つのコマンドのワード（sound/zelda.ts）。準備用が 5 個、再生用が 3 個。 */
export const COMMANDS = 0x1900;
const LEFT = 0x1a00; //     results
const RIGHT = 0x1d00;
const RINGS = 0x2000; //    of the echoes, 1 KB each / エコーのリングバッファ。1 個 1 KB
const STREAM = 0x3000; //   samples in RAM / RAM のサンプル
export const VOICE_COUNT = 16;
export const FRAMES = 4;
const FRAME_BYTES = 160;

/** Shared by all cases, in RAM: the tables. / RAM にある、全ケース共通の表。 */
export const TABLES_AT = 0x80380000;
const COEFFICIENTS = 0x500; // for AFC, after the other tables / AFC 用。ほかの表の後ろ

export interface ZeldaCase {
  name: string;
  ram: Uint8Array;
}
export interface ZeldaGolden {
  aram: Uint8Array;
  tables: Uint8Array;
  cases: ZeldaCase[];
}

const word = (rng: Rng): number => ((rng.next() << 16) ^ rng.next()) >>> 0;

const AFC_SMALL = 5;
const AFC = 9;
const BYTES = 8;
const WORDS = 16;
const RAM_AS_IS = 32;
const RAM_WORDS = 33;

/** Buses that a voice can go to, by their address in the DSP's memory.
 *  ボイスの送り先になるバス。DSP のメモリのアドレスで表す。 */
const BUSES = [0xd00, 0xd60, 0x9a0, 0xa00, 0xf40, 0xca0, 0xfa0, 0xc00, 0xc50, 0xdc8, 0xe28, 0xe88, 0xee8];

/** What a case is to test. The rest of it is random.
 *  ケースで確かめること。残りは乱数で決める。 */
interface Kind {
  name: string;
  /** One for each voice. / ボイスごとに 1 つ。 */
  formats: number[];
  /** Has a place around the listener instead of channels.
   *  チャンネルの代わりに、聴く人のまわりの位置を持つ。 */
  placed?: boolean;
  /** Filters: how many weights the first has, and whether there are the others. The
   *  first can have 2, 4 or 8. The original keeps them in a ring buffer of the DSP,
   *  which only goes around correctly for these; with more, it overwrites its own
   *  variables and hangs.
   *  フィルター。1 つ目の重みの数と、ほかの 2 つを使うかどうか。1 つ目の数は
   *  2、4、8 のどれか。本物のプログラムは重みを DSP のリングバッファに置くが、
   *  正しく 1 周するのはこの数のときだけ。もっと多いと、自分の変数を上書きして
   *  止まる。 */
  taps?: number;
  shelf?: boolean;
  smooth?: boolean;
  /** Old samples that are kept for channels with a delay.
   *  遅延のあるチャンネルのために取っておく、古いサンプルの数。 */
  delay?: number;
  /** Echoes, a bit for each. / エコー。1 つに 1 ビット。 */
  echoes?: number;
  /** Repeat the last sample. / 最後のサンプルを繰り返す。 */
  hold?: boolean;
  /** The sound is let go. / 音を離す。 */
  ends?: boolean;
  /** Highest pitch, 4096 is as it is. / ピッチの上限。4096 が元のまま。 */
  pitch?: number;
  /** So long, at most. / 長さの上限。 */
  length?: number;
  /** Doesn't begin at the start. / 途中から始める。 */
  goesOn?: boolean;
}

function makeCase(rng: Rng, index: number, kind: Kind): ZeldaCase {
  const ram = new Uint8Array(CASE);
  const view = new DataView(ram.buffer);
  const base = CASES_AT + CASE * index;
  const upTo = (n: number): number => rng.below(n);
  const volume = (): number => rng.pick([0, 0x7fff, upTo(0x8000), upTo(0x8000), upTo(0x2000)]);

  kind.formats.forEach((format, i) => {
    // By the numbers of V in sound/zelda-voice.ts.
    // sound/zelda-voice.ts の V の番号で書く。
    const at = VOICES + 0x180 * i;
    const put = (k: number, v: number): void => view.setUint16(at + 2 * k, v & 0xffff);
    const wide = (k: number, v: number): void => view.setUint32(at + 2 * k, v >>> 0);
    put(0x00, 1);
    put(0x02, rng.pick([0x1000, upTo(0x1000), 0x800 + upTo(0x1000), upTo(kind.pitch ?? 0x2800)]));
    put(0x04, kind.goesOn ? 0 : 1);
    put(0x06, kind.hold ? 1 : 0);
    put(0x07, kind.delay ?? 0);
    for (let c = 0; c < 6; c++) {
      const channel = 0x08 + 4 * c;
      put(channel, upTo(3) ? rng.pick(BUSES) : 0);
      put(channel + 1, volume());
      put(channel + 2, volume());
      const most = kind.delay ? kind.delay + 1 : 1;
      put(channel + 3, (upTo(most) << 8) | upTo(most));
    }
    put(0x28, (upTo(128) << 8) | upTo(128));
    put(0x29, volume());
    put(0x2a, volume());
    put(0x2b, volume());
    put(0x2c, kind.placed ? 1 : 0);
    put(0x30, format < 16 && format !== AFC && format !== AFC_SMALL && format !== BYTES ? word(rng) : upTo(0x1000));
    put(0x33, word(rng));
    for (let k = 0x3c; k < 0x54; k++) put(k, word(rng));
    for (let k = 0x54; k < 0x58; k++) put(k, word(rng) >> 2);
    for (let k = 0x58; k < 0x7a; k++) put(k, word(rng));

    put(0x80, format);
    put(0x81, upTo(3) ? 1 : 0);
    put(0x82, word(rng));
    put(0x83, word(rng));
    put(0x84, (kind.taps ?? 0) | (kind.shelf ? 32 : 0));
    put(0x85, kind.ends ? 1 : 0);
    const longest = kind.length ?? 1500;
    if (format === RAM_AS_IS || format === RAM_WORDS) {
      // A ring buffer that a game would fill while it's played. Long ones only have
      // their end in this case's memory, and then go on at the start of another.
      // ゲームが再生中に書き足していくリングバッファ。長いものは、末尾だけがこ
      // のケースのメモリにあり、別のケースの先頭に続く。
      const long = upTo(2) > 0;
      const ring = long ? 0x8000 + 2 * upTo(0x3800) : 0x200 + 2 * upTo(0x100);
      const offset = long ? ring - 1 - upTo(0x200) : upTo(ring);
      put(0x34, offset);
      wide(0x3a, 1 + upTo(longest));
      wide(0x88, base + STREAM + (long ? 0x800 : 0));
      wide(0x8c, base + STREAM + (long ? 0x400 - 2 * (offset & ~1) : 0));
      put(0x8a, ring);
    } else {
      const length = 40 + upTo(longest);
      const loop = upTo(length - 20);
      wide(0x34, upTo(length));
      wide(0x88, loop);
      wide(0x8a, length);
      wide(0x8c, upTo(ARAM / 2));
      if (kind.goesOn) {
        put(0x32, upTo(16));
        wide(0x38, upTo(ARAM / 2));
        wide(0x3a, 16 * upTo(length >> 4));
      }
    }
    // Weights that add up to about 1, as sensible filters have.
    // 合計がおよそ 1 になる重み。実際のフィルターもそうなっている。
    for (let k = 0; k < 20; k++) put(0x90 + k, upTo(0x3000) - 0x1000);
    const shelf = rng.pick([[0x7fff, 0, 0, 0], [0x3000, 0x2000, 0x3000, -0x1000], [0x6000, -0x5000, 0x5000, 0x1000]]);
    shelf.forEach((v, k) => put(0xa4 + k, v));
    put(0xa8, kind.smooth ? 1 + upTo(127) : 0);
  });

  for (let k = 0; k < 4; k++) {
    const at = ECHOES + 32 * k;
    const on = ((kind.echoes ?? 0) >> k) & 1;
    view.setUint16(at, on ? 1 + upTo(3) : 0);
    view.setUint16(at + 2, 2 + upTo(5));
    view.setUint32(at + 4, base + RINGS + 0x400 * k);
    // Echoes can go to the end of a bus for another echo, too.
    // エコーの送り先は、別のエコーのバスの末尾でもよい。
    for (const to of [8, 12]) {
      view.setUint16(at + to, upTo(4) ? rng.pick(BUSES) : 0);
      view.setInt16(at + to + 2, upTo(0x8000) - 0x4000);
    }
    for (let i = 0; i < 8; i++) view.setInt16(at + 16 + 2 * i, upTo(0x2000) - 0x0c00);
  }
  for (let at = RINGS; at < STREAM; at += 2) view.setInt16(at, upTo(0x2000) - 0x1000);
  for (let at = STREAM; at < CASE; at += 2) view.setUint16(at, word(rng) & 0xffff);

  const words = [
    0x81000000 | VOICE_COUNT, base + VOICES, TABLES_AT, TABLES_AT + COEFFICIENTS, base + ECHOES,
    (0x82000000 | (FRAMES << 16) | rng.pick([0x1000, 0x800, upTo(0x4000)])) >>> 0, base + LEFT, base + RIGHT,
  ];
  words.forEach((w, k) => view.setUint32(COMMANDS + 4 * k, w >>> 0));
  return { name: `${index} ${kind.name}`, ram };
}

const ARAM = 0x10000;

export function zeldaGolden(): ZeldaGolden {
  const rng = new Rng(20261229);
  const aram = new Uint8Array(ARAM);
  for (let i = 0; i < ARAM; i++) aram[i] = word(rng);

  const tables = new Uint8Array(0x600);
  const view = new DataView(tables.buffer);
  // Weights for the pitch: straight lines, a little uneven so that all four are
  // used.
  // ピッチ用の重み。直線的な値を少しだけ不ぞろいにして、4 つとも使われるように
  // する。
  for (let i = 0; i < 64; i++) {
    const w = [-0x300 - i, 0x7fff - 0x1f0 * i, 0x1f0 * i, 0x280 + 3 * i];
    w.forEach((v, k) => view.setInt16(8 * i + 2 * k, v));
  }
  for (let i = 0x100; i < 0x200; i++) view.setUint16(2 * i, word(rng) & 0xffff);
  for (let i = 0; i < 128; i++) view.setInt16(2 * (0x200 + i), Math.floor(Math.min(1, i / 100) * 0x7fff));
  for (let i = 0; i < 16; i++) {
    view.setInt16(COEFFICIENTS + 4 * i, rng.below(0x2000) - 0x800);
    view.setInt16(COEFFICIENTS + 4 * i + 2, rng.below(0x1000) - 0xc00);
  }

  const kinds: Kind[] = [];
  const all = [AFC, AFC_SMALL, BYTES, WORDS, RAM_AS_IS, RAM_WORDS];
  // Each format alone, long and short, looping and not, slow and fast.
  // 形式ごとに、長いものと短いもの、ループするものとしないもの、遅いものと速い
  // もの。
  for (const format of all)
    for (let i = 0; i < 8; i++) kinds.push({ name: `format ${format}`, formats: [format], length: i & 1 ? 100 : 1500, pitch: i & 2 ? 0x6000 : 0x2000, goesOn: i === 7 });
  // All simple waves. Some have their pitch changed by a voice before them.
  // 単純な波形のすべて。一部は、前のボイスによってピッチが変わる。
  for (let wave = 0; wave < 16; wave++)
    if (!all.includes(wave)) for (let i = 0; i < 2; i++) kinds.push({ name: `wave ${wave}`, formats: i ? [AFC, wave, 2, 10] : [wave], pitch: 0x10000 });
  // Filters, alone and together. / フィルターを、1 つずつと組み合わせて。
  for (let i = 0; i < 24; i++) kinds.push({ name: `filters ${i}`, formats: [all[i % 4]], taps: i < 12 ? [0, 2, 4, 8][i & 3] : i & 1 ? 8 : 0, shelf: i > 11 && (i & 2) > 0, smooth: i > 11 && (i & 4) > 0 });
  // Volumes.
  for (let i = 0; i < 12; i++) kinds.push({ name: `delay ${i}`, formats: [AFC, WORDS], delay: 1 + i, taps: i & 1 ? 8 : 0 });
  for (let i = 0; i < 12; i++) kinds.push({ name: `place ${i}`, formats: [AFC, WORDS].slice(0, 1 + (i & 1)), placed: true, ends: i > 8 });
  for (let i = 0; i < 6; i++) kinds.push({ name: `end ${i}`, formats: [AFC, WORDS], ends: true });
  for (let i = 0; i < 4; i++) kinds.push({ name: `hold ${i}`, formats: [AFC], hold: true });
  for (let i = 0; i < 16; i++) kinds.push({ name: `echoes ${i}`, formats: [AFC], echoes: i });
  // Everything at once. / すべてを一度に。
  for (let i = 0; i < 24; i++) {
    kinds.push({
      name: `voices ${i}`,
      formats: Array.from({ length: 2 + (i % 8) }, () => rng.pick([...all, 0, 1, 3, 7])),
      echoes: rng.below(16), taps: rng.pick([0, 8]), shelf: rng.below(2) > 0, delay: rng.pick([0, 4]), placed: i % 3 === 2, smooth: i % 5 === 4,
    });
  }
  return { aram, tables, cases: kinds.map((kind, i) => makeCase(rng, i, kind)) };
}

/** Play all cases on our program. Returns each one's memory afterwards.
 *  こちらのプログラムで全ケースを鳴らし、それぞれの、その後のメモリを返す。 */
export function playCases({ aram, tables, cases }: ZeldaGolden): Uint8Array[] {
  const mem = new GameCubeMemory();
  const all = new Uint8Array(16 << 20);
  all.set(aram);
  mem.store(TABLES_AT, tables);
  const mixer = new ZeldaMixer(mem, all);
  mixer.start();
  return cases.map((c, i) => {
    const base = CASES_AT + CASE * i;
    mem.store(base, c.ram);
    const words = Array.from({ length: 8 }, (_, k) => new DataView(c.ram.buffer).getUint32(COMMANDS + 4 * k));
    mixer.setUp(words[0] & 0xffff, words[1], words[2], words[3], words[4]);
    mixer.begin(words[5] & 0xffff, words[6], words[7]);
    for (let frame = 0; frame < FRAMES; frame++) {
      mixer.beginFrame();
      for (let voice = 0; voice < VOICE_COUNT; voice++) mixer.play(voice);
      mixer.endFrame();
    }
    return mem.load(base, CASE);
  });
}

export const sumOf = (after: Uint8Array): number => checksum(after);

/** For finding a mistake: where two results differ, in words.
 *  間違いを探すとき用。2 つの結果がどこで違うかを、ワードの位置で返す。 */
export function whereDifferent(a: Uint8Array, b: Uint8Array): string[] {
  const out: string[] = [];
  for (let at = 0; at < CASE; at += 2) {
    if (a[at] === b[at] && a[at + 1] === b[at + 1]) continue;
    const place = at < ECHOES ? `voice ${Math.floor(at / 0x180)} [${((at % 0x180) / 2).toString(16)}]`
      : at >= STREAM ? `stream ${at - STREAM}`
      : at >= RINGS ? `echo ${(at - RINGS) >> 10} sample ${((at - RINGS) & 0x3ff) / 2}`
      : at >= RIGHT ? `right ${(at - RIGHT) / FRAME_BYTES >> 0}:${((at - RIGHT) % FRAME_BYTES) / 2}`
      : at >= LEFT ? `left ${(at - LEFT) / FRAME_BYTES >> 0}:${((at - LEFT) % FRAME_BYTES) / 2}` : `${at.toString(16)}`;
    const hex = (x: Uint8Array): string => ((x[at] << 8) | x[at + 1]).toString(16).padStart(4, "0");
    out.push(`${place}: ours ${hex(a)}, real ${hex(b)}`);
  }
  return out;
}
