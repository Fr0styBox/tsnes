/**
 * AudioWorklet processor: the end of the sound output that plays the samples.
 *
 * They arrive in one of two ways, chosen in the constructor:
 *
 * - A ring in a SharedArrayBuffer (preferred, needs cross-origin isolation):
 *   four Int32 (readIdx, writeIdx, gaps, flushed), then the samples; see
 *   src/web/audio-ring.ts. The emulator, on whichever thread it runs, writes
 *   samples and advances writeIdx; we read them and advance readIdx. Both count
 *   pairs of samples: left, right. With one writer and one reader this needs no
 *   locks, and there is no delay from postMessage and no garbage to collect.
 * - A postMessage queue (fallback): the main thread posts Float32Array chunks
 *   (transferred, not copied), and we play them in order.
 *
 * In both cases we output silence when no samples are left (an underrun). The
 * pacing of the main loop is there to make that rare. Underruns are counted, so
 * that the page can say whether sound is stuttering on a given device.
 *
 * This is plain JS in public/, so it needs no build step: AudioWorklet modules
 * are loaded by URL, outside the bundler's module graph.
 *
 * AudioWorklet のプロセッサ。音声出力の最後の段で、サンプルを再生する。
 *
 * サンプルの受け取り方は 2 通りあり、コンストラクタで選ぶ。
 *
 * - SharedArrayBuffer のリングバッファ（こちらを優先。クロスオリジン分離が
 *   必要）: Int32 が 4 つ（readIdx、writeIdx、gaps、flushed）あり、その後に
 *   サンプルが続く。src/web/audio-ring.ts を参照。エミュレーターは、どの
 *   スレッドで動いていても、サンプルを書いて writeIdx を進める。こちらは
 *   読み出して readIdx を進める。どちらも左右の組単位で数える。書く側と読む側が
 *   1 つずつなのでロックは要らず、postMessage による遅れもガベージコレクション
 *   の負担もない。
 * - postMessage のキュー（代わりの方法）: メインスレッドが Float32Array に
 *   区切った音を送り（コピーではなく所有権の移動）、こちらは届いた順に再生
 *   する。
 *
 * どちらの場合も、サンプルがなくなれば（バッファ切れ、underrun）無音を出力
 * する。メインループの速度調整は、これをなるべく起こさないためにある。バッファ
 * 切れの回数は数えておき、その端末で音が途切れているかどうかをページに表示
 * できるようにする。
 *
 * ビルドが要らないように、ただの JS として public/に置いてある。AudioWorklet の
 * モジュールは URL で読み込まれ、バンドラのモジュールグラフには含まれない。
 */

/** Sound that has to be waiting before playing starts.
 *  再生を始める前にたまっているべき音の長さ（秒）。 */
const START_SECONDS = 0.04;

class TsnesAudioProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    /** Nothing to play. Silence only counts as a gap if sound was playing
     *  before and wasn't cut off on purpose.
     *  再生するものがない状態。無音を音切れとして数えるのは、直前まで音が鳴って
     *  いて、意図的に止めたのではない場合だけ。 */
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
    // ブラウザからはスピーカーごとに 1 つの配列が渡される。サンプルのほうは左右
    // の組で届く。
    const [left, right] = outputs[0];
    if (!right) return true;

    if (this.ring) {
      if (Atomics.exchange(this.indices, 3, 0)) this.dry = this.filling = true;
      let r = Atomics.load(this.indices, 0);
      const w = Atomics.load(this.indices, 1);
      const n = this.ring.length / 2;
      // Starting on the very first samples would use them up before the
      // next ones are there, and stutter until the emulator is ahead.
      // 最初のサンプルが届いてすぐに再生を始めると、次が来る前に使い切ってしま
      // い、エミュレーターが十分に先行するまで音が途切れ途切れになる。
      if (this.filling && (w - r + n) % n < sampleRate * START_SECONDS) return true;
      this.filling = false;
      for (let i = 0; i < left.length; i++) {
        if (r !== w) {
          left[i] = this.ring[2 * r];
          right[i] = this.ring[2 * r + 1];
          r = (r + 1) % n;
          this.dry = false;
        } else {
          left[i] = right[i] = 0; // underrun / バッファ切れ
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
