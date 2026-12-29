/**
 * The S-DSP, the chip that plays the SNES's samples.
 *
 * The NES APU generates waveforms from counters. The S-DSP plays recordings
 * instead: 8 voices stream BRR-compressed PCM (9-byte blocks that hold 16
 * samples, with one of four linear predictors) from the same 64 KiB of RAM that
 * the SPC700 runs its program from. Each voice has a 14-bit pitch (4096 = 32
 * kHz) that steps a gaussian 4-tap interpolator, an ADSR/GAIN envelope clocked
 * by a shared rate counter, and a volume for each side. Shared by all voices
 * are the pitch modulation, a noise LFSR and the echo unit: a delay line in APU
 * RAM that is read through an 8-tap FIR filter. The echo is a large part of how
 * the console sounds.
 *
 * Model: one output sample per 32 SPC cycles (32 kHz), with each sample
 * computed voice by voice, as most emulators do it. The real chip spreads its
 * register reads over the 32 cycles, a difference that only cycle-level DSP
 * tests can detect. The tables are the measured ones from blargg's snes_spc.
 *
 * S-DSP。SNES（スーパーファミコン）のサンプルを再生するチップ。
 *
 * NES の APU はカウンタから波形を作り出すが、S-DSP は録音された音を再生する。8
 * つのボイスが、BRR で圧縮された PCM（9 バイトのブロックに 16 サンプルが入り、4
 * 種類の線形予測のどれかを使う）を、SPC700 がプログラムを実行しているのと同じ
 * 64 KiB の RAM から読み出す。ボイスごとに、4 タップのガウス補間を進める 14
 * ビットのピッチ（4096 = 32 kHz）、共用のカウンタで動く ADSR/GAIN
 * エンベロープ、左右それぞれの音量がある。全体で共用するのは、ピッチ変調、
 * ノイズ用の LFSR、それにエコーである。エコーは、APU の RAM に置いた遅延
 * バッファを 8 タップの FIR フィルタに通して読むもので、このゲーム機の音の特徴
 * の大きな部分を占めている。
 *
 * モデル: 32 SPC サイクルごとに 1 サンプル（32 kHz）を出力し、多くの
 * エミュレーターと同じように、1 サンプル分をボイスごとに順に計算する。実際の
 * チップはレジスタの読み込みを 32 サイクルに分散させているが、その違いは
 * サイクル単位の DSP テストでしか分からない。表は blargg の snes_spc にある測定
 * 値を使う。
 */

import type { StateReader, StateWriter } from "../../shared/serialize";
import { COUNTER_OFFSETS, COUNTER_RATES, GAUSS } from "./dsp-tables";

/**
 * Register numbers. Those of a voice repeat every 16 ($0x voice 0, $1x voice
 * 1, ...); the global ones fill the unused columns $xC, $xD and $xF.
 *
 * レジスタの番号。ボイスのレジスタは 16 ごとに繰り返す（$0x がボイス 0、$1x が
 * ボイス 1、...）。全体で共用するものは、空いている $xC、$xD、$xF の列に置かれ
 * ている。
 */
const enum R {
  VOLL = 0x00, VOLR = 0x01, PITCHL = 0x02, PITCHH = 0x03,
  SRCN = 0x04, ADSR1 = 0x05, ADSR2 = 0x06, GAIN = 0x07,
  ENVX = 0x08, OUTX = 0x09,
  MVOLL = 0x0c, MVOLR = 0x1c, EVOLL = 0x2c, EVOLR = 0x3c,
  // One bit per voice in KON (start), KOF (release), ENDX (reached its end),
  // PMON (pitch modulation), NON (noise) and EON (feeds the echo).
  // 1 ビットが 1 つのボイスに対応する: KON（発音開始）、KOF（キーを離す）、ENDX
  // （終わりまで再生した）、PMON（ピッチ変調）、NON（ノイズ）、EON（エコーに
  // 送る）。
  KON = 0x4c, KOF = 0x5c, FLG = 0x6c, ENDX = 0x7c,
  EFB = 0x0d, PMON = 0x2d, NON = 0x3d, EON = 0x4d,
  DIR = 0x5d, ESA = 0x6d, EDL = 0x7d,
}

