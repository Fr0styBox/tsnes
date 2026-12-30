/**
 * The page's half of a GameCube: stands in for the console, whose parts are in
 * two workers.
 *
 *   page  ---- orders fields -------->  gamecube-worker.ts   emulates
 *     ^  <---- "done", rumble, ... ----       |
 *     |                                       | pictures, through a channel
 *     |                                       v that doesn't touch the page
 *     '------- the canvas ------------  render-worker.ts     draws
 *
 * remote-n64.ts is the same for the N64, and explains how orders work. Here,
 * pictures never come to the page. It hands its canvas to the drawing worker
 * when the game starts ("offscreen canvas"), and from then on that worker
 * draws on it directly, however busy the page is.
 *
 * Who decides when a field is ordered? emu-host.ts, for all consoles. Read on
 * in gamecube-server.ts to see what happens to an order.
 *
 * ゲームキューブのうち、ページ側の半分。本体の代わりをするもので、実際の中身は
 * 2 つのワーカーにある。
 *
 *   ページ ---- フィールドの依頼 ------>  gamecube-worker.ts   エミュレートする
 *     ^    <---- "done"、振動など -----        |
 *     |                                        | 画像。ページを通らない
 *     |                                        v チャンネルで送る
 *     '------- キャンバス --------------  render-worker.ts     描画する
 *
 * remote-n64.ts は N64 用の同じもので、依頼の仕組みはそちらで説明している。違う
 * のは、画像がページに来ないこと。ゲームを始めるときに、ページは自分の
 * キャンバスを描画用のワーカーに渡す（「オフスクリーンキャンバス」、offscreen
 * canvas）。そのあとは、ページがどれだけ忙しくても、ワーカーがキャンバスに直接
 * 描く。
 *
 * フィールドをいつ依頼するかを決めるのは、すべてのゲーム機に共通の
 * emu-host.ts。依頼がどう処理されるかは、gamecube-server.ts を参照。
 */

import type { Feature, GfxView, MachineHandle, Meters } from "../../cores/machine";
import { GcButton, UNPLUGGED } from "../../cores/gamecube/pad";
import { parseGameCubeCheat } from "../../cores/gamecube/cheats/cheats";
import type { Cheat } from "../../cores/shared/cheats";
import type { AudioRing } from "../audio-ring";
import { RemoteCheats, WorkerFailure } from "../remote-n64";
import type { Condition, FieldReply, Now, Reply, Request, Saves } from "./gamecube-server";
import { Packer } from "./pack";
import type { NewLook, RenderMessage, Start } from "./render-worker";
import type { Look } from "./renderer";
import type { GameSource, SavedState } from "./session";

/** Pixels of the canvas: what a TV showed. The page stretches it.
 *  キャンバスのピクセル数。テレビに映っていた範囲にあたる。ページがこれを
 *  引き伸ばす。 */
const WIDTH = 640;
const HEIGHT = 480;

export class RemoteGameCube implements MachineHandle {
  readonly system = "gamecube" as const;
  readonly lacks: ReadonlySet<Feature> = new Set<Feature>(["measuring"]);
  readonly displayAspect = 4 / 3;
  readonly screenWidth = WIDTH;
  readonly screenHeight = HEIGHT;
  readonly framebuffer = null;
  readonly cheats = new RemoteCheats((cheats) => {
    this.cheatChanges++;
    this.post({ type: "cheats", cheats });
  });
  /** How often the player has changed the list. / プレイヤーが一覧を変えた回数。 */
  private cheatChanges = 0;
  /** Fields are ordered one by one, each at the moment when it should start.
   *  (The N64's are ordered when the display ticks. Its pictures come to the
   *  page and are shown at the next tick, so that is early enough.)
   *  フィールドは 1 つずつ、始まるべき時刻に依頼する。（N64 では、画面の更新に
   *  合わせて依頼する。画像はページに届いて次の更新で表示されるので、それで
   *  間に合う。） */
  readonly punctual = true;

