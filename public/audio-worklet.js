/**
 * AudioWorklet processor: the consumer end of the emulator's audio pipe.
 *
 * Two transport modes, picked at construction:
 *
 *  - SharedArrayBuffer ring (preferred, needs cross-origin isolation):
 *    layout is [Int32 readIdx, Int32 writeIdx, Float32... ring]. The
 *    main thread writes samples and bumps writeIdx; we consume and bump
 *    readIdx. Lock-free SPSC — no postMessage latency or GC garbage.
 *
 *  - postMessage queue (fallback): the main thread posts Float32Array
 *    chunks (transferred, not copied); we drain them in order.
 *
 * Either way, underrun = silence (and the main loop's pacing exists to
 * make underruns rare).
 *
 * Kept as plain JS in public/ so it needs no build step: AudioWorklet
 * modules load by URL, outside the bundler's module graph.
 */

class TsnesAudioProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const sab = options.processorOptions && options.processorOptions.sab;
    if (sab) {
      this.indices = new Int32Array(sab, 0, 2); // [read, write]
      this.ring = new Float32Array(sab, 8);
    } else {
      this.ring = null;
      this.chunks = [];
      this.chunkOffset = 0;
      this.port.onmessage = (e) => {
        if (e.data === "reset") {
          this.chunks.length = 0;
          this.chunkOffset = 0;
        } else {
          this.chunks.push(e.data);
        }
      };
    }
  }

  process(_inputs, outputs) {
    const out = outputs[0][0];
    if (!out) return true;

    if (this.ring) {
      let r = Atomics.load(this.indices, 0);
      const w = Atomics.load(this.indices, 1);
      const n = this.ring.length;
      for (let i = 0; i < out.length; i++) {
        if (r !== w) {
          out[i] = this.ring[r];
          r = (r + 1) % n;
        } else {
          out[i] = 0; // underrun
        }
      }
      Atomics.store(this.indices, 0, r);
    } else {
      let i = 0;
      while (i < out.length && this.chunks.length > 0) {
        const chunk = this.chunks[0];
        const take = Math.min(out.length - i, chunk.length - this.chunkOffset);
        out.set(chunk.subarray(this.chunkOffset, this.chunkOffset + take), i);
        i += take;
        this.chunkOffset += take;
        if (this.chunkOffset === chunk.length) {
          this.chunks.shift();
          this.chunkOffset = 0;
        }
      }
      for (; i < out.length; i++) out[i] = 0;
    }
    return true;
  }
}

registerProcessor("tsnes-audio", TsnesAudioProcessor);
