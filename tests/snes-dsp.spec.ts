/**
 * Unit tests for the S-DSP: only an SDsp and 64 KiB of RAM, without a ROM or
 * the SPC700.
 *
 * The DSP is the one part of the SNES without test vectors from elsewhere
 * (SingleStepTests covers both CPUs, PeterLemon the system). So the behavior
 * that is easy to get wrong is tested here directly:
 *
 * - PITCH: 0x1000 plays the source at 32 kHz, with the exact period. The BRR
 *   decoder has to give the interpolator 4 samples for each 0x4000 that the
 *   pitch counter advances. If it decodes a whole half-block (8) each time,
 *   every game sounds one octave too high.
 * - ECHO FIR: all 8 taps, $0F..$7F, where FIR7 weights the newest sample. Games
 *   spread the filter's energy over the taps (ALTTP's tap 0 has ~9%), so an
 *   echo that only uses the first tap can hardly be heard.
 *
 * S-DSP の単体テスト。SDsp と 64 KiB の RAM だけを使い、ROM も SPC700 も使わ
 * ない。
 *
 * SNES（スーパーファミコン）の部品のうち、外部のテストベクタがないのは DSP だけ
 * （SingleStepTests は 2 つの CPU を、PeterLemon はシステム全体を調べる）。
 * そこで、間違えやすい動作をここで直接確かめる。
 *
 * - PITCH（音程）: 0x1000 なら音源を 32 kHz で再生し、周期も正確でなければなら
 *   ない。BRR デコーダは、ピッチカウンタが 0x4000 進むごとに、補間の処理へ 4
 *   サンプルを渡す。1 回に半ブロック（8 サンプル）をまとめてデコードすると、
 *   どのゲームの音も 1 オクターブ高くなる。
 * - ECHO FIR（エコーのフィルタ）: $0F..$7F の 8 タップすべてを使い、FIR7 が最新
 *   のサンプルに掛かる。ゲームはフィルタのエネルギーを各タップに分散させる
 *   （神々のトライフォースのタップ 0 は約 9%）。そのため、最初のタップしか使わ
 *   ないエコーはほとんど聞こえない。
 */

import { describe, expect, it } from "vitest";
import { SDsp } from "../src/cores/snes/apu/dsp";

/** A DSP wired like a game would: master volume up, echo silent.
 *  ゲームが使うときと同じ設定の DSP。全体の音量は上げ、エコーは鳴らさない。 */
function makeDsp(ram: Uint8Array): SDsp {
  const dsp = new SDsp(ram);
  dsp.write(0x6c, 0x20); // FLG: clear reset/mute, echo writes off
                         // FLG: リセットとミュートを解除、エコーの書き込みはオフ
  dsp.write(0x0c, 0x7f); // MVOLL
  dsp.write(0x1c, 0x7f); // MVOLR
  return dsp;
}

describe("S-DSP BRR pitch", () => {
  it("a 16-sample loop at pitch $1000 plays with a 16-sample period", () => {
    const ram = new Uint8Array(0x10000);

    // Sample directory at $1000 (DIR=$10), source 0: start=loop=$2000.
    // サンプルの一覧（ディレクトリ）は $1000 にある（DIR=$10）。音源 0: 開始=
    // ループ=$2000。
    ram[0x1000] = 0x00;
    ram[0x1001] = 0x20;
    ram[0x1002] = 0x00;
    ram[0x1003] = 0x20;

    // One BRR block at $2000: shift 12, filter 0, loop+end. It makes a clean
    // ±14336 square wave (8 samples up, 8 down, so one cycle per block).
    // $2000 の BRR ブロック 1 つ。シフト 12、フィルタ 0、ループと終わりの印
    // つき。±14336 のきれいな矩形波になる（8 サンプルが上、8 サンプルが下で、1
    // ブロックが 1 周期）。
    ram[0x2000] = 0xc3;
    for (let i = 0; i < 4; i++) ram[0x2001 + i] = 0x77; // nibble 7 → +14336 / ニブル 7 → +14336
    for (let i = 0; i < 4; i++) ram[0x2005 + i] = 0x99; // nibble 9 → -14336 / ニブル 9 → -14336

    const dsp = makeDsp(ram);
    dsp.write(0x5d, 0x10); // DIR
    dsp.write(0x00, 0x7f); // voice 0 VOLL / ボイス 0 の左音量
    dsp.write(0x01, 0x7f); // VOLR / 右音量
    dsp.write(0x02, 0x00); // PITCHL
    dsp.write(0x03, 0x10); // PITCHH → $1000 = 32 kHz
    dsp.write(0x04, 0x00); // SRCN
    dsp.write(0x05, 0x00); // ADSR1: GAIN mode / ADSR1: GAIN モード
    dsp.write(0x07, 0x7f); // GAIN: direct, env pinned near max / GAIN: 直接指定、エンベロープは最大近くで一定
    dsp.write(0x4c, 0x01); // KON voice 0 / ボイス 0 を KON

    for (let i = 0; i < 800; i++) dsp.sample();

    // Steady-state window: 480 L-channel samples well past key-on.
    // キーオンから十分たって安定した部分の、左チャンネル 480 サンプル。
    const left: number[] = [];
    for (let k = 200; k < 680; k++) left.push(dsp.out[k * 2]);

    let crossings = 0;
    let peak = 0;
    for (let i = 1; i < left.length; i++) {
      if (left[i - 1] < 0 && left[i] >= 0) crossings++;
      peak = Math.max(peak, Math.abs(left[i]));
    }

    // 480 samples / period 16 = 30 cycles. One octave too high would give 60.
    // 480 サンプル / 周期 16 = 30 周期。1 オクターブ高ければ 60 になる。
    expect(crossings).toBeGreaterThanOrEqual(28);
    expect(crossings).toBeLessThanOrEqual(32);
    expect(peak).toBeGreaterThan(0.3); // and it's actually audible / 実際に聞こえる大きさでもある
  });
});

