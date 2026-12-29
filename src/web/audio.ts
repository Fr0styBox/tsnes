/**
 * Host side of the audio pipe: owns the AudioContext, feeds the worklet,
 * and reports how much audio is buffered — which is what the emulation
 * loop paces itself against (the audio hardware's consumption rate IS
 * the wall clock that matters; video just tags along).
 *
 * Cross-origin isolated contexts (our dev/preview servers set COOP/COEP)
 * get a SharedArrayBuffer ring — sample-accurate buffering and zero
 * message traffic. Elsewhere we transfer Float32Array chunks via
 * postMessage and estimate the buffer level from AudioContext.currentTime.
 */

const RING_SAMPLES = 16384; // ~340 ms @ 48 kHz

export class AudioPlayer {
  private ctx: AudioContext | null = null;
  private gain: GainNode | null = null;
  private node: AudioWorkletNode | null = null;

  // SAB mode
  // The ring has one writer (this page) and one reader (the audio thread).
  // indices[0] is where the reader is, indices[1] where the writer is, and
  // each side changes only its own. That is what makes it safe without locks,
  // which an audio thread must never wait for.
  private indices: Int32Array | null = null;
  private ring: Float32Array | null = null;

  // postMessage mode bookkeeping
  private pushedTotal = 0;
  private playStartTime = 0;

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
   *  pacing on it would freeze the game. */
  get running(): boolean {
    return this.node !== null && this.ctx?.state === "running";
  }

  /** Pick up again after an interruption. */
  resume(): void {
    if (this.ctx && this.ctx.state !== "running") void this.ctx.resume().catch(() => {});
  }

  /** Must be called from a user gesture (autoplay policy). */
  async init(): Promise<void> {
    if (this.ctx) {
      await this.ctx.resume();
      return;
    }
    // An AudioWorklet is a small program that the browser runs on its audio
    // thread. It must deliver 128 samples about every 2.7 ms, and keeps doing
    // so while this page is busy emulating.
    this.ctx = new AudioContext({ latencyHint: "interactive" });
    await this.ctx.audioWorklet.addModule(
      `${import.meta.env.BASE_URL}audio-worklet.js`,
    );

    let sab: SharedArrayBuffer | undefined;
    if (typeof SharedArrayBuffer !== "undefined" && crossOriginIsolated) {
      sab = new SharedArrayBuffer(8 + RING_SAMPLES * 4);
      this.indices = new Int32Array(sab, 0, 2);
      this.ring = new Float32Array(sab, 8);
    }

    this.node = new AudioWorkletNode(this.ctx, "tsnes-audio", {
      outputChannelCount: [1],
      processorOptions: { sab },
    });
    this.gain = this.ctx.createGain();
    this.gain.gain.value = this.muted ? 0 : this.volume;
    this.node.connect(this.gain).connect(this.ctx.destination);
    this.playStartTime = this.ctx.currentTime;
    await this.ctx.resume();
  }

  // Volume and mute act on a separate gain node behind the worklet, so they
  // apply at once, even to queued audio.
  setVolume(v: number): void {
    this.volume = v;
    if (this.gain) this.gain.gain.value = this.muted ? 0 : v;
  }

  setMuted(m: boolean): void {
    this.muted = m;
    if (this.gain) this.gain.gain.value = m ? 0 : this.volume;
  }

  // Queue n samples for playing. What doesn't fit is dropped.
  push(samples: Float32Array, n: number): void {
    if (!this.node || n === 0) return;
    if (this.ring && this.indices) {
      const ring = this.ring;
      const len = ring.length;
      let w = Atomics.load(this.indices, 1);
      const r = Atomics.load(this.indices, 0);
      // Leave one slot free so write==read always means "empty".
      const free = (r - w - 1 + len) % len;
      const count = Math.min(n, free);
      for (let i = 0; i < count; i++) {
        ring[w] = samples[i];
        w = (w + 1) % len;
      }
      // Publish the new position only after the samples are in place. Atomics
      // guarantees that the other thread sees them in that order.
      Atomics.store(this.indices, 1, w);
    } else {
      const chunk = samples.slice(0, n);
      this.node.port.postMessage(chunk, [chunk.buffer]);
      this.pushedTotal += n;
    }
  }

  /** Seconds of audio queued ahead of the playhead. */
  bufferedSeconds(): number {
    if (!this.ctx) return 0;
    if (this.ring && this.indices) {
      const r = Atomics.load(this.indices, 0);
      const w = Atomics.load(this.indices, 1);
      const buffered = (w - r + this.ring.length) % this.ring.length;
      return buffered / this.ctx.sampleRate;
    }
    // Estimate: what we pushed minus what time says has been consumed.
    const consumed = (this.ctx.currentTime - this.playStartTime) * this.ctx.sampleRate;
    return Math.max(0, (this.pushedTotal - consumed) / this.ctx.sampleRate);
  }

  /** Drop queued audio (pause, fast-forward transitions). */
  flush(): void {
    if (this.ring && this.indices) {
      Atomics.store(this.indices, 0, Atomics.load(this.indices, 1));
    } else if (this.node && this.ctx) {
      this.node.port.postMessage("reset");
      this.pushedTotal = 0;
      this.playStartTime = this.ctx.currentTime;
    }
  }
}