const enum EnvMode { Release, Attack, Decay, Sustain }

/**
 * One of the eight players. Its registers are in SDsp.regs; this is what the
 * chip remembers besides.
 *
 * 8 つあるボイスの 1 つ。レジスタは SDsp.regs にあり、ここにはそれ以外にチップ
 * が覚えている状態を置く。
 */
class Voice {
  // BRR streaming state.
  // BRR の読み出しの状態。
  brrAddr = 0;
  brrOffset = 1; // byte within the block (1-8; 0 is the header) / ブロック内の位置（1-8。0 はヘッダ）
  buf = new Int32Array(12); // decoded ring (3 blocks of 4 for taps)
                            // デコード済みのリングバッファ（タップ用に 4 サンプル×3）
  bufPos = 0;
  interp = 0; // 16-bit fractional sample position / サンプル内の位置（端数付き、16 ビット）
  // Envelope.
  // エンベロープ。
  envMode = EnvMode.Release;
  env = 0; // 0-2047
  // Outputs.
  // 出力。
  out = 0;
  envxOut = 0;
  konDelay = 0;
}

export class SDsp {
  readonly regs = new Uint8Array(128);
  private voices = [...Array(8)].map(() => new Voice());
  // Counts samples for all envelopes and the noise. It wraps at 30720, a
  // multiple of every period in COUNTER_RATES.
  // すべてのエンベロープとノイズのためにサンプル数を数える。30720 で一周する。
  // これは COUNTER_RATES のどの周期でも割り切れる数。
  private counter = 0;
  private noise = 0x4000;
  private echoPos = 0;
  /** FIR history: the last 8 delay-line reads per channel (each already
   *  halved, as the hardware reads them). histPos marks the newest.
   *  FIR の履歴。チャンネルごとに、遅延バッファから最近読んだ 8 個の値
   *  （ハードウェアの読み方に合わせて、すでに半分にしてある）。histPos は最も
   *  新しいものを指す。 */
  private echoHistL = new Int32Array(8);
  private echoHistR = new Int32Array(8);
  private echoHistPos = 0;
  /** Stereo 32 kHz output ring, drained by the APU.
   *  32 kHz ステレオの出力用リングバッファ。APU が取り出す。 */
  readonly out = new Float32Array(16384);
  outWrite = 0;

  constructor(private ram: Uint8Array) {
    // At power-on FLG is $E0: soft reset, mute, and echo writes disabled. If
    // echo writes were on, the echo unit (ESA=0, EDL=0, which means a 4-byte
    // buffer at $0000) would overwrite the start of the zero page on every
    // sample, including the pointer that the IPL uses for its upload.
    // 電源投入時の FLG は $E0 で、ソフトリセット、ミュート、エコーの書き込み
    // 禁止を表す。もしエコーの書き込みが有効だと、エコー（ESA=0、EDL=0 なので、
    // $0000 にある 4 バイトのバッファを使う）がサンプルごとにゼロページの先頭を
    // 上書きし、IPL が転送に使うポインタまで壊してしまう。
    this.regs[0x6c] = 0xe0;
  }

  read(reg: number): number {
    return this.regs[reg & 0x7f];
  }

  write(reg: number, v: number): void {
    reg &= 0x7f;
    if (reg === R.ENDX) {
      // Writing ENDX clears it (any value).
      // ENDX は、どんな値を書いてもクリアされる。
      this.regs[R.ENDX] = 0;
      return;
    }
    this.regs[reg] = v;
  }

  // ---- shared rate counter (envelope + noise timing) / 共用のレートカウンタ（エンベロープとノイズのタイミング） ---

  private rateTick(rate: number): boolean {
    if (rate === 0) return false;
    return (this.counter + COUNTER_OFFSETS[rate]) % COUNTER_RATES[rate] === 0;
  }

  // ---- BRR decoding / BRR のデコード -------------------------------------------

