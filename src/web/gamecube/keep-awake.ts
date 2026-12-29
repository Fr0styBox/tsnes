/**
 * Keep the screen on during a test of several minutes. When a phone turns
 * its screen off, it also slows down or stops the page.
 *
 * There is an API for this, the screen wake lock. But browsers offer it only
 * to secure pages, and a page that a phone loads from a computer in the same
 * network, http://192.168..., isn't one. Browsers do keep the screen on
 * while a video is playing, on any page. So that is the second choice: a
 * video of a few pixels. It needs no file, as a canvas can be turned into a
 * live stream.
 *
 * 何分もかかるテストの間、画面をつけたままにする。スマートフォンは画面が消える
 * と、ページも遅くしたり止めたりする。
 *
 * そのための API に、Screen Wake Lock（画面の消灯を防ぐ機能）がある。しかし
 * ブラウザがこれを使わせるのは、セキュアなページだけ。スマートフォンが同じ
 * ネットワークのコンピューターから読み込むページ（http://192.168...）はセキュア
 * ではない。一方、動画の再生中は、どのページでも画面がついたままになる。
 * そこで、2 つ目の方法として数ピクセルの動画を再生する。キャンバスはライブ映像
 * のストリームに変換できるので、ファイルは必要ない。
 */

/** How the screen is kept on, or null if it isn't.
 *  画面をつけたままにしている方法。できていなければ null。 */
export type Method = "wake lock" | "video" | null;

export class KeepAwake {
  private lock: WakeLockSentinel | null = null;
  private video: HTMLVideoElement | null = null;
  /** Draws the video's pictures. / 動画の画像を描くタイマー。 */
  private timer = 0;
  /** Between start() and stop(). / start()から stop()までの間 true。 */
  private active = false;

  /** Call this when a button was pressed: a page that nobody has touched may
   *  not be allowed to play videos.
   *  ボタンが押されたときに呼ぶこと。誰も触れていないページは、動画の再生を許さ
   *  れないことがある。 */
  async start(): Promise<Method> {
    this.active = true;
    document.addEventListener("visibilitychange", this.again);
    // Without the API, get to play() before the first `await`: after one, it
    // may no longer count as the answer to a button.
    // API がないときは、最初の `await` より前に play()まで進む。`await` のあと
    // では、ボタンへの反応とみなされなくなることがある。
    if (navigator.wakeLock && (await this.request())) return "wake lock";
    return (await this.play()) ? "video" : null;
  }

  stop(): void {
    this.active = false;
    document.removeEventListener("visibilitychange", this.again);
    void this.lock?.release();
    this.lock = null;
    clearInterval(this.timer);
    this.video?.remove();
    this.video = null;
  }

  /** The first choice. / 1 つ目の方法。 */
  private async request(): Promise<boolean> {
    try {
      const lock = await navigator.wakeLock.request("screen");
      if (this.active) this.lock = lock;
      else void lock.release(); // stopped in the meantime / その間に stop()が呼ばれた
      return true;
    } catch {
      return false; // for example when saving power / たとえば省電力モードのとき
    }
  }

  /** The browser takes the lock away, and pauses videos, when the page is
   *  no longer in front. Ask again when it comes back.
   *  ページが前面でなくなると、ブラウザはロックを解除し、動画も一時停止する。
   *  前面に戻ったら、もう一度要求する。 */
  private readonly again = (): void => {
    if (document.hidden) return;
    if (this.video) void this.video.play().catch(() => {});
    else if (this.lock) void this.request();
  };

  /** The second choice. / 2 つ目の方法。 */
  private async play(): Promise<boolean> {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 16;
    const context = canvas.getContext("2d");
    if (!context || !canvas.captureStream) return false;
    // A stream gets a new picture only when something is drawn. One per
    // second is enough, and next to nothing compared to what is measured.
    // ストリームに新しい画像が入るのは、何かを描いたときだけ。1 秒に 1 枚で足
    // り、測定しているものに比べれば負荷はないに等しい。
    let n = 0;
    const draw = (): void => {
      context.fillStyle = n++ % 2 ? "#777" : "#888";
      context.fillRect(0, 0, 16, 16);
    };
    draw();
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true; // iPhones would show it on the full screen
                              // 指定しないと、iPhone では全画面で表示される
    video.srcObject = canvas.captureStream();
    // It has to be on the screen, or it doesn't count.
    // 画面に出ていないと、再生中とみなされない。
    video.style.cssText = "position: fixed; right: 0; bottom: 0; width: 8px; height: 8px";
    document.body.append(video);
    this.video = video;
    this.timer = window.setInterval(draw, 1000);
    try {
      await video.play();
      return true;
    } catch {
      return false;
    }
  }
}
