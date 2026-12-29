/**
 * Unpacking.
 *
 * Cartridges were small and expensive, so graphics and maps are stored in a
 * packed form. Games unpack them when they are needed, into RAM or right into
 * the picture memory. The BIOS knows several methods, because each kind of data
 * has its own way of being repetitive. All of them begin with a word that says
 * what it is, and how many bytes come out:
 *
 *   bits 8-31  size when unpacked
 *   bits 4-7   method: 1 LZ77, 2 Huffman, 3 run lengths, 8 differences
 *
 * Some functions exist twice. The picture memory can't store single bytes
 * (../ppu/memory.ts), so there are versions that collect two and write them
 * together. They are slower, and are called "Vram", as opposed to "Wram" for
 * work RAM.
 *
 * Each step handles one byte, bit or pixel. R0 is where to read from, R1 where
 * to write to, and R2 how many bytes are left. These functions need more than
 * that, so they put R4 to R10 on the stack, as the original does, and give them
 * back at the end.
 *
 * The times are estimates, except for the accesses to memory.
 *
 * 展開。
 *
 * カートリッジの容量は小さく、高価だった。そのため、グラフィックやマップは圧縮
 * して入れておき、必要になったときに RAM や画面用メモリへ直接展開する。データの
 * 種類によって繰り返しの現れ方が違うので、BIOS には何通りかの方法がある。
 * どれも、方法と展開後のバイト数を表す 1 ワードから始まる。
 *
 *   ビット 8-31  展開後のサイズ
 *   ビット 4-7   方法: 1 LZ77、2 ハフマン、3 ランレングス、8 差分
 *
 * 同じ関数が 2 つあるものもある。画面用メモリには 1 バイトだけを書けない
 * （../ppu/memory.ts）ので、2 バイトためてからまとめて書く版が用意されている。
 * こちらは遅く、「Vram」と呼ばれる。もう一方は、作業用 RAM の意味で「Wram」。
 *
 * 1 回で、1 バイト、1 ビット、または 1 ピクセルを処理する。R0 は読む場所、R1
 * は書く場所、R2 は残りのバイト数。これらの関数にはそれだけでは足りないので、
 * 本物と同じように R4〜R10 をスタックに保存して使い、最後に元に戻す。
 *
 * メモリへのアクセス以外の時間は推定。
 */

import { Access, type Arm7tdmi } from "../cpu/arm7tdmi";
import { type BiosFunction, borrowRegisters, FETCH, PROGRESS, readsBios, returnRegisters, spend } from "./step";

const MAX_SIZE = 0x1fffff;
const BEGIN = 40;
const END = 15;

type Step = (cpu: Arm7tdmi) => void;

/** What all of them do around their steps. `prepare` gets the first word.
 *  どの関数にも共通する前後の処理。`prepare` は最初のワードを受け取る。 */
function unpacker(prepare: (cpu: Arm7tdmi, header: number) => void, step: Step): BiosFunction {
  return (cpu) => {
    const { r, bus } = cpu;
    if (r[PROGRESS] === 0) {
      r[PROGRESS] = 1;
      spend(cpu, BEGIN - FETCH);
      const header = bus.read32(r[0], Access.NonSequential);
      const size = header >>> 8;
      if (size === 0 || readsBios(r[0], size & MAX_SIZE)) return true;
      borrowRegisters(cpu);
      r[0] += 4;
      r[2] = size;
      r[3] = 0;
      prepare(cpu, header);
      return false;
    }
    if (r[2] > 0) {
      step(cpu);
      return false;
    }
    spend(cpu, END - FETCH);
    returnRegisters(cpu);
    return true;
  };
}

function next8(cpu: Arm7tdmi): number {
  return cpu.bus.read8(cpu.r[0]++, Access.NonSequential);
}

/** One byte of the result. / 結果の 1 バイトを書く。 */
type Put = (cpu: Arm7tdmi, byte: number) => void;

const putByte: Put = ({ r, bus }, byte) => {
  bus.write8(r[1]++, byte, Access.NonSequential);
  r[2]--;
};

/** The first byte of each pair waits in R3. If the size is odd, the last one is
 *  never written. That is so in the original as well.
 *  2 つ組の 1 バイト目は R3 で待つ。サイズが奇数だと、最後の 1 バイトは
 *  書かれない。本物でも同じ。 */
const putHalf: Put = ({ r, bus }, byte) => {
  if ((r[1] & 1) === 0) r[3] = byte;
  else bus.write16(r[1] - 1, r[3] | (byte << 8), Access.NonSequential);
  r[1]++;
  r[2]--;
};

