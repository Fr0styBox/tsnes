/**
 * The page's side of the sound output. It owns the AudioContext, feeds the
 * worklet and reports how much sound is buffered. The main loop paces itself by
 * that number: the speed at which the sound hardware uses up samples is the
 * clock that emulation follows, and the picture follows along.
 *
 * In a cross-origin isolated page (our dev and preview servers send the
 * COOP/COEP headers for that), sound goes through a ring in a
 * SharedArrayBuffer. The fill level is then known to the sample, and no
 * messages are needed. Elsewhere we transfer Float32Array chunks with
 * postMessage and estimate the fill level from AudioContext.currentTime.
 *
 * 音声出力のうち、ページ側の部分。AudioContext を持ち、AudioWorklet に音を
 * 渡し、バッファにたまっている音の量を報告する。メインループはこの量を見て速度
 * を調整する。つまり、音声ハードウェアがサンプルを消費する速さが
 * エミュレーションの基準の時計になり、映像はそれに合わせて進む。
 *
 * クロスオリジン分離されたページ（開発用とプレビュー用のサーバーは、そのための
 * COOP/COEP ヘッダを送る）では、SharedArrayBuffer に置いたリングバッファで音を
 * 渡す。残量がサンプル単位で正確にわかり、メッセージのやり取りも要らない。それ
 * 以外の環境では、Float32Array に区切った音を postMessage で渡し、残量は
 * AudioContext.currentTime から見積もる。
 */

import { AudioRing } from "./audio-ring";

const RING_PAIRS = 16384; // ~340 ms @ 48 kHz / 48 kHz で約 340 ms

export class AudioPlayer {
  private ctx: AudioContext | null = null;
  private gain: GainNode | null = null;
  private node: AudioWorkletNode | null = null;

  /** Null where memory can't be shared with the audio thread. A console in a
   *  worker writes to it directly (n64-server.ts).
   *  オーディオスレッドとメモリを共有できない環境では null。ワーカーで動く
   *  ゲーム機は、ここに直接書き込む（n64-server.ts）。 */
  ring: AudioRing | null = null;

  // Bookkeeping for the postMessage way.
  // postMessage で渡すときの記録。
  private pushedTotal = 0;
  private playStartTime = 0;
  private reportedGaps = 0;

  /** A mono console's sound, made into pairs.
   *  モノラルのゲーム機の音を、左右の組にしたもの。 */
  private readonly doubled = new Float32Array(2 * 8192);

  volume = 0.5;
  muted = false;

  get sampleRate(): number {
    return this.ctx?.sampleRate ?? 48000;
  }

  get ready(): boolean {
    return this.node !== null;
  }

  /** Actually playing. False while the OS holds audio suspended (phone
   *  call, screen lock, app switch): nothing drains the buffer then, so
   *  pacing on it would freeze the game.
   *  実際に再生中かどうか。OS が音声を止めている間（電話の着信、画面ロック、
   *  アプリの切り替え）は false。その間はバッファが減らないので、それに速度を
   *  合わせるとゲームが固まってしまう。 */
  get running(): boolean {
    return this.node !== null && this.ctx?.state === "running";
  }

  /** Pick up again after an interruption. / 中断の後で再生を再開する。 */
  resume(): void {
    if (this.ctx && this.ctx.state !== "running") void this.ctx.resume().catch(() => {});
  }

