/**
 * The Audio Processing Unit. It isn't a chip of its own: it sits in the 2A03,
 * next to the CPU.
 *
 * Five channels (two pulses, triangle, noise, and the DMC, which plays samples)
 * are controlled by a "frame counter": a divider that ticks about 240 times a
 * second and clocks the envelope, sweep and length units of the channels. The
 * frame counter can also raise an IRQ at the end of its 4-step sequence.
 * Several of blargg's CPU tests use that IRQ to measure time.
 *
 * == Timing ==
 *
 * step() runs once per CPU cycle, called by the Bus. The positions below are in
 * CPU cycles. NESDev gives them in "APU cycles" (CPU/2) with offsets of half a
 * cycle; doubled, they are all whole numbers.
 *
 * NTSC 4-step sequence (mode 0), as counted by seqCycle. The values are
 * calibrated to the cycle against blargg's 4-jitter, 5-len_timing and
 * 6-irq_flag_timing:
 *
 *   7458  quarter clock (envelopes + triangle's linear counter)
 *   14914 quarter + half clock (also length counters + sweeps)
 *   22372 quarter clock
 *   29829 frame IRQ assert #1 (if not inhibited)
 *   29830 quarter + half clock + IRQ assert #2 + wrap (period = 29830)
 *   +1    IRQ assert #3, in the first cycle after the wrap
 *
 * 5-step sequence (mode 1): quarter clocks at 7458, 14914, 22372 and 37282,
 * half clocks at 14914 and 37282, no IRQ, period 37282.
 *
 * == Mixing ==
 *
 * The DACs are nonlinear: the channels load each other, so a pulse at level 15
 * gets quieter as the other channels get louder. We use NESDev's lookup
 * formulas, which are based on measurements. The 1.79 MHz output of the mixer
 * is then reduced to the host's sample rate with a box filter, followed by
 * approximations of the console's output filters (90 Hz and 440 Hz high-pass,
 * 14 kHz low-pass).
 *
 * Reference: https://www.nesdev.org/wiki/APU_Frame_Counter, /wiki/APU_Mixer
 *
 * APU（Audio Processing Unit）。独立したチップではなく、CPU と同じ 2A03 の中に
 * ある音声回路。
 *
 * 5 つのチャンネル（矩形波×2、三角波、ノイズ、サンプルを再生する DMC）を
 * 「フレームカウンタ」（frame counter）が制御する。1 秒に約 240 回動く分周器
 * で、各チャンネルのエンベロープ、スイープ、長さカウンタにクロックを送る。4
 * ステップの周期の最後に IRQ を起こすこともでき、blargg の CPU テストのいくつか
 * は、この IRQ で時間を測っている。
 *
 * == タイミング ==
 *
 * step()は、CPU の 1 サイクルごとに Bus から呼ばれる。以下の位置は CPU サイクル
 * 単位。NESDev の資料は「APU サイクル」（CPU/2）単位で、半サイクルの端数が
 * 付く。2 倍にすると、すべて整数になる。
 *
 * NTSC の 4 ステップ動作（モード 0）を seqCycle の値で示す。値は、blargg の
 * 4-jitter、5-len_timing、6-irq_flag_timing に 1 サイクル単位で合わせてある。
 *
 *   7458  1/4 フレームのクロック（エンベロープと、三角波の線形カウンタ）
 *   14914 1/4 と 1/2 フレームのクロック（長さカウンタとスイープも動く）
 *   22372 1/4 フレームのクロック
 *   29829 フレーム IRQ のアサート 1 回目（禁止されていなければ）
 *   29830 1/4 と 1/2 フレームのクロック、IRQ のアサート 2 回目、折り返し
 *         （周期 = 29830）
 *   +1    折り返した次のサイクルで、IRQ のアサート 3 回目
 *
 * 5 ステップ動作（モード 1）: 1/4 フレームのクロックは 7458、14914、22372、
 * 37282、1/2 フレームのクロックは 14914 と 37282。IRQ はなく、周期は 37282。
 *
 * == ミキシング ==
 *
 * DAC は非線形で、チャンネルどうしが互いに影響する。例えば、レベル 15 の矩形波
 * は、ほかのチャンネルの音が大きくなるほど小さくなる。計算には、実測に基づく
 * NESDev の式を参照表にして使う。ミキサーの 1.79 MHz の出力は、ボックスフィルタ
 * でホストのサンプリング周波数まで間引き、その後、本体の出力フィルタを近似した
 * もの（90 Hz と 440 Hz のハイパス、14 kHz のローパス）を通す。
 *
 * 参考: https://www.nesdev.org/wiki/APU_Frame_Counter、/wiki/APU_Mixer
 */

