/**
 * The page's half of an N64 that runs in a worker: stands in for the console
 * and passes everything on. n64-server.ts explains the setup and has the
 * other half.
 *
 * It offers what the page and plugins expect from any console, except for
 * runFrame(): frames are ordered with order() and arrive later, through
 * onFrame. Reading is answered here, from shared memory or the latest copy.
 * Changes are sent, and take effect between the frames ordered before and
 * after them.
 *
 * ワーカーで動く N64 の、ページ側の部分。ゲーム機の代わりとしてふるまい、すべて
 * をワーカーに伝える。全体の仕組みの説明と、もう一方の部分は n64-server.ts に
 * ある。
 *
 * ページやプラグインがどのゲーム機にも期待する機能を備えている。例外は
 * runFrame()で、フレームは order()で依頼し、結果は後で onFrame に届く。読み取り
 * には、共有メモリか最新のコピーを使ってここで答える。変更はワーカーに送られ、
 * その前に依頼したフレームと後に依頼したフレームの間で反映される。
 */

import type { GfxView, MachineHandle, Meters } from "../cores/machine";
import { parseN64Cheat } from "../cores/n64/cheats";
import { chooseHardware, describeHardware, type Hardware, hardwareFor, type N64Choice } from "../cores/n64/library";
import { RDRAM_SIZE, SPMEM_BASE } from "../cores/n64/memory";
import { N64Button } from "../cores/n64/n64";
import { type N64Rom, parseN64Rom } from "../cores/n64/rom";
import { type Cheat, CheatEngine } from "../cores/shared/cheats";
import type { AudioRing } from "./audio-ring";
import type { Condition, FrameReply, Picture, Reply, Request, RunRequest } from "./n64-server";

/** The parts of the browser's Worker used here. Tests bring their own.
 *  ブラウザの Worker のうち、ここで使う部分。テストでは独自のものを使う。 */
export interface WorkerLike {
  postMessage(message: Request, transfer: Transferable[]): void;
  onmessage: ((e: MessageEvent<Reply>) => void) | null;
  onerror: ((e: ErrorEvent) => void) | null;
  terminate(): void;
}

/** The worker itself didn't start or died; the ROM may be fine.
 *  ワーカー自体が起動しなかったか、途中で止まった。ROM には問題がないかもしれ
 *  ない。 */
export class WorkerFailure extends Error {}

/** The list of cheats, kept here for the page and sent on when it changes.
 *  チートの一覧。ページのためにここに持ち、変わるたびにワーカーに送る。 */
export class RemoteCheats extends CheatEngine {
  constructor(private readonly changed: (cheats: Cheat[]) => void) {
    super();
  }

  override refresh(): void {
    super.refresh();
    this.changed(this.cheats);
  }
}

/** Pictures waiting to be shown, at most. / 表示を待つ画像の最大枚数。 */
const MAX_PICTURES = 2;

export class RemoteN64 implements MachineHandle {
  readonly system = "n64" as const;
  readonly displayAspect = 4 / 3;
  readonly cheats: CheatEngine;

  /** A frame is done. / フレームが 1 つ終わった。 */
  onFrame: (frame: FrameReply & { busy: number }) => void = () => {};
  /** A frame or the whole worker failed. / フレームの実行か、ワーカー全体が失敗した。 */
  onCrash: (message: string) => void = () => {};

  /** What is on the cartridge and in the controllers.
   *  カートリッジに載っているものと、コントローラーに差してあるもの。 */
  hardware: Hardware;
  readonly soldWith: Hardware;
  /** Which controllers are shaking, a bit each.
   *  どのコントローラーが振動しているか。1 ビットずつ。 */
  rumble = 0;

  private readonly rom: N64Rom;
  private readonly pads = [0, 0, 0, 0];
  private count = 0;
  private fps = 60;
  private battery: Uint8Array | null = null;
  /** As of the last frame that came with them.
   *  累計。これが付いてきた最後のフレームの時点での値。 */
  private totals: Meters = {};
  /** RDRAM, then SP memory, in host-order words (cores/n64/memory.ts).
   *  RDRAM、続いて SP のメモリ。ワード内のバイト順はホストのもの
   *  （cores/n64/memory.ts）。 */
  private ram = new Uint8Array(0);