describe("S-DSP BRR shift", () => {
  /** Output of a looping block with this header shift and these bytes.
   *  ヘッダのシフトと中身のバイト列を指定して、ループするブロックを鳴らした
   *  出力。 */
  function play(shift: number, bytes: number[]): number[] {
    const ram = new Uint8Array(0x10000);
    ram.set([0x00, 0x20, 0x00, 0x20], 0x1000); // directory: start = loop = $2000
                                               // ディレクトリ: 開始 = ループ = $2000
    ram[0x2000] = (shift << 4) | 0x03; // filter 0, loop + end / フィルタ 0、ループ + 終わり
    ram.set(bytes, 0x2001);
    const dsp = makeDsp(ram);
    dsp.write(0x5d, 0x10); // DIR
    dsp.write(0x00, 0x7f); // VOLL
    dsp.write(0x03, 0x10); // pitch $1000 / 音程 $1000
    dsp.write(0x07, 0x7f); // GAIN: direct, maximum / GAIN: 直接指定、最大
    dsp.write(0x4c, 0x01); // KON voice 0 / ボイス 0 を KON
    for (let i = 0; i < 200; i++) dsp.sample();
    return Array.from({ length: 200 }, (_, i) => dsp.out[i * 2]);
  }

  // fullsnes: "When shift=13..15, decoding works as if shift=12 and
  // nibble=(nibble SAR 3)", which leaves 0 or -1.
  // fullsnes: 「シフトが 13..15 のときは、シフトが 12 で、ニブルが（ニブル SAR
  // 3）であるかのようにデコードされる」。残るのは 0 か -1 になる。
  it.each([13, 14, 15])("invalid shift %i keeps only the sign, at shift 12", (shift) => {
    const loud = play(shift, [0x88, 0x88, 0x88, 0x88, 0x77, 0x77, 0x77, 0x77]);
    const spec = play(12, [0xff, 0xff, 0xff, 0xff, 0x00, 0x00, 0x00, 0x00]);
    expect(Math.min(...spec)).toBeLessThan(-0.05); // there is something to hear / 聞こえる音がある
    expect(loud).toEqual(spec);
  });
});

describe("S-DSP echo FIR", () => {
  /** Echo region at $4000 (EDL=1: 2 KiB) holding a single L/R impulse
   *  of +$4000 in the first frame; echo writes disabled so it stays.
   *  $4000 のエコー領域（EDL=1: 2 KiB）。最初のフレームに、左右とも +$4000 の
   *  インパルスが 1 つだけ入っている。エコーの書き込みを止めてあるので、消えず
   *  に残る。 */
  function impulseDsp(): SDsp {
    const ram = new Uint8Array(0x10000);
    ram[0x4000] = 0x00;
    ram[0x4001] = 0x40;
    ram[0x4002] = 0x00;
    ram[0x4003] = 0x40;
    const dsp = new SDsp(ram);
    dsp.write(0x6c, 0x20); // FLG: echo writes off, not muted / FLG: エコーの書き込みはオフ、ミュートなし
    dsp.write(0x6d, 0x40); // ESA → $4000
    dsp.write(0x7d, 0x01); // EDL = 2 KiB
    dsp.write(0x2c, 0x7f); // EVOLL
    dsp.write(0x3c, 0x7f); // EVOLR
    // MVOL stays 0: the only path to the output is the echo unit.
    // MVOL は 0 のままなので、出力に届くのはエコーの音だけ。
    return dsp;
  }

  it("FIR7 weights the newest delay-line sample", () => {
    const dsp = impulseDsp();
    dsp.write(0x7f, 0x40); // FIR7 = 0.5
    dsp.sample();
    // impulse 16384 → halved 8192 → ×64>>6 = 8192 → ×127>>7 ≈ 8128
    // インパルス 16384 → 半分にして 8192 → ×64>>6 = 8192 → ×127>>7 ≈ 8128
    expect(dsp.out[0]).toBeGreaterThan(0.2);
    expect(dsp.out[1]).toBeGreaterThan(0.2);
  });

  it("FIR0 weights the sample from 7 ticks ago", () => {
    const dsp = impulseDsp();
    dsp.write(0x0f, 0x40); // FIR0 = 0.5
    for (let i = 0; i < 8; i++) dsp.sample();
    for (let k = 0; k < 7; k++) {
      expect(Math.abs(dsp.out[k * 2])).toBeLessThan(1e-4);
    }
    expect(dsp.out[7 * 2]).toBeGreaterThan(0.2);
  });

  it("an all-zero FIR program silences the echo entirely", () => {
    const dsp = impulseDsp(); // EVOL max, impulse present, no coefficients
                              // EVOL は最大で、インパルスもあるが、係数がない
    for (let i = 0; i < 8; i++) dsp.sample();
    for (let k = 0; k < 8; k++) {
      expect(Math.abs(dsp.out[k * 2])).toBeLessThan(1e-4);
    }
  });
});