import type { StateReader, StateWriter, Serializable } from "../../shared/serialize";
import { Dmc, Noise, Pulse, Triangle } from "./channels";

const CPU_HZ = 1789773;

/** Nonlinear mixer lookups (see header).
 *  非線形ミキサーの参照表（ファイル冒頭の説明を参照）。 */
const PULSE_TABLE = (() => {
  const t = new Float32Array(31);
  for (let i = 1; i < 31; i++) t[i] = 95.52 / (8128 / i + 100);
  return t;
})();

const TND_TABLE = (() => {
  const t = new Float32Array(203);
  for (let i = 1; i < 203; i++) t[i] = 163.67 / (24329 / i + 100);
  return t;
})();

export class Apu implements Serializable {
  readonly pulse1 = new Pulse(true);
  readonly pulse2 = new Pulse(false);
  readonly triangle = new Triangle();
  readonly noise = new Noise();
  readonly dmc = new Dmc();

  /** CPU cycles since the current frame-counter sequence began.
   *  フレームカウンタの今の周期が始まってからの CPU サイクル数。 */
  private seqCycle = 0;
  /** Mode 1 = 5-step (set via $4017 bit 7).
   *  モード 1 = 5 ステップ動作（$4017 のビット 7 で設定）。 */
  private fiveStep = false;
  /** $4017 bit 6: holds the frame IRQ line low and clears the flag.
   *  $4017 のビット 6: フレーム IRQ の線がアサートされないようにし、フラグも
   *  消す。 */
  private irqInhibit = false;
  private frameIrqFlag = false;

  /**
   * A write to $4017 doesn't take effect immediately. The divider is reset 3
   * cycles later if the write hits an odd CPU cycle and 4 cycles later if it
   * hits an even one, so that the reset always falls on the same half of an APU
   * cycle. This is the "jitter" that blargg's 4-jitter measures, and the delays
   * are calibrated against that test.
   *
   * $4017 への書き込みは、すぐには効かない。分周器がリセットされるのは、
   * 書き込みが CPU の奇数サイクルに当たると 3 サイクル後、偶数サイクルに当たる
   * と 4 サイクル後。こうして、リセットはいつも APU サイクルの同じ側の半分に
   * 来る。blargg の 4-jitter が測る「ジッタ」がこれで、遅れの値はそのテストに
   * 合わせて決めた。
   */
  private resetDelay = 0;
  private pendingMode = 0;
  /** The frame IRQ's trailing assert, carried across the wrap.
   *  フレーム IRQ の最後のアサート。周期の折り返しをまたいで、次のサイクルに
   *  持ち越す。 */
  private wrapIrqPending = false;
  /** A $4015 read happened; clear the frame IRQ flag at the next get.
   *  $4015 が読まれた。次の get サイクルでフレーム IRQ のフラグを消す。 */
  private frameIrqClearPending = false;

  /** Parity for the $4017 delay and DMA alignment, maintained by Bus.
   *  サイクルの偶奇。$4017 の遅れと DMA の位置合わせに使う。Bus が更新する。 */
  cycleParityOdd = false;

  /** The last value written to $4017. A RESET writes it to the frame counter
   *  again, whereas power-on acts like a write of $00. See
   *  apu_reset/4017_written.
   *  $4017 に最後に書かれた値。リセットすると、この値がフレームカウンタに
   *  もう一度書き込まれる。電源投入時は、$00 を書いたのと同じ動作になる。
   *  apu_reset/4017_written を参照。 */
  private last4017 = 0;

