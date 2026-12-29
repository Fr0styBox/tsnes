/**
 * The game's sound on its way out, in the game's worker; and, for the test
 * page, the clock that the game runs by. (In the app, the page decides when
 * each field starts, in the same way: emu-host.ts.)
 *
 * The audio thread takes samples at a rate that nothing can change, and if
 * there are none, everybody hears it. So the game follows the sound: before
 * each field, it looks how much is still waiting to be played, and if that's
 * more than TARGET, it waits. The computer's own clock would run a tiny bit
 * faster or slower than the speaker's, and after some minutes there would be
 * too much sound or too little.
 *
 * TARGET is a compromise. It's how long a field may take without a gap in
 * the sound, but also how much later one hears what one sees.
 *
 * Where it goes: the core delivers a piece of sound every few milliseconds
 * (onSound); it's converted to the speaker's rate, and written into a ring of
 * memory that this thread shares with the audio thread (audio-ring.ts), which
 * takes it from there (public/audio-worklet.js). No message is sent for that,
 * and the page has nothing to do with it.
 *
 * ゲームの音声の出口。ゲームを動かすワーカーの中にある。テストページでは、
 * ゲームを進める時計の役割も果たす。（アプリでは、各フィールドを始める時刻を
 * ページが同じ方法で決める。emu-host.ts を参照。）
 *
 * オーディオスレッドがサンプルを取り出す速さは、何をしても変えられない。
 * サンプルがなくなれば、誰の耳にもわかる。そこで、ゲームのほうを音声に
 * 合わせる。各フィールドの前に、再生待ちの音声がどれだけあるかを調べ、TARGET
 * より多ければ待つ。コンピューターの時計は、スピーカーの時計よりわずかに速いか
 * 遅い。そちらに合わせると、数分後には音声が余るか足りなくなる。
 *
 * TARGET は 2 つの条件の兼ね合いで決めた値。フィールドの処理がこの長さまで
 * なら、音声は途切れない。その一方で、音はこの長さだけ画面より遅れて聞こえる。
 *
 * 音声の流れは次のとおり。コアは数ミリ秒ごとに音声の断片を渡してくる
 * （onSound）。それをスピーカーのサンプリング周波数に変換し、このスレッドと
 * オーディオスレッドが共有するリングバッファに書き込む（audio-ring.ts）。
 * オーディオスレッドはそこから取り出す（public/audio-worklet.js）。そのための
 * メッセージは送らず、ページも関わらない。
 */

import type { GameCube } from "../../cores/gamecube/gamecube";
import { RateConverter } from "../../cores/gamecube/sound/rate";
import { AudioRing } from "../audio-ring";

/** Milliseconds of sound that are waiting when a field starts. This has to be
 *  more than the 40 which the audio thread wants to have before it starts to
 *  play (audio-worklet.js). Otherwise, it and the game would wait for each
 *  other forever.
 *  フィールドを始めるときに残しておく、再生待ちの音声（ミリ秒）。
 *  オーディオスレッドが再生を始める前にためておく 40 ms より多くなければなら
 *  ない（audio-worklet.js）。そうでないと、オーディオスレッドとゲームが互いを
 *  永久に待つことになる。 */
const TARGET = 50;
/** If nothing is played for this long although there is enough, the sound is
 *  off, as during a phone call. Then the computer's clock has to do.
 *  十分にあるのに、この時間だけ何も再生されなければ、通話中のように音声が止
 *  まっているとみなす。そのときはコンピューターの時計で間に合わせる。 */
const SILENT = 300;
/** What is kept meanwhile, for when it's on again.
 *  その間、音声が戻ったときのために残しておく量。 */
const MOST = 2 * TARGET;

export class SoundOut {
  /** Null if this page may not share memory with the audio thread. Then the
   *  sound has to be sent there, and waits in `kept` until somebody does.
   *  このページがオーディオスレッドとメモリを共有できなければ null。その場合、
   *  音声は誰かが送るまで `kept` で待つ。 */
  private readonly ring: AudioRing | null;
  private kept: Float32Array<ArrayBuffer>[] = [];
  /** Is it going to be heard? In fast-forward, only a part of it is.
   *  この音声は再生されるか。早送りのときは一部だけになる。 */
  on = true;
  /** From the game's rate (32 or 48 kHz) to the speaker's.
   *  ゲームのサンプリング周波数（32 か 48 kHz）から、スピーカーのものに変換
   *  する。 */
  private readonly converter = new RateConverter();
  /** Pairs of samples (left and right) that went into the ring so far, those
   *  of them that were played at the last look, and when that last changed.
   *  これまでにリングに書き込んだサンプルの組（左と右）の数、そのうち前回調べた
   *  ときまでに再生された数、その数が最後に変わった時刻。 */
  private pushed = 0;
  private played = 0;
  private playedAt = -Infinity;
  /** Nobody is playing it. / 誰も再生していない。 */
  private off = false;
  /** For gaps(). / gaps()で使う。 */
  private gapsBefore = 0;