  /** A field is done. / フィールドが終わった。 */
  onFrame: (frame: FieldReply & { busy: number }) => void = () => {};
  /** The game has saved: batteryRam() is new.
   *  ゲームがセーブし、batteryRam()の内容が新しくなった。 */
  onSaved: () => void = () => {};
  /** A cheat went wrong, and is off now. / チートが失敗し、オフになった。 */
  onCheatFailed: (message: string) => void = () => {};
  /** A field or a whole worker failed. / フィールドの処理か、ワーカー全体が失敗した。 */
  onCrash: (message: string) => void = () => {};

  /** Which controllers are shaking, a bit each.
   *  振動しているコントローラー。1 台につき 1 ビット。 */
  rumble = 0;
  /** How drawing goes, as text: updated every second.
   *  描画の様子を表す文字列。毎秒更新される。 */
  drawingReport = "";
  /** The latest totals from both workers: the game's come with a field, those
   *  about drawing every second.
   *  2 つのワーカーから届いた最新の累計。ゲーム側のものはフィールドと一緒に、
   *  描画側のものは毎秒届く。 */
  private totals: Meters = {};
  private drawingTotals: Meters = {};
  /** The console as it was when the game started. start() sets it before
   *  anybody else gets this object.
   *  ゲームが始まったときの本体の情報。start()が、このオブジェクトをほかに渡す
   *  前に設定する。 */
  private condition!: Condition;

  /** The console's settings, if a game has changed them.
   *  ゲームが変更した場合の、本体の設定。 */
  settings: Uint8Array | null = null;
  /** Has the game saved since it was started? / 開始してから、ゲームがセーブしたか。 */
  private saved = false;

  /** For the next order: two numbers for each controller (setButtons).
   *  次の依頼で送る値。コントローラーごとに 2 つの数（setButtons）。 */
  private readonly pads = [0, 0, UNPLUGGED, 0, UNPLUGGED, 0, UNPLUGGED, 0];
  /** As of the last field that is done. / 最後に終わったフィールドの時点での値。 */
  private count = 0;
  private fps = 60;
  /** When each field that isn't done yet was ordered.
   *  まだ終わっていない各フィールドを依頼した時刻。 */
  private readonly ordered: number[] = [];
  /** When the last answer came. / 最後の返事が来た時刻。 */
  private lastDone = 0;
  /** Requests that wait for an answer, by id. / 返事を待っている依頼。id で引く。 */
  private readonly waiting = new Map<number, { resolve: (v: never) => void; reject: (e: Error) => void }>();
  private nextId = 1;
  /** Messages to be sent, in order. Nearly always empty: see post().
   *  これから送るメッセージ。順番どおりに並ぶ。ほとんどの場合は空。post()を参照。 */
  private readonly outbox: Array<{ request: Request; transfer: Transferable[]; state?: Promise<SavedState> }> = [];
  private readonly packer = new Packer();

  private constructor(private readonly game: Worker, private readonly render: Worker, private readonly progress: (text: string) => void) {
    game.onmessage = (e: MessageEvent<Reply>) => this.receive(e.data);
    game.onerror = (e) => this.fail(e.message || "the GameCube's worker failed");
    render.onmessage = (e: MessageEvent<RenderMessage>) => {
      if (e.data.type === "failed") this.fail(`drawing: ${e.data.text}`);
      else if (e.data.type === "drawing") {
        this.drawingReport = e.data.text;
        if (e.data.meters) this.drawingTotals = e.data.meters;
      }
    };
    render.onerror = (e) => this.fail(e.message || "the worker that draws failed");
  }