  /** Pulses/noise tick at APU rate = every other CPU cycle.
   *  矩形波とノイズは APU の速さ、つまり CPU の 2 サイクルに 1 回動く。 */
  private apuCycleToggle = false;

  // ---- sample generation / サンプルの生成 ------------------------------------
  private sampleRate = 48000;
  private cyclesPerSample = CPU_HZ / 48000;
  private sampleClock = 0;
  private boxAcc = 0;
  private boxN = 0;
  // State of the output filters (roughly the NES's analog circuit).
  // 出力フィルタの状態（NES のアナログ回路を近似したもの）。
  private hp90 = { prevIn: 0, prevOut: 0 };
  private hp440 = { prevIn: 0, prevOut: 0 };
  private lp14k = 0;
  /** Produced samples, drained by the frontend each frame.
   *  生成したサンプル。フロントエンドがフレームごとに取り出す。 */
  private samples = new Float32Array(16384);
  private sampleWrite = 0;

  setSampleRate(hz: number): void {
    this.sampleRate = hz;
    this.cyclesPerSample = CPU_HZ / hz;
  }

  // ---- per-CPU-cycle tick / CPU サイクルごとの処理 -----------------------------

  step(): void {
    // A $4015 read doesn't clear the frame IRQ flag immediately. The clear
    // takes effect at the APU's next put→get transition, that is, when the next
    // get (even) cycle begins. After a read on a get cycle, the flag therefore
    // stays visible for one more cycle. (AccuracyCoin's "Frame Counter IRQ" 6/7
    // check this by reading $4015 on consecutive cycles, with the help of DMC
    // DMA stalls.) This comes before the sequencer below, so that an assert in
    // the same cycle wins over the clear.
    // $4015 を読んでも、フレーム IRQ のフラグはすぐには消えない。消えるのは、
    // APU が次に put から get へ移るとき、つまり次の get（偶数）サイクルの
    // 始まり。そのため、get サイクルで読むと、フラグはもう 1 サイクルの間見えて
    // いる。（AccuracyCoin の"Frame Counter IRQ" 6/7 は、DMC DMA による停止を
    // 利用して $4015 を連続したサイクルで読み、これを確かめる。）下のシーケンサ
    // より先に処理するのは、同じサイクルにアサートがあれば、そちらを優先する
    // ため。
    if (this.frameIrqClearPending && !this.cycleParityOdd) {
      this.frameIrqFlag = false;
      this.frameIrqClearPending = false;
    }
    this.dmc.tickDma();

    if (this.resetDelay > 0 && --this.resetDelay === 0) {
      this.fiveStep = (this.pendingMode & 0x80) !== 0;
      this.seqCycle = 0;
      if (this.fiveStep) {
        // Entering 5-step mode clocks quarter+half units immediately.
        // 5 ステップ動作に入ると、1/4 と 1/2 フレームのクロックがすぐに出る。
        this.clockQuarter();
        this.clockHalf();
      }
    }

    this.seqCycle++;
    if (!this.fiveStep) {
      switch (this.seqCycle) {
        case 1:
          // The end of the IRQ window: the third assert in a row comes in the
          // cycle after the wrap (on hardware, position 14915 of the APU
          // sequence is position 0 of the next pass). This is where the inhibit
          // bit matters for the flag. If it is set, the 2-cycle pulse ends and
          // the flag goes back to 0 instead of staying set.
          // IRQ が出る期間の終わり。3 回目のアサートは、折り返した次のサイクル
          // に来る（実機では、APU のシーケンスの位置 14915 が次の周期の位置 0
          // にあたる）。禁止ビットがフラグに効くのはここ。禁止されていれば、2
          // サイクルのパルスはここで終わり、フラグは立ったままにならずに 0 に
          // 戻る。
          if (this.wrapIrqPending) {
            if (this.irqInhibit) this.frameIrqFlag = false;
            else this.frameIrqFlag = true;
          }
          this.wrapIrqPending = false;
          break;
        case 7458:
          this.clockQuarter();
          break;
        case 14914:
          this.clockQuarter();
          this.clockHalf();
          break;
        case 22372:
          this.clockQuarter();
          break;
        case 29829:
          // In the first two cycles of the IRQ window the sequencer sets the
          // flag regardless of the inhibit bit. Even when interrupts are
          // suppressed, this 2-cycle pulse is real and can be seen in $4015
          // (AccuracyCoin "Frame Counter IRQ" I-L). Only the last assert makes
          // the flag stay set, and the inhibit bit only blocks the IRQ line
          // (see irqAsserted).
          // IRQ が出る期間の最初の 2 サイクルでは、禁止ビットに関係なく、
          // シーケンサがフラグを立てる。割り込みが禁止されていても、この 2
          // サイクルのパルスは実際に出ていて、$4015 で見える（AccuracyCoin の
          // "Frame Counter IRQ" I〜L）。フラグを立ったままにするのは最後の
          // アサートだけで、禁止ビットが止めるのは IRQ 線だけ（irqAsserted を
          // 参照）。
          this.frameIrqFlag = true;
          break;
        case 29830:
          // Final step: quarter+half clocks, the IRQ's second assert,
          // and the sequence wraps on this same cycle (period 29830).
          // 最後のステップ: 1/4 と 1/2 フレームのクロックと、IRQ の 2 回目の
          // アサート。周期もこのサイクルで折り返す（周期 29830）。
          this.clockQuarter();
          this.clockHalf();
          this.frameIrqFlag = true;
          this.wrapIrqPending = true;
          this.seqCycle = 0;
          break;
      }
    } else {
      switch (this.seqCycle) {
        case 7458:
        case 22372:
          this.clockQuarter();
          break;
        case 14914:
          this.clockQuarter();
          this.clockHalf();
          break;
        case 37282:
          // 5-step: no IRQ, and a longer last step. The wrap happens in the
          // same cycle as the last clocks.
          // 5 ステップ動作: IRQ はなく、最後のステップが長い。折り返しは最後の
          // クロックと同じサイクル。
          this.clockQuarter();
          this.clockHalf();
          this.seqCycle = 0;
          break;
      }
    }

    // Channel timers. The triangle's runs at the CPU rate, the others at CPU/2.
    // The DMC's runs on the get (even) half of the grid, and that is why its
    // reload DMAs halt the CPU on put cycles.
    // 各チャンネルのタイマー。三角波は CPU と同じ速さ、ほかは CPU/2 で動く。DMC
    // のタイマーが動くのは get（偶数）サイクルの側で、そのため、DMC のリロード
    // DMA は put サイクルで CPU を停止させる。
    this.triangle.clockTimer();
    if (!this.cycleParityOdd) this.dmc.clockTimer();
    this.apuCycleToggle = !this.apuCycleToggle;
    if (this.apuCycleToggle) {
      this.pulse1.clockTimer();
      this.pulse2.clockTimer();
      this.noise.clockTimer();
    }

    this.generateSample();
  }

