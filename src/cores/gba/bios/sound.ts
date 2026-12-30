/**
 * Small helpers for sound.
 *
 * The BIOS also contains a whole program for playing music, SWI 1Ah to 1Eh, 20h
 * to 24h and 28h to 2Ah. Games usually have a newer version of it in their
 * cartridge and don't use this one. It is missing here: these functions do
 * nothing.
 *
 * 音声のための小さな関数。
 *
 * BIOS には、音楽を再生するプログラムもまるごと入っている（SWI 1Ah〜1Eh、20h〜
 * 24h、28h〜2Ah）。ふつう、ゲームはその新しい版をカートリッジに持っていて、
 * こちらは使わない。ここにはないので、呼んでも何も起きない。
 */

import { Access, type Arm7tdmi } from "../cpu/arm7tdmi";
import { FETCH, PROGRESS, spend, wait } from "./step";

export const SOUNDBIAS = 0x04000088;
const LEVEL = 0x3ff;
const MIDDLE = 0x200;

/**
 * SWI 19h, SoundBias: the output's zero line, up to the middle (R0 isn't 0) or
 * down to nothing (R0 is 0). All at once, it would be a jump of half the
 * loudspeaker's range, and that is a loud click. So it goes there slowly.
 *
 * R1 is the level. The time for a step is an estimate.
 *
 * SWI 19h、SoundBias: 出力の中心の値を、真ん中まで上げる（R0 が 0 以外）か、0
 * まで下げる（R0 が 0）。一度に変えると、スピーカーの振れ幅の半分を飛ぶことに
 * なり、大きな「ブツッ」という音が出る。そこで、ゆっくり動かす。
 *
 * R1 がその値。1 回分の時間は推定。
 */
export function soundBias(cpu: Arm7tdmi): boolean {
  const { r, bus } = cpu;
  const register = bus.read16(SOUNDBIAS, Access.NonSequential);
  if (r[PROGRESS] === 0) {
    r[PROGRESS] = 1;
    r[1] = register & LEVEL & ~1;
  }
  const target = r[0] === 0 ? 0 : MIDDLE;
  if (r[1] === target) return true;
  r[1] += r[1] < target ? 2 : -2;
  bus.write16(SOUNDBIAS, (register & ~LEVEL) | r[1], Access.NonSequential);
  spend(cpu, 50);
  return false;
}

/** The highest key that can be asked for. One more is needed to go towards.
 *  指定できる最高の鍵盤。微調整のために、その 1 つ上も使う。 */
const HIGHEST = 178;

/** How much slower than the recording's rate a key is played, as a fraction of
 *  2^32. Twelve keys up is twice as fast. Key 180 would be 1.
 *  録音時の速さに対する、その鍵盤の再生速度。2^32 を 1 とする。12 鍵上がると
 *  2 倍になる。鍵盤 180 がちょうど 1。 */
function speed(key: number): number {
  const inOctave = Math.round(2 ** (31 + (key % 12) / 12));
  return Math.floor(inOctave / 2 ** (14 - Math.floor(key / 12)));
}

const highWord = (a: number, b: number) => Number((BigInt(a) * BigInt(b)) >> 32n);

/**
 * SWI 1Fh, MidiKey2Freq: how fast to play a recorded instrument so that it
 * sounds like a certain key. R0 points to the recording, whose second word has
 * the rate for key 180. R1 is the key, as in MIDI: 60 is the C in the middle of a
 * piano. R2 goes on towards the next key, in parts of 256.
 *
 * Between two keys, the original takes a straight line. The right curve is bent,
 * but the difference can't be heard.
 *
 * SWI 1Fh、MidiKey2Freq: 録音した楽器を、ある鍵盤の高さで鳴らすときの再生速度。
 * R0 は録音データを指し、その 2 ワード目に鍵盤 180 での速さが入っている。R1 は
 * MIDI の鍵盤番号で、60 がピアノの中央のド。R2 は次の鍵盤へ向かう微調整で、256
 * で 1 鍵分になる。
 *
 * 2 つの鍵盤の間は直線でつなぐ。正しくは曲線だが、違いは聞き取れない。
 */
export function midiKeyToFrequency(cpu: Arm7tdmi): boolean {
  const { r, bus } = cpu;
  if (r[PROGRESS] > 0) return wait(cpu);
  let key = r[1] & 0xff;
  let fine = r[2] & 0xff;
  if (key > HIGHEST) {
    key = HIGHEST;
    fine = 255;
  }
  const rate = bus.read32(r[0] + 4, Access.NonSequential) >>> 0;
  const low = speed(key);
  const between = highWord(speed(key + 1) - low, fine * 2 ** 24);
  r[0] = highWord(rate, low + between);
  return wait(cpu, 70 - FETCH); // an estimate / 推定
}