// ---- LZ77 --------------------------------------------------------------------------

/**
 * SWI 11h (Wram) and 12h (Vram): LZ77, after Lempel and Ziv, 1977. "What comes
 * now is the same as the 7 bytes that came out 32 bytes ago." A row of identical
 * trees in a map becomes one tree and some references to it.
 *
 * A byte of flags says for each of the next eight blocks what it is, beginning
 * with bit 7:
 *
 *   0  one byte, as it is
 *   1  a reference of two bytes:  llll dddd dddddddd
 *      copy l + 3 bytes from d + 1 bytes ago
 *
 * The bytes are copied one after the other, so a reference may reach into what
 * it is just writing. One byte ago, 18 times: this fills 18 bytes with the same
 * value.
 *
 * With the Vram version, this must not be done from one byte ago. That byte is
 * still waiting for the second of its pair, so what is read from the memory is
 * old. Programs that pack for it avoid that distance.
 *
 * SWI 11h（Wram）と 12h（Vram）: LZ77。名前は Lempel と Ziv（1977 年）から。「次に
 * 来るのは、32 バイト前に出てきた 7 バイトと同じ」と書く方法。マップに同じ木が
 * 並んでいれば、1 本の木と、それへの参照いくつかになる。
 *
 * フラグの 1 バイトが、続く 8 つのブロックの種類を、ビット 7 から順に表す。
 *
 *   0  そのままの 1 バイト
 *   1  2 バイトの参照:  llll dddd dddddddd
 *      d + 1 バイト前から、l + 3 バイトをコピーする
 *
 * 1 バイトずつ順にコピーするので、いま書いている最中の部分を参照してもよい。
 * 「1 バイト前から 18 回」なら、同じ値で 18 バイトを埋めることになる。
 *
 * Vram 版では、1 バイト前からのコピーは使えない。そのバイトはまだ 2 つ目を
 * 待っていて、メモリから読めるのは古い値だからである。この版のために圧縮する
 * プログラムは、この距離を避ける。
 *
 * R4 flags, R5 blocks left, R6 bytes left to copy, R7 distance /
 * R4 フラグ、R5 残りのブロック数、R6 コピーの残り、R7 距離
 */
function lz77(put: Put, time: { block: number; copy: number }): BiosFunction {
  return unpacker(({ r }) => {
    r[5] = 0;
    r[6] = 0;
  }, (cpu) => {
    const { r, bus } = cpu;
    if (r[6] > 0) {
      spend(cpu, time.copy - FETCH);
      put(cpu, bus.read8(r[1] - r[7], Access.NonSequential));
      r[6]--;
      return;
    }
    spend(cpu, time.block - FETCH);
    if (r[5] === 0) {
      r[4] = next8(cpu);
      r[5] = 8;
      return;
    }
    const reference = (r[4] & 0x80) !== 0;
    r[4] <<= 1;
    r[5]--;
    const first = next8(cpu);
    if (reference) {
      r[6] = (first >>> 4) + 3;
      r[7] = (((first & 0xf) << 8) | next8(cpu)) + 1;
    } else {
      put(cpu, first);
    }
  });
}

export const lz77Wram = lz77(putByte, { block: 12, copy: 7 });
export const lz77Vram = lz77(putHalf, { block: 16, copy: 20 });

// ---- Huffman / ハフマン ------------------------------------------------------------