  private clockQuarter(): void {
    this.pulse1.clockQuarter();
    this.pulse2.clockQuarter();
    this.triangle.clockQuarter();
    this.noise.clockQuarter();
  }

  private clockHalf(): void {
    this.pulse1.clockHalf();
    this.pulse2.clockHalf();
    this.triangle.clockHalf();
    this.noise.clockHalf();
  }

  // ---- mixing & decimation / ミキシングと間引き ---------------------------------

  private generateSample(): void {
    const p = PULSE_TABLE[this.pulse1.output() + this.pulse2.output()];
    const tnd =
      TND_TABLE[
        3 * this.triangle.output() + 2 * this.noise.output() + this.dmc.output()
      ];
    this.boxAcc += p + tnd;
    this.boxN++;

    if (++this.sampleClock < this.cyclesPerSample) return;
    this.sampleClock -= this.cyclesPerSample;

    // Box-filtered mean of the cycles inside this output sample.
    // この出力サンプルに入るサイクルの平均（ボックスフィルタ）。
    let s = this.boxAcc / this.boxN;
    this.boxAcc = 0;
    this.boxN = 0;

    // First-order approximations of the console's output network.
    // 本体の出力回路を 1 次フィルタで近似する。
    const dt = 1 / this.sampleRate;
    const hp = (f: { prevIn: number; prevOut: number }, rc: number) => {
      const a = rc / (rc + dt);
      const out = a * (f.prevOut + s - f.prevIn);
      f.prevIn = s;
      f.prevOut = out;
      s = out;
    };
    hp(this.hp90, 1 / (2 * Math.PI * 90));
    hp(this.hp440, 1 / (2 * Math.PI * 440));
    const bLp = dt / (dt + 1 / (2 * Math.PI * 14000));
    this.lp14k += bLp * (s - this.lp14k);
    s = this.lp14k;

    if (this.sampleWrite < this.samples.length) {
      this.samples[this.sampleWrite++] = s;
    }
  }