  /**
   * Decode the next BRR group: 2 data bytes give 4 samples in the ring. The
   * size of the group has to match sample(). There the pitch counter advances
   * by 0x1000 per output sample (at pitch 0x1000) and triggers a decode every
   * 0x4000, so 4 samples per trigger play the source at 32 kHz. Decoding more
   * per trigger would raise the pitch of everything (8 samples = a full octave
   * up).
   *
   * 次の BRR のまとまりをデコードする。データ 2 バイトから 4 サンプルを作り、
   * リングバッファに入れる。1 回にデコードする量は、sample()と合っていなければ
   * ならない。そちらのピッチカウンタは、出力 1 サンプルごとに 0x1000 進み
   * （ピッチが 0x1000 のとき）、0x4000 ごとにデコードを 1 回起動する。1 回に 4
   * サンプルなら、元の音がちょうど 32 kHz で再生される。それより多くデコード
   * すると、全体の音程が上がってしまう（8 サンプルなら 1 オクターブ上）。
   */
  private decodeBrrGroup(v: Voice, vIdx: number): void {
    // Header byte: shift (4 bits), filter (2), loop, end.
    // ヘッダのバイト: シフト量（4 ビット）、フィルタ（2）、ループ、終端。
    const header = this.ram[v.brrAddr];
    const shift = header >> 4;
    const filter = (header >> 2) & 3;

    for (let i = 0; i < 2; i++) {
      const byte = this.ram[(v.brrAddr + v.brrOffset) & 0xffff];
      for (let half = 4; half >= 0; half -= 4) { // high nibble first / 上位ニブルが先
        const nib = (byte >> half) & 0x0f;
        // BRR stores each 16-bit sample in 4 bits. The nibble is scaled up by
        // the block's shift, and the filter adds a prediction from the two
        // samples before it (p1 the newest). Smooth sounds are predictable,
        // so what is left to store is small. Shifts 13-15 are invalid: the
        // chip then keeps only the nibble's sign and shifts that by 12.
        // BRR は 16 ビットのサンプルを 4 ビットで記録する。ニブルをブロックごと
        // のシフト量で拡大し、直前の 2 サンプルから求めた予測値をフィルタが
        // 加える（p1 のほうが新しい）。なめらかな音は予測しやすいので、記録すべ
        // き残りの値は小さくなる。13〜15 のシフト量は無効で、その場合チップは
        // ニブルの符号だけを残し、それを 12 ビットシフトする。
        let s = nib < 8 ? nib : nib - 16;
        s = shift <= 12 ? (s << shift) >> 1 : ((s >> 3) << 12) >> 1;

        const p1 = v.buf[(v.bufPos + 11) % 12];
        const p2 = v.buf[(v.bufPos + 10) % 12];
        switch (filter) {
          // The predictors are 15/16 p1; 61/32 p1 - 15/16 p2; and 115/64 p1 -
          // 13/16 p2, written with the additions and shifts that the chip
          // uses, because the rounding must match too.
          // 予測値は、それぞれ 15/16 p1、61/32 p1 - 15/16 p2、115/64 p1 - 13/16
          // p2。丸め方まで一致させる必要があるので、チップと同じ加算とシフトで
          // 書いている。
          case 1: s += p1 + (-p1 >> 4); break;
          case 2: s += p1 * 2 + (-p1 * 3 >> 5) - p2 + (p2 >> 4); break;
          case 3: s += p1 * 2 + (-p1 * 13 >> 6) - p2 + (p2 * 3 >> 4); break;
        }
        // Clamp to 16-bit then wrap to 15 (the hardware's odd clip).
        // 16 ビットの範囲に収めてから、15 ビットで折り返す（ハードウェアの変
        // わった切り詰め方）。
        s = Math.max(-32768, Math.min(32767, s));
        s = (s << 17) >> 17;
        v.buf[v.bufPos] = s;
        v.bufPos = (v.bufPos + 1) % 12;
      }
      v.brrOffset++;
    }

    if (v.brrOffset >= 9) {
      // Block finished: end/loop handling.
      // ブロックの終わり: 終端とループの処理。
      if (header & 1) {
        this.regs[R.ENDX] |= 1 << vIdx;
        if (header & 2) {
          v.brrAddr = this.sampleEntry(this.regs[(vIdx << 4) | R.SRCN], true);
        } else {
          v.envMode = EnvMode.Release;
          v.env = 0;
          v.brrAddr = (v.brrAddr + 9) & 0xffff;
        }
      } else {
        v.brrAddr = (v.brrAddr + 9) & 0xffff;
      }
      v.brrOffset = 1;
    }
  }

