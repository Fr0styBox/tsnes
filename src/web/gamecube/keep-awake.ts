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
 */

/** How the screen is kept on, or null if it isn't. */
export type Method = "wake lock" | "video" | null;

export class KeepAwake {
  private lock: WakeLockSentinel | null = null;
  private video: HTMLVideoElement | null = null;
  /** Draws the video's pictures. */
  private timer = 0;
  /** Between start() and stop(). */
  private active = false;

  /** Call this when a button was pressed: a page that nobody has touched may
   *  not be allowed to play videos. */
  async start(): Promise<Method> {
    this.active = true;
    document.addEventListener("visibilitychange", this.again);
    // Without the API, get to play() before the first `await`: after one, it
    // may no longer count as the answer to a button.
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

  /** The first choice. */
  private async request(): Promise<boolean> {
    try {
      const lock = await navigator.wakeLock.request("screen");
      if (this.active) this.lock = lock;
      else void lock.release(); // stopped in the meantime
      return true;
    } catch {
      return false; // for example when saving power
    }
  }

  /** The browser takes the lock away, and pauses videos, when the page is
   *  no longer in front. Ask again when it comes back. */
  private readonly again = (): void => {
    if (document.hidden) return;
    if (this.video) void this.video.play().catch(() => {});
    else if (this.lock) void this.request();
  };

  /** The second choice. */
  private async play(): Promise<boolean> {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 16;
    const context = canvas.getContext("2d");
    if (!context || !canvas.captureStream) return false;
    // A stream gets a new picture only when something is drawn. One per
    // second is enough, and next to nothing compared to what is measured.
    let n = 0;
    const draw = (): void => {
      context.fillStyle = n++ % 2 ? "#777" : "#888";
      context.fillRect(0, 0, 16, 16);
    };
    draw();
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true; // iPhones would show it on the full screen
    video.srcObject = canvas.captureStream();
    // It has to be on the screen, or it doesn't count.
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