  private shown: Picture = { pixels: new Uint32Array(320 * 240).fill(0xff000000), width: 320, height: 240 };
  private readonly pictures: Picture[] = [];
  private spare: ArrayBuffer[] = [];

  /** When each frame that isn't done yet was ordered.
   *  まだ終わっていないフレームを、それぞれいつ依頼したか。 */
  private readonly ordered: number[] = [];
  private lastDone = 0;

  private nextId = 1;
  private readonly waiting = new Map<number, { resolve: (v: never) => void; reject: (e: Error) => void }>();
  /** Messages to be sent, in order. Nearly always empty: see post().
   *  送信待ちのメッセージ。送る順に並ぶ。ほとんどの場合は空（post()を参照）。 */
  private readonly outbox: Array<{ request: Request; transfer: Transferable[]; state?: Promise<Uint8Array> }> = [];

  private constructor(private readonly worker: WorkerLike, rom: Uint8Array, private readonly shared: boolean) {
    this.rom = parseN64Rom(rom);
    this.hardware = this.soldWith = hardwareFor(this.rom);
    this.cheats = new RemoteCheats((cheats) => this.post({ type: "cheats", cheats }));
    worker.onmessage = (e) => this.receive(e.data);
    worker.onerror = (e) => this.fail(e.message || "the N64's worker failed");
  }

  /**
   * Switch on an N64 in `worker`. `shared`: share memory with it, which only
   * works on a cross-origin isolated page. Throws WorkerFailure if there is
   * something wrong with the worker, and other errors for the ROM.
   *
   * `worker` の中で N64 の電源を入れる。`shared`: ワーカーとメモリを共有する。
   * クロスオリジン分離されたページでしか使えない。ワーカーに問題があれば
   * WorkerFailure を、ROM に問題があれば別の例外を投げる。
   */
  static async start(
    worker: WorkerLike,
    rom: Uint8Array,
    battery: Uint8Array | null,
    shared: boolean,
    hardware: N64Choice = {},
  ): Promise<RemoteN64> {
    try {
      const n64 = new RemoteN64(worker, rom, shared);
      await n64.powerOn(battery, rom, hardware);
      return n64;
    } catch (e) {
      worker.terminate();
      throw e;
    }
  }

  /** Off and on again: for movies, which start from power-on.
   *  電源を入れ直す。電源投入から始まるムービーのために使う。 */
  async powerOn(
    battery: Uint8Array | null = null,
    rom: Uint8Array | null = null,
    hardware: N64Choice = {},
  ): Promise<void> {
    this.hardware = chooseHardware(this.soldWith, hardware);
    this.adopt(await this.ask<Condition>({ type: "start", id: 0, rom, battery, shared: this.shared, hardware }));
  }

  stop(): void {
    this.worker.terminate();
    this.onFrame = this.onCrash = () => {};
  }

  // ---- frames / フレーム -----------------------------------------------------------

  /** Frames ordered but not done yet. / 依頼したが、まだ終わっていないフレームの数。 */
  get inFlight(): number {
    return this.ordered.length;
  }

  /** Have a frame emulated, with the buttons as they are now.
   *  今のボタンの状態で、1 フレームのエミュレーションを依頼する。 */
  order(what: Pick<RunRequest, "sound" | "picture" | "skip"> & { watched: boolean; meters?: boolean }): void {
    this.ordered.push(performance.now());
    const { spare } = this;
    this.spare = [];
    this.post(
      {
        type: "run",
        pads: [...this.pads],
        sound: what.sound,
        picture: what.picture,
        skip: what.skip,
        ram: what.watched && !this.shared,
        meters: what.meters === true,
        spare,
      },
      spare,
    );
  }

