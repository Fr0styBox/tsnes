/**
 * From the console's output to the sound card of the player's computer.
 *
 * What comes out of the GBA are pulses: 16.78 million times a second, the voltage
 * is either high or low. In each period of 512 cycles it is high for a part of the
 * time, and how large that part is, is the sound ("pulse width modulation"). No
 * loudspeaker can follow that fast. It moves to the average.
 *
 * We do the same. A sound card wants some 48,000 values a second, and each of them
 * is the average of what the console puts out during that time. That works for any
 * two rates, and it takes away most of what is too high to be heard and would come
 * back as wrong tones ("aliasing").
 *
 * On the way to the headphones there is a capacitor. It lets only changes through:
 * a loudspeaker that is always pushed a little to one side wastes battery. How much
 * bass is lost by this isn't known to us, so ours takes as little as possible,
 * below 20 Hz, where nobody hears anything.
 *
 * None of this belongs to the console's state, so it isn't in savestates.
 *
 * 本体の出力から、プレイヤーのコンピューターのサウンドカードまで。
 *
 * GBA から出てくるのはパルスで、1 秒に 1678 万回、電圧が High か Low のどちらかに
 * なる。512 サイクルの周期ごとに、そのうちどれだけの間 High になるかが、音を表す
 * （「パルス幅変調」、PWM）。これほど速い動きについていけるスピーカーはない。
 * スピーカーは平均の位置に動く。
 *
 * ここでも同じことをする。サウンドカードが必要とするのは 1 秒に約 48,000 個の値で、
 * その 1 つ 1 つを、対応する時間に本体が出力したものの平均にする。この方法は、どんな
 * 周波数の組み合わせでも使える。また、高すぎて聞こえないはずなのに間違った音になって
 * 現れる成分（折り返し雑音、エイリアシング）も、ほとんど取り除ける。
 *
 * イヤホンまでの途中にはコンデンサがある。通すのは変化だけ。いつも片側に少し
 * 押されたままのスピーカーは、電池を無駄に使うため。これで低音がどれだけ減るかは
 * わからないので、ここではできるだけ少なくしてある。減るのは、誰にも聞こえない 20 Hz
 * より下だけ。
 *
 * どれも本体の状態ではないので、ステートセーブには入れない。
 */

/** Louder than this doesn't exist: the output has 10 bits, half of them for each
 *  direction.
 *  これより大きな音はない。出力は 10 ビットで、上下に半分ずつ。 */
const LOUDEST = 512;
const LOWEST_TONE = 15;

export class Speaker {
  private cyclesPerSample = 1;
  /** Cycles until the current sample is complete.
   *  今のサンプルが完成するまでのサイクル数。 */
  private missing = 1;
  private sumLeft = 0;
  private sumRight = 0;

  private capacitorLeft = 0;
  private capacitorRight = 0;
  /** How much of the difference the capacitor takes up in one sample.
   *  1 サンプルの間に、コンデンサが差のどれだけを取り込むか。 */
  private charging = 0;

  /** Left and right take turns. 170 ms, so more than a slow frame.
   *  左と右が交互に並ぶ。170 ms 分あり、遅いフレームより長い。 */
  private readonly samples = new Float32Array(16384);
  private count = 0;

  constructor(private readonly clock: number) {
    this.setSampleRate(48_000);
  }

  setSampleRate(hz: number): void {
    this.cyclesPerSample = this.missing = this.clock / hz;
    this.sumLeft = this.sumRight = 0;
    this.charging = 1 - Math.exp((-2 * Math.PI * LOWEST_TONE) / hz);
  }

  /** The output stays the same for so many cycles. 0 is the middle.
   *  出力が、このサイクル数の間、同じままでいる。0 が真ん中。 */
  hold(left: number, right: number, cycles: number): void {
    while (cycles >= this.missing) {
      this.sumLeft += left * this.missing;
      this.sumRight += right * this.missing;
      cycles -= this.missing;
      this.finishSample();
    }
    this.sumLeft += left * cycles;
    this.sumRight += right * cycles;
    this.missing -= cycles;
  }

  private finishSample(): void {
    const scale = 1 / (this.cyclesPerSample * LOUDEST);
    const left = this.sumLeft * scale - this.capacitorLeft;
    const right = this.sumRight * scale - this.capacitorRight;
    this.capacitorLeft += left * this.charging;
    this.capacitorRight += right * this.charging;
    this.missing = this.cyclesPerSample;
    this.sumLeft = this.sumRight = 0;
    if (this.count === this.samples.length) return; // nobody is listening / 誰も聞いていない
    this.samples[this.count++] = left;
    this.samples[this.count++] = right;
  }

  /** Hand over what has been collected. Returns how many values that is.
   *  たまったものを渡す。値の個数を返す。 */
  drain(out: Float32Array): number {
    const count = Math.min(this.count, out.length & ~1);
    for (let i = 0; i < count; i++) out[i] = this.samples[i];
    this.count = 0;
    return count;
  }

  /** Forget what was on its way: the console was just switched on, or is at another
   *  moment after loading a savestate. The capacitor is where it would be after a
   *  long silence at `middle`, or there would be a bang.
   *  途中まで来ていた音を捨てる。本体の電源が入ったばかりか、ステートの読み込みで
   *  別の時点に移ったとき。コンデンサは、`middle` のまま長い無音が続いた後の状態に
   *  する。そうしないと「ボンッ」と鳴る。 */
  clear(middle: number): void {
    this.count = 0;
    this.sumLeft = this.sumRight = 0;
    this.missing = this.cyclesPerSample;
    this.capacitorLeft = this.capacitorRight = middle / LOUDEST;
  }
}