  /**
   * Switch on a GameCube, with a canvas that nobody has drawn on yet.
   * `progress` is told what it's doing: the first seconds go into getting
   * ready. `started` gets a function that stops that.
   *
   * まだ何も描かれていないキャンバスを使って、ゲームキューブの電源を入れる。
   * 最初の数秒は準備にかかるので、いま何をしているかを `progress` に知らせる。
   * `started` には、それを中止する関数を渡す。
   */
  static async start(
    source: GameSource, canvas: HTMLCanvasElement, look: Look, progress: (text: string) => void, started: (stop: () => void) => void = () => {},
  ): Promise<RemoteGameCube> {
    // Vite recognizes this exact form and bundles the workers' code.
    // Vite はこの形をそのまま認識し、ワーカーのコードをまとめる。
    const game = new Worker(new URL("./gamecube-worker.ts", import.meta.url), { type: "module" });
    const render = new Worker(new URL("./render-worker.ts", import.meta.url), { type: "module" });
    const gc = new RemoteGameCube(game, render, progress);
    started(() => {
      gc.fail("stopped");
      gc.stop();
    });
    try {
      canvas.width = WIDTH;
      canvas.height = HEIGHT;
      // A channel has two ends, and what goes in at one comes out at the
      // other. Each worker gets an end, and from then on they talk to each
      // other without the page.
      // チャンネルには端が 2 つあり、片方から入れたものがもう片方から出てくる。
      // ワーカーが 1 つずつ持ち、そのあとはページを通さずに直接やり取りする。
      const { port1, port2 } = new MessageChannel();
      const offscreen = canvas.transferControlToOffscreen();
      const start: Start = { canvas: offscreen, pictures: port1, scale: 1, look };
      render.postMessage(start, [offscreen, port1]);
      gc.condition = await gc.ask<Condition>({ type: "start", id: 0, source, pictures: port2 }, [port2]);
      gc.count = gc.condition.count;
      gc.fps = gc.condition.fps;
      return gc;
    } catch (e) {
      gc.stop();
      throw e;
    }
  }

  /** How to draw from now on. / これからの描き方。 */
  setLook(look: Look): void {
    const message: NewLook = { look };
    this.render.postMessage(message);
  }

  /** Switch off. A worker doesn't have to be asked: whatever it's doing, it
   *  ends, and all of its memory is free again.
   *  電源を切る。ワーカーの了解は要らない。何をしていてもそこで終わり、使ってい
   *  たメモリもすべて解放される。 */
  stop(): void {
    this.onFrame = this.onCrash = this.onSaved = () => {};
    this.game.terminate();
    this.render.terminate();
    this.packer.stop();
  }

  /** Off and on again, for a movie: with an empty memory card, and a clock that always starts
   *  at the same time. Returns what the game had saved until then, if onSaved hasn't told yet.
   *  電源を入れ直す。ムービーのためのもので、メモリーカードは空になり、時計はいつも同じ時刻
   *  から始まる。それまでにゲームがセーブした内容を、onSaved でまだ知らせていなければ返す。 */
  async powerOn(): Promise<Saves | null> {
    const { cheatChanges } = this;
    const { saves, ...now } = await this.ask<Now & { saves: Saves | null }>({ type: "powerOn", id: 0 });
    this.adopt(now, cheatChanges);
    return saves;
  }

  get hash(): string {
    return this.condition.hash;
  }
  /** Which game this is, "GALE01". / ゲームの種類（"GALE01"）。 */
  get gameId(): string {
    return this.condition.id;
  }
  /** The memory card as it was after the last change.
   *  最後に変更されたあとのメモリーカード。 */
  get card(): Uint8Array {
    return this.condition.card;
  }
  get title(): string {
    return this.condition.title;
  }
  get warning(): string | null {
    return this.condition.warning;
  }

  // ---- fields / フィールド -----------------------------------------------------------

  /** Fields ordered but not done yet. / 依頼して、まだ終わっていないフィールドの数。 */
  get inFlight(): number {
    return this.ordered.length;
  }