  /** Frontend drain: copies pending samples out, returns the count.
   *  フロントエンド用: たまったサンプルをコピーし、その数を返す。 */
  drainSamples(out: Float32Array): number {
    const n = Math.min(this.sampleWrite, out.length);
    out.set(this.samples.subarray(0, n));
    // Whatever doesn't fit into `out` is dropped. That only happens when the
    // frontend stalls for far longer than the buffer lasts (~340 ms).
    // `out` に入りきらない分は捨てる。これが起きるのは、フロントエンドが
    // バッファの長さ（約 340 ms）よりずっと長く止まったときだけ。
    this.sampleWrite = 0;
    return n;
  }

  // ---- CPU-visible registers / CPU から見えるレジスタ ------------------------------

  /** Read of $4015: whether each channel's length counter is still running, and
   *  the IRQ flags. Reading clears the frame IRQ flag, but not the DMC IRQ
   *  flag. The clear waits for the next get cycle; see step().
   *  $4015 の読み込み: 各チャンネルの長さカウンタがまだ動いているかどうかと、
   *  IRQ フラグ。読むとフレーム IRQ のフラグは消えるが、DMC の IRQ フラグは消え
   *  ない。実際に消えるのは次の get サイクル。step()を参照。 */
  readStatus(): number {
    const v = this.peekStatus();
    this.frameIrqClearPending = true;
    return v;
  }

  /** Side-effect-free $4015 view for tracing/debuggers.
   *  副作用なしで $4015 の値を見る。トレースとデバッガ用。 */
  peekStatus(): number {
    return (
      (this.dmc.irqFlag ? 0x80 : 0) |
      (this.frameIrqFlag ? 0x40 : 0) |
      (this.dmc.bytesRemaining > 0 ? 0x10 : 0) |
      (this.noise.lengthCounter > 0 ? 0x08 : 0) |
      (this.triangle.lengthCounter > 0 ? 0x04 : 0) |
      (this.pulse2.lengthCounter > 0 ? 0x02 : 0) |
      (this.pulse1.lengthCounter > 0 ? 0x01 : 0)
    );
  }