  /**
   * Look a sample up in the directory, a table in APU RAM at DIR * 256. Every
   * entry is two addresses: where the sample starts, and where it continues
   * when it loops.
   *
   * サンプルをディレクトリから探す。ディレクトリは APU の RAM の DIR * 256 に
   * ある表で、各項目は 2 つのアドレスからなる。サンプルの開始位置と、ループする
   * ときに戻る位置である。
   */
  private sampleEntry(srcn: number, loop: boolean): number {
    const dir = (this.regs[R.DIR] << 8) + (srcn << 2);
    const off = loop ? 2 : 0;
    return this.ram[(dir + off) & 0xffff] | (this.ram[(dir + off + 1) & 0xffff] << 8);
  }

  // ---- envelopes / エンベロープ ---------------------------------------------------

  /**
   * The envelope is the voice's volume over time, 0-2047. ADSR shapes it like
   * an instrument: quick rise (attack), fall to a level (decay), slow fading
   * while held (sustain), and silence after the key is released. GAIN lets
   * the driver set or slide the volume itself.
   *
   * エンベロープはボイスの音量の時間変化で、値は 0〜2047。ADSR は楽器のような形
   * を作る。素早く立ち上がり（アタック）、あるレベルまで下がり（ディケイ）、鳴
   * らしている間はゆっくり弱まり（サステイン）、キーを離すと消える。GAIN を使う
   * と、ドライバが音量を直接決めたり、少しずつ変えたりできる。
   */
  private stepEnvelope(v: Voice, idx: number): void {
    const adsr1 = this.regs[(idx << 4) | R.ADSR1];
    if (v.envMode === EnvMode.Release) {
      // Release: -8 every sample.
      // リリース: 毎サンプル 8 ずつ減らす。
      v.env = Math.max(0, v.env - 8);
      return;
    }
    if (adsr1 & 0x80) {
      // ADSR mode.
      // ADSR モード。
      const adsr2 = this.regs[(idx << 4) | R.ADSR2];
      switch (v.envMode) {
        case EnvMode.Attack: {
          // Attack climbs in a straight line, in steps of 32.
          // アタックは 32 ずつ、直線的に上がる。
          const rate = ((adsr1 & 0x0f) << 1) | 1;
          if (rate === 0x1f) v.env += 1024; // fastest attack: +1024 / 最速のアタック: +1024
          else if (this.rateTick(rate)) v.env += 32;
          if (v.env >= 0x7e0) v.envMode = EnvMode.Decay;
          break;
        }
        case EnvMode.Decay: {
          // Decay subtracts about 1/256 of the current level each step, so it
          // falls fast at first and then ever slower, as a plucked string
          // does. It ends at the sustain level, one of eight.
          // ディケイは、1 回ごとに現在のレベルの約 1/256 を引く。弾いた弦の音の
          // ように、最初は速く、だんだんゆっくり下がっていく。8 段階のどれかの
          // サステインレベルに達すると終わる。
          const rate = (((adsr1 >> 4) & 7) << 1) | 0x10;
          if (this.rateTick(rate)) v.env -= ((v.env - 1) >> 8) + 1;
          if (v.env <= ((adsr2 >> 5) + 1) * 0x100) v.envMode = EnvMode.Sustain;
          break;
        }
        case EnvMode.Sustain: {
          const rate = adsr2 & 0x1f;
          if (this.rateTick(rate)) v.env -= ((v.env - 1) >> 8) + 1;
          break;
        }
      }
    } else {
      // GAIN mode.
      // GAIN モード。
      const gain = this.regs[(idx << 4) | R.GAIN];
      if ((gain & 0x80) === 0) {
        v.env = (gain & 0x7f) << 4; // direct / 直接指定
      } else {
        const rate = gain & 0x1f;
        switch ((gain >> 5) & 3) {
          case 0: if (this.rateTick(rate)) v.env -= 32; break; // linear dec / 直線的に減少
          case 1: if (this.rateTick(rate)) v.env -= ((v.env - 1) >> 8) + 1; break; // exp dec / 指数的に減少
          case 2: if (this.rateTick(rate)) v.env += 32; break; // linear inc / 直線的に増加
          case 3: // bent increase / 途中で傾きが変わる増加
            if (this.rateTick(rate)) v.env += v.env < 0x600 ? 32 : 8;
            break;
        }
      }
    }
    v.env = Math.max(0, Math.min(0x7ff, v.env));
  }