/**
 * SWI 13h: Huffman's code (1952). Values that appear often get short codes, and
 * rare ones get long codes, as in the Morse alphabet, where E is one dot.
 *
 * The codes are the ways through a tree. From the root, each bit says whether to
 * go left (0) or right (1), until there is a value instead of another fork. In
 * this tree, A is 0, B is 10 and C is 11:
 *
 *      fork            A is needed most often. "ABAAC" takes 0 10 0 0 11,
 *      /  \            7 bits instead of 40.
 *     A   fork
 *         /  \
 *        B    C
 *
 * After the first word comes the size of the tree, then the tree, one byte for
 * each fork or value. A fork says how far away its two children are. They are
 * always next to each other:
 *
 *   bits 0-5  distance, in pairs
 *   bit 6     the right child is a value
 *   bit 7     the left child is a value
 *
 * Then come the bits, in words, from the top bit down. Values have 4 or 8 bits,
 * and the result is written in words, too, so it can go anywhere.
 *
 * SWI 13h: ハフマン符号（1952 年）。よく出る値には短い符号、めったに出ない値には
 * 長い符号を割り当てる。E が点 1 つで済むモールス符号と同じ考え方。
 *
 * 符号は木の中の道順になっている。根から始めて、ビットが 0 なら左、1 なら右へ
 * 進み、分かれ道ではなく値に着いたら終わり。上の木では、A が 0、B が 10、C が
 * 11 になる。いちばんよく使うのが A で、「ABAAC」は 0 10 0 0 11 と、40 ビットでは
 * なく 7 ビットで済む。
 *
 * 最初のワードの次に木のサイズ、続いて木があり、分かれ道も値も 1 バイト
 * ずつ。分かれ道には、2 つの子までの距離が入っている。子は必ず隣り合っている。
 *
 *   ビット 0-5  距離（2 つ組の単位）
 *   ビット 6    右の子は値
 *   ビット 7    左の子は値
 *
 * そのあとにビットの列が、ワード単位で、上位ビットから順に並ぶ。値は 4 または 8
 * ビット。結果もワード単位で書くので、どこにでも書ける。
 *
 * R4 root, R5 where we are, R6 bits, R7 how many are left, R8 result, R9 its
 * bits, R10 bits per value /
 * R4 根、R5 現在の位置、R6 ビット列、R7 その残り、R8 結果、R9 そのビット数、
 * R10 値のビット数
 */
export const huffman = unpacker((cpu, header) => {
  const { r } = cpu;
  r[10] = header & 0xf;
  const start = r[0];
  const size = next8(cpu);
  r[4] = r[5] = r[0];
  r[0] = start + 2 * (size + 1);
  r[7] = 0;
  r[8] = 0;
  r[9] = 0;
}, (cpu) => {
  const { r, bus } = cpu;
  if (r[7] === 0) {
    r[6] = bus.read32(r[0], Access.NonSequential);
    r[7] = 32;
    r[0] += 4;
  }
  const right = r[6] >>> 31;
  r[6] <<= 1;
  r[7]--;

  spend(cpu, 16 - FETCH);
  const fork = bus.read8(r[5], Access.NonSequential);
  const child = (r[5] & ~1) + 2 * (fork & 0x3f) + 2 + right;
  if ((fork & (right ? 0x40 : 0x80)) === 0) {
    r[5] = child;
    return;
  }

  // A value. The first one belongs into the lowest bits, so each new one comes
  // in at the top and pushes the others down.
  // 値に着いた。最初の値が最下位に来るように、新しい値を上から入れ、前の値を
  // 下へ押していく。
  spend(cpu, 8);
  r[8] = (r[8] >>> r[10]) | (bus.read8(child, Access.NonSequential) << (32 - r[10]));
  r[9] += r[10];
  r[5] = r[4];
  if (r[9] >= 32) {
    bus.write32(r[1], r[8], Access.NonSequential);
    r[1] += 4;
    r[2] -= 4;
    r[9] = 0;
  }
});

// ---- run lengths / ランレングス ----------------------------------------------------

/**
 * SWI 14h (Wram) and 15h (Vram): "50 times the value 0". Good for simple
 * pictures with large areas of one color. A byte says what follows:
 *
 *   0nnnnnnn  n + 1 bytes, as they are
 *   1nnnnnnn  one byte, to be repeated n + 3 times
 *
 * SWI 14h（Wram）と 15h（Vram）: 「0 が 50 回」と書く方法。1 色の広い面がある、
 * 単純な絵に向いている。何が続くかを 1 バイトで表す。
 *
 *   0nnnnnnn  そのままの n + 1 バイト
 *   1nnnnnnn  n + 3 回繰り返す 1 バイト
 *
 * R4 bytes left, R5 the repeated byte, or -1 /
 * R4 残りのバイト数、R5 繰り返すバイト（なければ -1）
 */
function runLengths(put: Put, time: number): BiosFunction {
  return unpacker(({ r }) => {
    r[4] = 0;
  }, (cpu) => {
    const { r } = cpu;
    spend(cpu, time - FETCH);
    if (r[4] === 0) {
      const flag = next8(cpu);
      const repeated = (flag & 0x80) !== 0;
      r[4] = (flag & 0x7f) + (repeated ? 3 : 1);
      r[5] = repeated ? next8(cpu) : -1;
      return;
    }
    put(cpu, r[5] < 0 ? next8(cpu) : r[5]);
    r[4]--;
  });
}

export const runLengthsWram = runLengths(putByte, 8);
export const runLengthsVram = runLengths(putHalf, 16);

// ---- differences / 差分 ------------------------------------------------------------