  /** Move on to the next picture, if one is waiting. Call it once per screen
   *  refresh: heavy and light frames often take turns, and are done at 25,
   *  28, 53, 56 ms... Showing one per refresh turns that back into an even
   *  rhythm.
   *  次の画像が待っていれば、それに進む。画面の更新ごとに 1 回呼ぶこと。重い
   *  フレームと軽いフレームは交互に来ることが多く、25、28、53、56 ms……のような
   *  時点で終わる。更新ごとに 1 枚ずつ表示すれば、間隔がそろう。 */
  nextPicture(): boolean {
    while (this.pictures.length > MAX_PICTURES) this.recycle(this.pictures.shift()!);
    const next = this.pictures.shift();
    if (!next) return false;
    this.recycle(this.shown);
    this.shown = next;
    return true;
  }

  /** Skip to the newest picture. / 最新の画像まで飛ばす。 */
  latestPicture(): boolean {
    let any = false;
    while (this.nextPicture()) any = true;
    return any;
  }

  private recycle(picture: Picture): void {
    if (this.spare.length < 4) this.spare.push(picture.pixels.buffer);
  }

  // ---- messages / メッセージ -------------------------------------------------------

  /**
   * Send a message. It normally leaves at once. But a plugin may load a state
   * that is itself still on its way here; such a message comes with a promise
   * for the state, and everything behind it has to wait, or it would overtake.
   *
   * メッセージを送る。普段はすぐに送信される。ただし、プラグインが、まだここに
   * 届いていないステートを読み込もうとする場合がある。そのようなメッセージには
   * ステートの Promise が付いてくる。後に続くメッセージは、追い越してしまわない
   * ように、すべて待たせなければならない。
   */
  private post(request: Request, transfer: Transferable[] = [], state?: Promise<Uint8Array>): void {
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
        if (state && request.type === "load") request.state = await state;
        this.worker.postMessage(request, transfer);
      } catch (e) {
        if ("id" in request) this.settle(request.id)?.reject(e instanceof Error ? e : new Error(String(e)));
      }
      outbox.shift();
    }
  }

  /** Post a request that gets an answer. / 返事のある要求を送る。 */
  private ask<T>(request: Extract<Request, { id: number }>, state?: Promise<Uint8Array>): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.post({ ...request, id }, [], state);
    });
  }

  private settle(id: number): { resolve: (v: never) => void; reject: (e: Error) => void } | undefined {
    const waiting = this.waiting.get(id);
    this.waiting.delete(id);
    return waiting;
  }

  private receive(reply: Reply): void {
    if (reply.type === "frame") {
      const now = performance.now();
      // How long the worker had it, if it started right after the last one.
      // 前のフレームの直後に始めたとして、ワーカーがこのフレームにかけた時間。
      const busy = now - Math.max(this.ordered.shift() ?? now, this.lastDone);
      this.lastDone = now;
      this.count = reply.count;
      this.fps = reply.fps;
      this.rumble = reply.rumble;
      if (reply.picture) this.pictures.push(reply.picture);
      if (reply.battery) this.battery = reply.battery;
      if (reply.meters) this.totals = reply.meters;
      if (reply.ram) {
        this.spare.push(this.ram.buffer as ArrayBuffer);
        this.ram = reply.ram;
      }
      this.onFrame({ ...reply, busy });
      return;
    }
    const { id } = reply;
    if (id === null) {
      this.ordered.shift();
      if (reply.type === "failed") this.onCrash(reply.message);
      return;
    }
    if (reply.type === "done") this.settle(id)?.resolve(reply.value as never);
    else this.settle(id)?.reject(new Error(reply.message));
  }

  /** The worker is gone: whoever is waiting for it must not wait forever.
   *  ワーカーがいなくなった。返事を待っている処理を、永遠に待たせてはならない。 */
  private fail(message: string): void {
    for (const { reject } of this.waiting.values()) reject(new WorkerFailure(message));
    this.waiting.clear();
    this.ordered.length = 0;
    this.onCrash(message);
  }

  private adopt(c: Condition): void {
    this.count = c.count;
    this.fps = c.fps;
    this.rumble = 0;
    this.ram = c.ram as Uint8Array<ArrayBuffer>;
    this.battery = c.battery;
    this.cheats.cheats = c.cheats; // not refresh(): this came from there
                                   // refresh()は使わない。ワーカーから来た内容なので
    this.pictures.length = 0;
    this.pictures.push(c.picture);
  }

  // ---- what every console can do / どのゲーム機にも共通の機能 ------------------------

  get screenWidth(): number {
    return this.shown.width;
  }

  get screenHeight(): number {
    return this.shown.height;
  }

  get framebuffer(): Uint32Array {
    return this.shown.pixels;
  }

  nominalFps(): number {
    return this.fps;
  }

  frameCount(): number {
    return this.count;
  }

  reset(): void {
    this.post({ type: "reset" });
  }

  setButtons(player: number, buttons: number): void {
    this.pads[player & 3] = buttons >>> 0;
  }

  getButtons(player: number): number {
    return this.pads[player & 3];
  }

  buttonTable(): Readonly<Record<string, number>> {
    return N64Button;
  }

  /** RAM, SP memory and the cartridge. Hardware registers are out of reach
   *  from here and read as 0.
   *  RAM、SP のメモリ、カートリッジ。ハードウェアレジスタにはここから届かない
   *  ので、0 が読める。 */
  peek(addr: number): number {
    let phys = addr >>> 0;
    if (phys >= 0x80000000 && phys < 0xc0000000) phys &= 0x1fffffff;
    if (phys < RDRAM_SIZE) return this.ram[phys ^ 3];
    if (phys >= 0x04000000 && phys < 0x04002000) return this.ram[SPMEM_BASE + ((phys & 0x1fff) ^ 3)];
    if (phys >= 0x10000000) return this.rom.data[phys - 0x10000000] ?? 0;
    return 0;
  }

  /** RDRAM only. The write is made by the worker, which has to throw away
   *  any code it compiled from there; while it is idle, also here, so that
   *  reading it back works right away.
   *  RDRAM だけが対象。書き込みはワーカーが行う。書き込んだ場所のコードを
   *  コンパイルしていた場合、それを捨てる必要があるため。ワーカーが何もしてい
   *  ない間はここにも書き込み、すぐに読み返しても正しい値になるようにする。 */
  pokeRam(addr: number, value: number): void {
    let phys = addr >>> 0;
    if (phys >= 0x80000000 && phys < 0xc0000000) phys &= 0x1fffffff;
    if (phys >= RDRAM_SIZE) return;
    if (this.inFlight === 0) this.ram[phys ^ 3] = value;
    this.post({ type: "poke", addr: phys, value });
  }

  gfxView(): GfxView | null {
    return null;
  }

  saveState(): Promise<Uint8Array> {
    return this.ask<Uint8Array>({ type: "save", id: 0 });
  }

  /** Takes effect before the next frame that is ordered.
   *  次に依頼するフレームの前に反映される。 */
  async loadState(state: Uint8Array | Promise<Uint8Array>): Promise<void> {
    const now = state instanceof Uint8Array;
    const request = { type: "load" as const, id: 0, state: now ? state : new Uint8Array(0) };
    this.adopt(await this.ask<Condition>(request, now ? undefined : state));
  }

  setAudio(ring: AudioRing | null, sampleRate: number): void {
    this.post({ type: "audio", ring: this.shared ? (ring?.buffer ?? null) : null, sampleRate });
  }

  measureSpeed(skip: number): Promise<string> {
    return this.ask<string>({ type: "measure", id: 0, skip });
  }

  get hardwareText(): string {
    return describeHardware(this.hardware);
  }

  batteryRam(): Uint8Array | null {
    return this.battery;
  }

  parseCheatInput(input: string, label?: string): Cheat {
    return parseN64Cheat(input, label);
  }

  meters(): Meters {
    return this.totals;
  }

  statusText(): string {
    const { gameCode, version, byteOrder } = this.rom;
    return `${gameCode} v1.${version} (${byteOrder}) ${this.screenWidth}x${this.screenHeight}`;
  }
}
