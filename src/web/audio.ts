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

import { AudioRing } from "./audio-ring";

const RING_PAIRS = 16384; // ~340 ms @ 48 kHz

export class AudioPlayer {
  private ctx: AudioContext | null = null;
  private gain: GainNode | null = null;
  private node: AudioWorkletNode | null = null;

  /** Null where memory can't be shared with the audio thread. A console in a
   *  worker writes to it directly (n64-server.ts). */
  ring: AudioRing | null = null;

  // postMessage mode bookkeeping
  private pushedTotal = 0;
  private playStartTime = 0;
  private reportedGaps = 0;

  /** A mono console's sound, made into pairs. */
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
    // thread. It must deliver 128 samples per speaker about every 2.7 ms, and
    // keeps doing so while this page is busy emulating.
    this.ctx = new AudioContext({ latencyHint: "interactive" });
    await this.ctx.audioWorklet.addModule(
      // Browsers may keep a copy of this file for a while. The part after
      // the "?" makes it another file to them: change it whenever the two
      // sides no longer fit together.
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
  setVolume(v: number): void {
    this.volume = v;
    if (this.gain) this.gain.gain.value = this.muted ? 0 : v;
  }

  setMuted(m: boolean): void {
    this.muted = m;
    if (this.gain) this.gain.gain.value = m ? 0 : this.volume;
  }

  /** Queue the first n values for playing: left and right in turn, or
   *  without `stereo`, one for both. What doesn't fit is dropped. */
  push(samples: Float32Array, n: number, stereo: boolean): void {
    if (!this.node || n === 0) return;
    if (!stereo) {
      const { doubled } = this;
      n = Math.min(n, doubled.length / 2);
      for (let i = 0; i < n; i++) doubled[2 * i] = doubled[2 * i + 1] = samples[i];
      samples = doubled;
    } else {
      n >>= 1; // pairs, from here on
    }
    if (this.ring) {
      this.ring.push(samples, n);
    } else {
      const chunk = samples.slice(0, 2 * n);
      this.node.port.postMessage(chunk, [chunk.buffer]);
      // After a gap, count from here: silence didn't use up any samples.
      this.pushedTotal = Math.max(this.pushedTotal, this.consumed()) + n;
    }
  }

  /** Times the sound broke off because the next frame wasn't ready. */
  get gaps(): number {
    return this.ring ? this.ring.gaps : this.reportedGaps;
  }

  /** What time says has been played since playStartTime, in pairs. */
  private consumed(): number {
    return (this.ctx!.currentTime - this.playStartTime) * this.ctx!.sampleRate;
  }

  /** Seconds of audio queued ahead of the playhead. */
  bufferedSeconds(): number {
    if (!this.ctx) return 0;
    if (this.ring) return this.ring.waiting / this.ctx.sampleRate;
    // Estimate: what we pushed minus what has been consumed.
    return Math.max(0, (this.pushedTotal - this.consumed()) / this.ctx.sampleRate);
  }

  /** Drop queued audio (pause, fast-forward transitions). */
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