/**
 * SWI 16h (Wram) and 17h (Vram) for bytes, 18h for 16-bit units: each value is
 * stored as the difference from the one before. That makes nothing smaller. But
 * a wave or a gradient, 10 12 14 16 18, turns into 10 2 2 2 2, and this can be
 * packed well with one of the other methods.
 *
 * SWI 16h（Wram）と 17h（Vram）はバイト用、18h は 16 ビット単位用: それぞれの値を、
 * 1 つ前の値との差で表す。これだけでは小さくならない。しかし、波形や
 * グラデーションのような 10 12 14 16 18 が 10 2 2 2 2 になり、ほかの方法でよく
 * 圧縮できるようになる。
 *
 * R4 the value / R4 値
 */
function differences(put: Put, time: number): BiosFunction {
  return unpacker(({ r }) => {
    r[4] = 0;
  }, (cpu) => {
    spend(cpu, time - FETCH);
    cpu.r[4] = (cpu.r[4] + next8(cpu)) & 0xff;
    put(cpu, cpu.r[4]);
  });
}

export const differencesWram = differences(putByte, 8);
export const differencesVram = differences(putHalf, 14);

export const differences16 = unpacker(({ r }) => {
  r[4] = 0;
}, (cpu) => {
  const { r, bus } = cpu;
  spend(cpu, 8 - FETCH);
  r[4] = (r[4] + bus.read16(r[0], Access.NonSequential)) & 0xffff;
  bus.write16(r[1], r[4], Access.NonSequential);
  r[0] += 2;
  r[1] += 2;
  r[2] -= 2;
});

// ---- more bits per pixel / 1 ピクセルのビット数を増やす ------------------------------

const OFFSET_ZERO_TOO = 0x80000000 | 0;

/**
 * SWI 10h, BitUnPack: give pixels more bits. A font needs only one bit per pixel,
 * but tiles have 4 or 8, for the number of a color.
 *
 * R2 points to a description: how many bytes there are, how many bits a pixel
 * has before and after, and what to add to it, which moves it to another place
 * in the palette. Pixels that are 0 are transparent and stay so, unless bit 31 is
 * set. This is the only function without the word at the beginning.
 *
 * SWI 10h、BitUnPack: ピクセルのビット数を増やす。フォントは 1 ピクセル 1 ビットで
 * 足りるが、タイルでは、色の番号のために 4 ビットか 8 ビットを使う。
 *
 * R2 は説明を指す。バイト数、1 ピクセルのビット数（前と後）、そして足す数が
 * 入っている。足すことで、パレットの中の別の場所の色になる。0 のピクセルは
 * 透明なので、ビット 31 が 1 でなければそのまま残す。最初の 1 ワードがないのは、
 * この関数だけ。
 *
 * R4 what to add, R5 bits before, R6 bits after, R7 position in the byte, R8
 * result, R9 its bits, R10 the byte /
 * R4 足す数、R5 元のビット数、R6 新しいビット数、R7 バイトの中の位置、R8 結果、
 * R9 そのビット数、R10 読んだバイト
 */
export const bitUnpack: BiosFunction = (cpu) => {
  const { r, bus } = cpu;
  if (r[PROGRESS] === 0) {
    r[PROGRESS] = 1;
    spend(cpu, BEGIN - FETCH);
    const description = r[2];
    const bytes = bus.read16(description, Access.NonSequential);
    if (bytes === 0 || readsBios(r[0], bytes)) return true;
    borrowRegisters(cpu);
    r[2] = bytes;
    r[5] = bus.read8(description + 2, Access.NonSequential);
    r[6] = bus.read8(description + 3, Access.NonSequential);
    r[4] = bus.read32(description + 4, Access.NonSequential);
    r[7] = 0;
    r[8] = 0;
    r[9] = 0;
    return false;
  }
  if (r[2] === 0) {
    spend(cpu, END - FETCH);
    returnRegisters(cpu);
    return true;
  }

  spend(cpu, 14 - FETCH);
  if (r[7] === 0) r[10] = next8(cpu);
  let pixel = (r[10] >>> r[7]) & (0xff >>> (8 - r[5]));
  if (pixel !== 0 || r[4] & OFFSET_ZERO_TOO) pixel += r[4] & ~OFFSET_ZERO_TOO;
  r[8] |= pixel << r[9];
  r[9] += r[6];
  if (r[9] >= 32) {
    bus.write32(r[1], r[8], Access.NonSequential);
    r[1] += 4;
    r[8] = 0;
    r[9] = 0;
  }
  r[7] += r[5];
  if (r[7] >= 8) {
    r[7] = 0;
    r[2]--;
  }
  return false;
};
