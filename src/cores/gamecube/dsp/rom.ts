/**
 * What the DSP's ROM does. Its contents are Nintendo's, so they aren't here.
 * Instead, each routine that sound programs call is done by a function with the same
 * effect.
 *
 * There are two kinds. Some load the next program: that is what the ROM is for. The
 * others mix sound. They are in the ROM only because every program needs them, and
 * there is more room than in the RAM. All of them add 32 samples to a "bus", where
 * the sums have 32 bits:
 *
 *   ar0  samples of 16 bits
 *   ar1  the volume, 8000 is 1; and what to add to it with each sample
 *   ar2  the bus
 *   ar3  where to put the result. Routines with changing volumes put it back into the
 *        bus, and use ar3 for a list of the volumes, which isn't made here.
 *
 * Those for two at once add samples from ix0 to the bus at ix1, too, with the second
 * pair of volumes. Afterwards, ax0.l and ax1.h have the last value that was
 * added to each.
 *
 * DSP の ROM の動作。内容は任天堂のものなので、ここには含まれない。代わりに、
 * サウンドプログラムが呼び出すルーチンのそれぞれに、同じ働きをする関数を用意して
 * いる。
 *
 * ルーチンは 2 種類ある。1 つは次のプログラムを読み込むもので、ROM は本来そのために
 * ある。もう 1 つは音を混ぜるもの。どのプログラムにも必要で、RAM より ROM のほうが
 * 場所に余裕があるので、ここに入っている。どれも、32 サンプルを「バス」に足す。バス
 * の値は 32 ビット。
 *
 *   ar0  16 ビットのサンプル
 *   ar1  音量（8000 が 1）と、1 サンプルごとに音量に足す値
 *   ar2  バス
 *   ar3  結果を書き込む場所。音量が変わるルーチンは、結果をバスに書き戻し、ar3 は
 *        音量の一覧を置くのに使う。ここでは、その一覧は作らない。
 *
 * 2 つを同時に扱うものは、ix0 のサンプルを、2 組目の音量で、ix1 のバスにも足す。
 * 終わると、ax0.l と ax1.h に、それぞれ最後に足した値が入っている。
 */

import type { DspInterpreter } from "./interpreter";
import { R } from "./state";

/** Entries: a program jumps to one of these addresses, or calls it.
 *  入り口。プログラムは、これらのアドレスにジャンプするか、呼び出す。 */
export const enum Entry {
  Start = 0x8000, //       ask the main processor for a program / メインプロセッサにプログラムを要求する
  Load = 0x80b5, //        copy a program, and start it / プログラムをコピーして起動する
  MixTwo = 0x80e7, Mix = 0x81f9, //         with fixed volumes / 音量は一定
  MixTwoRamps = 0x8282, MixRamp = 0x845d, // with changing ones / 音量が変わる
}
const SAMPLES = 32;

const clamp16 = (v: number): number => (v > 32767 ? 32767 : v < -32768 ? -32768 : v);

/** Add a voice to a bus. Returns the last value. / ボイスをバスに足し、最後の値を返す。 */
function mix(data: Uint16Array, from: number, volumeAt: number, bus: number, to: number, ramp: boolean): number {
  let volume = data[volumeAt];
  const change = ramp ? data[volumeAt + 1] : 0;
  let v = 0;
  for (let i = 0; i < SAMPLES; i++) {
    v = (((data[from + i] << 16) >> 16) * volume) >> 15;
    const sum = ((data[bus + 2 * i] << 16) | data[bus + 2 * i + 1]) + v;
    data[to + 2 * i] = sum >> 16;
    data[to + 2 * i + 1] = sum;
    volume = (volume + change) & 0xffff;
  }
  if (ramp) data[volumeAt] = volume;
  return clamp16(v);
}

/** Do a mixing routine, and return from it. Returns the cycles that it takes,
 *  or 0 if `entry` isn't one.
 *  音を混ぜるルーチンを実行し、呼び出し元に戻る。かかるサイクル数を返す。`entry` が
 *  そのルーチンでなければ 0。 */
export function mixing(dsp: DspInterpreter, entry: number): number {
  const { data, r } = dsp;
  const two = entry === Entry.MixTwo || entry === Entry.MixTwoRamps;
  const ramp = entry === Entry.MixTwoRamps || entry === Entry.MixRamp;
  if (!two && !ramp && entry !== Entry.Mix) return 0;
  r[R.AxL] = mix(data, r[R.Ar], r[R.Ar + 1], r[R.Ar + 2], r[ramp ? R.Ar + 2 : R.Ar + 3], ramp);
  if (two) r[R.AxH + 1] = mix(data, r[R.Ix], r[R.Ar + 1] + 2, r[R.Ix + 1], r[R.Ix + 1], ramp);
  dsp.pc = dsp.pop(R.Calls);
  return (two ? 2 : 1) * (ramp ? 6 : 4) * SAMPLES;
}