  write(addr: number, value: number): void {
    switch (addr & 0x1f) {
      case 0x00: case 0x01: case 0x02: case 0x03:
        this.pulse1.write(addr & 3, value);
        break;
      case 0x04: case 0x05: case 0x06: case 0x07:
        this.pulse2.write(addr & 3, value);
        break;
      case 0x08: case 0x09: case 0x0a: case 0x0b:
        this.triangle.write(addr & 3, value);
        break;
      case 0x0c: case 0x0d: case 0x0e: case 0x0f:
        this.noise.write(addr & 3, value);
        break;
      case 0x10: case 0x11: case 0x12: case 0x13:
        this.dmc.write(addr & 3, value);
        break;
      case 0x15:
        this.pulse1.setEnabled((value & 0x01) !== 0);
        this.pulse2.setEnabled((value & 0x02) !== 0);
        this.triangle.setEnabled((value & 0x04) !== 0);
        this.noise.setEnabled((value & 0x08) !== 0);
        this.dmc.setEnabled((value & 0x10) !== 0, this.cycleParityOdd);
        break;
      case 0x17:
        this.last4017 = value;
        this.pendingMode = value;
        this.irqInhibit = (value & 0x40) !== 0;
        if (this.irqInhibit) this.frameIrqFlag = false;
        // 3 cycles on odd ("put") cycles, 4 on even ones ("get"). The write
        // arrives in the middle of a cycle, and the hardware aligns it to the
        // APU's 2-cycle grid.
        // 奇数（「put」）サイクルでは 3 サイクル、偶数（「get」）サイクルでは 4
        // サイクル。書き込みはサイクルの途中で届き、ハードウェアの内部で APU の
        // 2 サイクル単位の区切りにそろえられる。
        this.resetDelay = this.cycleParityOdd ? 3 : 4;
        break;
    }
  }

  /** Soft reset: silences everything. The frame counter behaves as if the last
   *  $4017 value were written again (power-on acts like $00).
   *  ソフトリセット: すべての音を止める。フレームカウンタは、最後の $4017 の値
   *  をもう一度書いたのと同じ動作をする（電源投入時は $00 を書いたのと同じ）。 */
  reset(): void {
    this.write(0x4015, 0);
    this.frameIrqFlag = false;
    this.write(0x4017, this.last4017);
  }

  /** Level of the 2A03's internal IRQ sources (frame + DMC). The frame
   *  flag's forced 2-cycle pulse never reaches the IRQ level detector
   *  while inhibited.
   *  2A03 内部の IRQ 要因（フレームカウンタと DMC）のレベル。IRQ が禁止されて
   *  いる間、フレームフラグが強制的に立つ 2 サイクルのパルスは、IRQ のレベル
   *  検出には届かない。 */
  irqAsserted(): boolean {
    return (this.frameIrqFlag && !this.irqInhibit) || this.dmc.irqFlag;
  }

  // ---- savestate / ステートセーブ -----------------------------------------------

  saveState(w: StateWriter): void {
    w.i32(this.seqCycle);
    w.bool(this.fiveStep);
    w.bool(this.irqInhibit);
    w.bool(this.frameIrqFlag);
    w.u8(this.resetDelay);
    w.u8(this.pendingMode);
    w.u8(this.last4017);
    w.bool(this.wrapIrqPending);
    w.bool(this.frameIrqClearPending);
    w.bool(this.cycleParityOdd);
    w.bool(this.apuCycleToggle);
    this.pulse1.save(w);
    this.pulse2.save(w);
    this.triangle.save(w);
    this.noise.save(w);
    this.dmc.save(w);
    // The sampler's state is left out on purpose. It serves the host and isn't
    // part of the machine, so after loading a state the average starts out
    // empty.
    // サンプル生成の途中の値は、わざと保存しない。ホストのためのもので、ゲーム
    // 機の状態ではないため。ステートを読み込んだ後は、平均の計算を空から
    // 始める。
  }

  loadState(r: StateReader): void {
    this.seqCycle = r.i32();
    this.fiveStep = r.bool();
    this.irqInhibit = r.bool();
    this.frameIrqFlag = r.bool();
    this.resetDelay = r.u8();
    this.pendingMode = r.u8();
    this.last4017 = r.u8();
    this.wrapIrqPending = r.bool();
    this.frameIrqClearPending = r.bool();
    this.cycleParityOdd = r.bool();
    this.apuCycleToggle = r.bool();
    this.pulse1.load(r);
    this.pulse2.load(r);
    this.triangle.load(r);
    this.noise.load(r);
    this.dmc.load(r);
    this.sampleWrite = 0;
    this.boxAcc = 0;
    this.boxN = 0;
  }
}
