/**
 * AudioWorklet processor: the consumer end of the emulator's audio pipe.
 *
 * Two transport modes, picked at construction:
 *
 *  - SharedArrayBuffer ring (preferred, needs cross-origin isolation):
 *    four Int32 (readIdx, writeIdx, gaps, flushed), then the samples; see
 *    src/web/audio-ring.ts. The emulator, on whichever thread it runs,
 *    writes samples and bumps writeIdx; we consume and bump readIdx.
 *    Both count pairs of samples: left, right.
 *    Lock-free SPSC — no postMessage latency or GC garbage.
 *
 *  - postMessage queue (fallback): the main thread posts Float32Array
 *    chunks (transferred, not copied); we drain them in order.
 *
 * Either way, underrun = silence (and the main loop's pacing exists to
 * make underruns rare). They are counted, so that the page can say whether
 * sound is stuttering on a given device.
 *
 * Kept as plain JS in public/ so it needs no build step: AudioWorklet
 * modules load by URL, outside the bundler's module graph.
 */

/** Sound that has to be waiting before playing starts. */
const START_SECONDS = 0.04;

class TsnesAudioProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    /** Nothing to play. Silence only counts as a gap if sound was playing
     *  before and wasn't cut off on purpose. */
    this.dry = true;
    this.filling = true;
    const sab = options.processorOptions && options.processorOptions.sab;
    if (sab) {
      this.indices = new Int32Array(sab, 0, 4); // [read, write, gaps, flushed]
      this.ring = new Float32Array(sab, 16);
    } else {
      this.ring = null;
      this.chunks = [];
      this.chunkOffset = 0;
      this.port.onmessage = (e) => {
        if (e.data === "reset") {
          this.chunks.length = 0;
          this.chunkOffset = 0;
          this.dry = true;
        } else {
          this.chunks.push(e.data);
        }
      };
    }
  }

  process(_inputs, outputs) {
    // The browser gives us an array per speaker; samples arrive in pairs.
    const [left, right] = outputs[0];
    if (!right) return true;

    if (this.ring) {
      if (Atomics.exchange(this.indices, 3, 0)) this.dry = this.filling = true;
      let r = Atomics.load(this.indices, 0);
      const w = Atomics.load(this.indices, 1);
      const n = this.ring.length / 2;
      // Starting on the very first samples would use them up before the
      // next ones are there, and stutter until the emulator is ahead.
      if (this.filling && (w - r + n) % n < sampleRate * START_SECONDS) return true;
      this.filling = false;
      for (let i = 0; i < left.length; i++) {
        if (r !== w) {
          left[i] = this.ring[2 * r];
          right[i] = this.ring[2 * r + 1];
          r = (r + 1) % n;
          this.dry = false;
        } else {
          left[i] = right[i] = 0; // underrun
          if (!this.dry) Atomics.add(this.indices, 2, 1);
          this.dry = true;
        }
      }
      Atomics.store(this.indices, 0, r);
    } else {
      let i = 0;
      while (i < left.length && this.chunks.length > 0) {
        const chunk = this.chunks[0];
        left[i] = chunk[this.chunkOffset];
        right[i] = chunk[this.chunkOffset + 1];
        i++;
        this.dry = false;
        this.chunkOffset += 2;
        if (this.chunkOffset >= chunk.length) {
          this.chunks.shift();
          this.chunkOffset = 0;
        }
      }
      if (i < left.length && !this.dry) {
        this.dry = true;
        this.port.postMessage("gap");
      }
      for (; i < left.length; i++) left[i] = right[i] = 0;
    }
    return true;
  }
}

registerProcessor("tsnes-audio", TsnesAudioProcessor);