  // ---- one 32 kHz sample / 32 kHz の 1 サンプル ---------------------------------------

  sample(): void {
    const flg = this.regs[R.FLG];
    const kon = this.regs[R.KON];
    const kof = this.regs[R.KOF];

    // Noise LFSR.
    // ノイズ用の LFSR。
    if (this.rateTick(flg & 0x1f)) {
      this.noise = ((this.noise << 14) ^ (this.noise << 13)) & 0x4000 | (this.noise >> 1);
    }

    let mainL = 0;
    let mainR = 0;
    let echoL = 0;
    let echoR = 0;
    let prevOut = 0;

    for (let i = 0; i < 8; i++) {
      const v = this.voices[i];
      const base = i << 4;

      // Key on/off. On hardware, KON takes effect after a short delay, which we
      // leave out. Starting a voice restarts everything: sample address,
      // position, envelope.
      // キーのオンとオフ。実機では、KON は少し遅れて効くが、ここではその遅れを
      // 省いている。発音を始めると、サンプルのアドレス、位置、エンベロープが
      // すべて最初に戻る。
      if (kof & (1 << i)) {
        if (v.envMode !== EnvMode.Release) v.envMode = EnvMode.Release;
      } else if (kon & (1 << i) && v.konDelay === 0) {
        v.konDelay = 2;
        v.envMode = EnvMode.Attack;
        v.env = 0;
        v.brrAddr = this.sampleEntry(this.regs[base | R.SRCN], false);
        v.brrOffset = 1;
        v.interp = 0;
        v.buf.fill(0);
        this.regs[R.ENDX] &= ~(1 << i);
      }
      if (v.konDelay > 0) v.konDelay--;
      if (v.konDelay === 1) this.regs[R.KON] &= ~(1 << i);

      // Pitch with optional modulation by the previous voice's output.
      // ピッチ。前のボイスの出力で変調することもできる。
      let pitch = this.regs[base | R.PITCHL] | ((this.regs[base | R.PITCHH] & 0x3f) << 8);
      if (i > 0 && this.regs[R.PMON] & (1 << i)) {
        pitch = (pitch * (prevOut + 32768)) >> 15;
        pitch = Math.max(0, Math.min(0x3fff, pitch));
      }

      // Interpolate (or substitute noise).
      // Position within the sample: `interp` counts in 1/4096ths. Its integer
      // part picks the four neighbours and the next 8 bits the weights (see
      // GAUSS).
      // 補間する（またはノイズに置き換える）。サンプル内の位置 `interp` は
      // 1/4096 単位で数える。整数部で隣り合う 4 つのサンプルを選び、その下の 8
      // ビットで重みを選ぶ（GAUSS を参照）。
      let smp: number;
      if (this.regs[R.NON] & (1 << i)) {
        smp = ((this.noise << 17) >> 17) * 2;
      } else {
        const g = (v.interp >> 4) & 0xff;
        const pos = v.bufPos + (v.interp >> 12); // oldest + integer offset / 最も古い位置 + 整数部
        const buf = v.buf;
        smp =
          ((GAUSS[255 - g] * buf[pos % 12]) >> 11) +
          ((GAUSS[511 - g] * buf[(pos + 1) % 12]) >> 11) +
          ((GAUSS[256 + g] * buf[(pos + 2) % 12]) >> 11) +
          ((GAUSS[g] * buf[(pos + 3) % 12]) >> 11);
        smp = (Math.max(-32768, Math.min(32767, smp)) << 17) >> 17;
      }

      this.stepEnvelope(v, i);
      const out = (smp * v.env) >> 11;
      v.out = out;
      prevOut = out;
      this.regs[base | R.ENVX] = v.env >> 4;
      this.regs[base | R.OUTX] = (out >> 8) & 0xff;

      // Volumes are signed. A negative one inverts the wave, which some games
      // use for a fake surround effect.
      // 音量は符号付き。負の値にすると波形が反転し、これを擬似的なサラウンドに
      // 使うゲームもある。
      const volL = (this.regs[base | R.VOLL] << 24) >> 24;
      const volR = (this.regs[base | R.VOLR] << 24) >> 24;
      mainL += (out * volL) >> 7;
      mainR += (out * volR) >> 7;
      if (this.regs[R.EON] & (1 << i)) {
        echoL += (out * volL) >> 7;
        echoR += (out * volR) >> 7;
      }

      // Advance the sample position; decode blocks as we cross them.
      // サンプル内の位置を進め、境界を越えたらデコードする。
      v.interp += pitch;
      while (v.interp >= 0x4000) {
        // Consumed 4 samples' worth: decode the next BRR group of 4.
        // 4 サンプル分を使い終えたので、次の BRR の 4 サンプルをデコードする。
        v.interp -= 0x4000;
        this.decodeBrrGroup(v, i);
      }
    }

    // ---- echo unit / エコー ---
    // The delay line is a ring in ordinary APU RAM at ESA * 256: EDL * 2 KiB,
    // or 16 ms for each step, up to 240 ms. Every sample reads what was
    // written one turn ago, filters it, and writes back the new sound plus
    // some of the old (EFB), so each repeat is quieter and duller than the
    // last.
    // 遅延バッファは、普通の APU の RAM の ESA * 256 に置かれたリングバッファ。
    // 大きさは EDL * 2 KiB で、1 段階が 16 ms、最大で 240 ms。サンプルごとに、
    // 一周前に書いた値を読み、フィルタに通し、新しい音に古い音の一部（EFB）を足
    // して書き戻す。そのため、繰り返すたびに音は小さく、こもっていく。
    const esa = this.regs[R.ESA] << 8;
    const edl = this.regs[R.EDL] & 0x0f;
    const echoBytes = edl === 0 ? 4 : edl * 2048;
    const addr = (esa + this.echoPos) & 0xffff;

    const oldL = (((this.ram[addr] | (this.ram[(addr + 1) & 0xffff] << 8)) << 16) >> 16) >> 1;
    const oldR = (((this.ram[(addr + 2) & 0xffff] | (this.ram[(addr + 3) & 0xffff] << 8)) << 16) >> 16) >> 1;

    // An 8-tap FIR filter over the values read from the delay line. The
    // coefficients are at $0F, $1F, ..., $7F (signed). FIR7 weights the newest
    // sample, FIR0 the one from 7 samples ago. Because the inputs are already
    // halved, Σ(sample×coef) >> 6 is the hardware's /128: a filter that changes
    // nothing (FIR7=$7F) lets 127/128 of the signal through.
    //
    // The low-pass filters that games use spread their weight over all the taps
    // (in ALTTP the first tap has only about 9%). Using tap 0 alone would
    // therefore make the echo almost inaudible.
    //
    // The hardware wraps the running sum to 16 bits between taps and clamps
    // after the last one. We only clamp, which sounds different only when a
    // filter is deliberately overdriven.
    //
    // 遅延バッファから読んだ値に、8 タップの FIR フィルタをかける。係数は $0F、
    // $1F、...、$7F にある（符号付き）。FIR7 が最も新しいサンプル、FIR0 が 7
    // サンプル前のものに対する重み。入力はすでに半分にしてあるので、
    // Σ(sample×coef) >> 6 がハードウェアの/128 にあたる。何も変えない設定
    // （FIR7=$7F）なら、信号の 127/128 がそのまま通る。
    //
    // ゲームが使うローパスの設定では、重みがすべてのタップに分散している（神々
    // のトライフォースでは、最初のタップは約 9% しかない）。そのため、タップ 0
    // だけで代用すると、エコーはほとんど聞こえなくなる。
    //
    // ハードウェアは、途中の合計をタップごとに 16 ビットで折り返し、最後の
    // タップのあとで範囲内に収める。ここでは最後に範囲内に収めるだけなので、
    // わざと過大な係数を設定したフィルタでだけ音が変わる。
    this.echoHistPos = (this.echoHistPos + 1) & 7;
    this.echoHistL[this.echoHistPos] = oldL;
    this.echoHistR[this.echoHistPos] = oldR;
    let firL = 0;
    let firR = 0;
    for (let t = 0; t < 8; t++) {
      const coef = (this.regs[(t << 4) | 0x0f] << 24) >> 24;
      const idx = (this.echoHistPos + 1 + t) & 7; // t=0 → oldest / t=0 が最も古い
      firL += this.echoHistL[idx] * coef;
      firR += this.echoHistR[idx] * coef;
    }
    firL = Math.max(-32768, Math.min(32767, firL >> 6));
    firR = Math.max(-32768, Math.min(32767, firR >> 6));

    const evolL = (this.regs[R.EVOLL] << 24) >> 24;
    const evolR = (this.regs[R.EVOLR] << 24) >> 24;
    const efb = (this.regs[R.EFB] << 24) >> 24;

    if ((flg & 0x20) === 0) {
      // Echo write enabled: feed the delay line.
      // エコーの書き込みが有効なら、遅延バッファに書き込む。
      const inL = Math.max(-32768, Math.min(32767, echoL + ((firL * efb) >> 7)));
      const inR = Math.max(-32768, Math.min(32767, echoR + ((firR * efb) >> 7)));
      this.ram[addr] = inL & 0xff;
      this.ram[(addr + 1) & 0xffff] = (inL >> 8) & 0xff;
      this.ram[(addr + 2) & 0xffff] = inR & 0xff;
      this.ram[(addr + 3) & 0xffff] = (inR >> 8) & 0xff;
    }
    this.echoPos = (this.echoPos + 4) % echoBytes;

    const mvolL = (this.regs[R.MVOLL] << 24) >> 24;
    const mvolR = (this.regs[R.MVOLR] << 24) >> 24;
    // Final mix: dry signal and echo, each with its own master volume.
    // 最終的なミックス。元の音とエコーには、それぞれ別のマスター音量がある。
    let l = ((mainL * mvolL) >> 7) + ((firL * evolL) >> 7);
    let r = ((mainR * mvolR) >> 7) + ((firR * evolR) >> 7);
    if (flg & 0x40) l = r = 0; // mute / ミュート

    l = Math.max(-32768, Math.min(32767, l));
    r = Math.max(-32768, Math.min(32767, r));

    if (this.outWrite < this.out.length - 1) {
      this.out[this.outWrite++] = l / 32768;
      this.out[this.outWrite++] = r / 32768;
    }
    this.counter = (this.counter + 1) % 30720;
  }