  /** Have a field emulated, with the buttons as they are now. `began`: when it
   *  should start, in this page's time, or null if its picture should be
   *  shown as soon as there is one. (Each thread's performance.now() counts
   *  from when that thread began, so to be understood by others, the time is
   *  sent as milliseconds since 1970.)
   *  いまのボタンの状態で、1 フィールドをエミュレートさせる。`began` は、始まる
   *  はずの時刻をこのページの時計で表したもの。画像ができしだい表示してよければ
   *  null。（performance.now()はスレッドごとに、そのスレッドが始まったときから
   *  数える。ほかのスレッドにも通じるように、1970 年からのミリ秒に直して
   *  送る。） */
  order(what: { sound: boolean; began: number | null; meters: boolean }): void {
    this.ordered.push(performance.now());
    const began = what.began === null ? 0 : performance.timeOrigin + what.began;
    this.post({ type: "run", pads: [...this.pads], sound: what.sound, began, meters: what.meters });
  }

  /**
   * Send a message. It normally leaves at once. But a save state has to be unpacked before it
   * can be loaded, and may itself still be on its way here. Such a message comes with a
   * promise, and everything behind it has to wait, or it would overtake.
   *
   * メッセージを送る。普段はすぐに送られる。ただし、ステートは展開しないと読み込めず、それ
   * 自体がまだこちらに向かっている途中のこともある。そのようなメッセージには promise が付
   * き、後ろにあるものはすべて待つ。待たないと、追い越してしまう。
   */
  private post(request: Request, transfer: Transferable[] = [], state?: Promise<SavedState>): void {
    this.outbox.push({ request, transfer, state });
    if (this.outbox.length === 1) void this.emptyOutbox();
  }
  /** An async function runs like any other until its first `await`.
   *  async 関数は、最初の `await` までは普通の関数と同じように実行される。 */
  private async emptyOutbox(): Promise<void> {
    const { outbox } = this;
    while (outbox.length > 0) {
      const { request, transfer, state } = outbox[0];
      try {
        if (state && request.type === "load") {
          request.state = await state;
          transfer.push(request.state.core.buffer as ArrayBuffer);
        }
        this.game.postMessage(request, transfer);
      } catch (e) {
        if ("id" in request) this.settle(request.id)?.reject(e instanceof Error ? e : new Error(String(e)));
      }
      outbox.shift();
    }
  }
  /** Send one that is answered. / 返事のある依頼を送る。 */
  private ask<T>(request: Extract<Request, { id: number }>, transfer: Transferable[] = [], state?: Promise<SavedState>): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.post({ ...request, id }, transfer, state);
    });
  }

  /** The console has jumped to another time. `cheatChanges` is from when that was ordered.
   *  本体が別の時点に移った。`cheatChanges` は、それを依頼したときの値。 */
  private adopt({ count, fps, card, cheats }: Now, cheatChanges: number): void {
    this.count = count;
    this.fps = fps;
    this.condition.card = card;
    // Unless the player has changed the list in the meantime: that arrived there afterwards,
    // so it's what counts. (Not refresh(): this came from there.)
    // ただし、その間にプレイヤーが一覧を変えていれば、それは後から向こうに届いているので、
    // そちらが有効。（refresh()はしない。向こうから来たものなので。）
    if (cheatChanges === this.cheatChanges) this.cheats.cheats = cheats;
    this.rumble = 0;
  }

  private receive(reply: Reply): void {
    switch (reply.type) {
      case "frame": {
        const now = performance.now();
        // How long the worker had it, if it started right after the last one.
        // ワーカーが処理にかけた時間。前のフィールドのすぐあとに始めたと
        // みなす。
        const busy = now - Math.max(this.ordered.shift() ?? now, this.lastDone);
        this.lastDone = now;
        this.count = reply.count;
        this.fps = reply.fps;
        this.rumble = reply.rumble;
        if (reply.meters) this.totals = reply.meters;
        this.onFrame({ ...reply, busy });
        return;
      }
      case "saved":
        this.condition.card = reply.card;
        this.settings = reply.settings;
        this.saved = true;
        this.onSaved();
        return;
      case "cheatFailed": {
        const cheat = this.cheats.cheats.find((c) => c.source === reply.source);
        if (cheat) cheat.enabled = false;
        this.onCheatFailed(`the cheat "${cheat?.label ?? reply.source}" was switched off: ${reply.reason}`);
        return;
      }
      case "progress":
        this.progress(reply.text);
        return;
      case "done":
        this.settle(reply.id)?.resolve(reply.value as never);
        return;
      case "failed":
        if (reply.id !== null) this.settle(reply.id)?.reject(new Error(reply.message));
        else {
          this.ordered.shift();
          this.onCrash(reply.message);
        }
    }
  }

  /** The request with this id is answered: who was waiting for it?
   *  この id の依頼に返事が来た。待っていた相手を返す。 */
  private settle(id: number): { resolve: (v: never) => void; reject: (e: Error) => void } | undefined {
    const waiting = this.waiting.get(id);
    this.waiting.delete(id);
    return waiting;
  }

  /** A worker is gone: whoever is waiting for it must not wait forever.
   *  ワーカーが動かなくなった。返事を待っている側を、いつまでも待たせないように
   *  する。 */
  private fail(message: string): void {
    for (const { reject } of this.waiting.values()) reject(new WorkerFailure(message));
    this.waiting.clear();
    this.ordered.length = 0;
    this.onCrash(message);
  }

  // ---- what every console can do / どのゲーム機にもある機能 ----------------------------

  nominalFps(): number {
    return this.fps;
  }
  frameCount(): number {
    return this.count;
  }
  reset(): void {
    this.post({ type: "reset" });
  }
  setButtons(player: number, buttons: number, more = 0): void {
    this.pads[2 * (player & 3)] = buttons >>> 0;
    this.pads[2 * (player & 3) + 1] = more >>> 0;
  }
  getButtons(player: number): number {
    return this.pads[2 * (player & 3)];
  }
  buttonTable(): Readonly<Record<string, number>> {
    return GcButton;
  }
  setAudio(ring: AudioRing | null, sampleRate: number): void {
    this.post({ type: "audio", ring: ring?.buffer ?? null, sampleRate });
  }

  /** Memory is in the worker, and too big to be sent for each field.
   *  メモリはワーカーの側にあり、フィールドごとに送るには大きすぎる。 */
  peek(): number {
    return 0;
  }
  pokeRam(): void {}
  gfxView(): GfxView | null {
    return null;
  }
  /** Null until the game saves: before that, there's nothing to store.
   *  ゲームがセーブするまでは null。それまでは保存するものがない。 */
  batteryRam(): Uint8Array | null {
    return this.saved ? this.condition.card : null;
  }

  /** As of the last field that was ordered. / 最後に依頼したフィールドの時点のステート。 */
  async saveState(): Promise<Uint8Array> {
    return this.packer.pack(await this.ask<SavedState>({ type: "save", id: 0 }));
  }
  /** Takes effect before the next field that is ordered. / 次に依頼するフィールドの前に反映される。 */
  async loadState(data: Uint8Array | Promise<Uint8Array>): Promise<void> {
    const state = Promise.resolve(data).then((file) => this.packer.unpack(file));
    const nothing = new Uint8Array(0);
    const { cheatChanges } = this;
    this.adopt(await this.ask<Now>({ type: "load", id: 0, state: { core: nothing, images: nothing } }, [], state), cheatChanges);
  }

  parseCheatInput(input: string, label?: string): Cheat {
    return parseGameCubeCheat(input, label, this.cheats.cheats);
  }

  meters(): Meters {
    return { ...this.totals, ...this.drawingTotals };
  }

  statusText(): string {
    const { id, version } = this.condition;
    if (!id) return "program";
    return `${id} v1.${String(version).padStart(2, "0")}`;
  }
}