  constructor(gc: GameCube, buffer: SharedArrayBuffer | null, private readonly rate: number) {
    this.ring = buffer && new AudioRing(buffer);
    gc.dsp.onSound = (samples, count, from) => {
      if (!this.on) return;
      const n = this.converter.convert(samples, count, from, this.rate);
      if (!this.ring) {
        this.kept.push(this.converter.out.slice(0, 2 * n)); // a copy: `out` is used again
                                                            // コピーする。`out` はまた使われるため
        return;
      }
      // Nothing left: the game was too late. If it still is, each piece would
      // be played as soon as it comes, with gaps in between, which crackles.
      // One longer gap is better, until there's enough again; flush() does
      // that (audio-worklet.js).
      // 残りがない。ゲームが間に合わなかったということ。まだ遅れているなら、
      // 断片が届くたびにすぐ再生され、間にすき間ができて、プツプツしたノイズに
      // なる。それよりは、十分にたまるまで長めに一度だけ途切れるほうがよい。
      // flush()がそうする（audio-worklet.js）。
      if (this.pushed && !this.ring.waiting) this.ring.flush();
      this.ring.push(this.converter.out, n);
      this.pushed += n;
    };
  }

  /** What was kept since the last call: left and right in turn.
   *  前回の呼び出しからためておいた分。左と右が交互に並ぶ。 */
  take(): Float32Array<ArrayBuffer> | null {
    const { kept } = this;
    if (!kept.length) return null;
    const all = new Float32Array(kept.reduce((n, part) => n + part.length, 0));
    let at = 0;
    for (const part of kept) {
      all.set(part, at);
      at += part.length;
    }
    this.kept = [];
    return all;
  }

  /** When the next field should start: when the sound that is waiting has
   *  gone down to TARGET. NaN if the sound is off. Can be in the past, if the
   *  game is late. In milliseconds, like `now`.
   *  次のフィールドを始める時刻。再生待ちの音声が TARGET まで減る時点にあたる。
   *  音声が止まっていれば NaN。ゲームが遅れていれば、過去の時刻になることも
   *  ある。単位は `now` と同じミリ秒。 */
  next(now: number): number {
    const { ring } = this;
    if (!ring) return NaN;
    const waiting = ring.waiting;
    const played = this.pushed - waiting;
    const ms = (1000 * waiting) / this.rate;
    if (played !== this.played) {
      this.played = played;
      this.playedAt = now;
      this.off = false;
    }
    // After a gap, and at the start, the audio thread waits until enough has
    // collected. That doesn't mean that the sound is off: it's our turn. If it
    // were taken for that, what there is would be thrown away below, so there
    // would never be enough again, and no sound for the rest of the game.
    // 途切れたあとと再生の開始時、オーディオスレッドは十分にたまるまで待つ。
    // これは音声が止まっているのではなく、こちらが書き込む番だということ。止
    // まっているとみなすと、いまある分が下で捨てられてしまい、いつまでも十分に
    // たまらず、ゲームが終わるまで音が出なくなる。
    if (ms < TARGET) this.playedAt = now;
    if (now - this.playedAt > SILENT) this.off = true;
    if (!this.off) return now + ms - TARGET;
    // The game goes on without being heard. Forget the older sound, or one
    // would hear it when the sound is on again, late.
    // ゲームは音を出さずに進む。古い音声は捨てる。残しておくと、音声が戻った
    // ときに遅れて聞こえてしまう。
    if (ms > MOST) {
      ring.flush();
      this.played = this.pushed;
    }
    return NaN;
  }

  /** Times the sound broke off, from the start. / 開始から、音声が途切れた回数。 */
  get allGaps(): number {
    return this.ring?.gaps ?? 0;
  }
  /** The same since the last call. / 同じ値の、前回の呼び出しからの分。 */
  gaps(): number {
    const all = this.allGaps;
    const n = all - this.gapsBefore;
    this.gapsBefore = all;
    return n;
  }
}