  saveState(w: StateWriter): void {
    w.bytes(this.regs);
    for (const v of this.voices) {
      w.u32(v.brrAddr);
      w.u8(v.brrOffset);
      for (let i = 0; i < 12; i++) w.i32(v.buf[i]);
      w.u8(v.bufPos);
      w.u32(v.interp);
      w.u8(v.envMode);
      w.u16(v.env);
      w.i32(v.out);
      w.u8(v.konDelay);
    }
    w.u32(this.counter);
    w.u16(this.noise);
    w.u32(this.echoPos);
    for (let i = 0; i < 8; i++) w.i32(this.echoHistL[i]);
    for (let i = 0; i < 8; i++) w.i32(this.echoHistR[i]);
    w.u8(this.echoHistPos);
  }

  loadState(r: StateReader): void {
    r.bytes(this.regs);
    for (const v of this.voices) {
      v.brrAddr = r.u32();
      v.brrOffset = r.u8();
      for (let i = 0; i < 12; i++) v.buf[i] = r.i32();
      v.bufPos = r.u8();
      v.interp = r.u32();
      v.envMode = r.u8();
      v.env = r.u16();
      v.out = r.i32();
      v.konDelay = r.u8();
    }
    this.counter = r.u32();
    this.noise = r.u16();
    this.echoPos = r.u32();
    for (let i = 0; i < 8; i++) this.echoHistL[i] = r.i32();
    for (let i = 0; i < 8; i++) this.echoHistR[i] = r.i32();
    this.echoHistPos = r.u8();
    this.outWrite = 0;
  }
}