  /** Must be called from a user gesture (autoplay policy).
   *  ユーザーの操作の中から呼ぶこと（ブラウザの自動再生の制限による）。 */
  async init(): Promise<void> {
    if (this.ctx) {
      await this.ctx.resume();
      return;
    }
    // An AudioWorklet is a small program that the browser runs on its audio
    // thread. It must deliver 128 samples per speaker about every 2.7 ms, and
    // keeps doing so while this page is busy emulating.
    // AudioWorklet は、ブラウザがオーディオスレッドで動かす小さなプログラム。
    // スピーカーごとに 128 サンプルを約 2.7 ms ごとに渡す必要があり、このページ
    // がエミュレーションで忙しい間も動き続ける。
    this.ctx = new AudioContext({ latencyHint: "interactive" });
    await this.ctx.audioWorklet.addModule(
      // Browsers may keep a copy of this file for a while. The part after
      // the "?" makes it another file to them: change it whenever the two
      // sides no longer fit together.
      // ブラウザはこのファイルのコピーをしばらく保存していることがある。「?」
      // 以降を変えると、ブラウザからは別のファイルに見える。ページ側とこの
      // ファイルの組み合わせが合わなくなる変更をしたら、必ずここを変えること。
      `${import.meta.env.BASE_URL}audio-worklet.js?stereo`,
    );

    if (typeof SharedArrayBuffer !== "undefined" && crossOriginIsolated) {
      this.ring = AudioRing.withRoomFor(RING_PAIRS);
    }

    this.node = new AudioWorkletNode(this.ctx, "tsnes-audio", {
      outputChannelCount: [2],
      processorOptions: { sab: this.ring?.buffer },
    });
    this.node.port.onmessage = () => this.reportedGaps++;
    this.gain = this.ctx.createGain();
    this.gain.gain.value = this.muted ? 0 : this.volume;
    this.node.connect(this.gain).connect(this.ctx.destination);
    this.playStartTime = this.ctx.currentTime;
    await this.ctx.resume();
  }

  // Volume and mute act on a separate gain node behind the worklet, so they
  // apply at once, even to queued audio.
  // 音量とミュートは、AudioWorklet の後ろにある別の GainNode で処理する。
  // そのため、キューに入っている音にもすぐに効く。
  setVolume(v: number): void {
    this.volume = v;
    if (this.gain) this.gain.gain.value = this.muted ? 0 : v;
  }

  setMuted(m: boolean): void {
    this.muted = m;
    if (this.gain) this.gain.gain.value = m ? 0 : this.volume;
  }

  /** Queue the first n values for playing: left and right in turn, or
   *  without `stereo`, one for both. What doesn't fit is dropped.
   *  先頭の n 個の値を再生キューに入れる。値は左右交互に並ぶ。`stereo` が false
   *  なら、1 つの値を左右の両方に使う。入りきらない分は捨てる。 */
  push(samples: Float32Array, n: number, stereo: boolean): void {
    if (!this.node || n === 0) return;
    if (!stereo) {
      const { doubled } = this;
      n = Math.min(n, doubled.length / 2);
      for (let i = 0; i < n; i++) doubled[2 * i] = doubled[2 * i + 1] = samples[i];
      samples = doubled;
    } else {
      n >>= 1; // pairs, from here on / ここからは組の数
    }
    if (this.ring) {
      this.ring.push(samples, n);
    } else {
      const chunk = samples.slice(0, 2 * n);
      this.node.port.postMessage(chunk, [chunk.buffer]);
      // After a gap, count from here: silence didn't use up any samples.
      // 音切れの後は、ここから数え直す。無音の間はサンプルを消費していない
      // ため。
      this.pushedTotal = Math.max(this.pushedTotal, this.consumed()) + n;
    }
  }

  /** Times the sound broke off because the next frame wasn't ready.
   *  次のフレームが間に合わず、音が途切れた回数。 */
  get gaps(): number {
    return this.ring ? this.ring.gaps : this.reportedGaps;
  }

  /** What time says has been played since playStartTime, in pairs.
   *  経過時間から計算した、playStartTime 以降に再生された組の数。 */
  private consumed(): number {
    return (this.ctx!.currentTime - this.playStartTime) * this.ctx!.sampleRate;
  }

  /** Seconds of audio queued ahead of the playhead.
   *  再生位置より先にたまっている音の長さ（秒）。 */
  bufferedSeconds(): number {
    if (!this.ctx) return 0;
    if (this.ring) return this.ring.waiting / this.ctx.sampleRate;
    // Estimate: what we pushed minus what has been consumed.
    // 見積もり: 渡した量から、消費された量を引く。
    return Math.max(0, (this.pushedTotal - this.consumed()) / this.ctx.sampleRate);
  }

  /** Drop queued sound, when pausing or changing to or from fast-forward.
   *  キューにある音を捨てる。一時停止のときや、早送りとの切り替えのときに使う。 */
  flush(): void {
    if (this.ring) {
      this.ring.flush();
    } else if (this.node && this.ctx) {
      this.node.port.postMessage("reset");
      this.pushedTotal = 0;
      this.playStartTime = this.ctx.currentTime;
    }
  }
}
