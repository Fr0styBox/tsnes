/**
 * The N64 in a worker must behave exactly like one on the page. Both halves
 * of the connection run here in one thread, joined by a stand-in for Worker
 * that delivers messages the way browsers do: later, in order, and as copies
 * (structuredClone is that same algorithm; it empties what is transferred
 * and shares what is shared).
 *
 * ワーカーで動く N64 は、ページ上で動く N64 とまったく同じ動作をしなければなら
 * ない。ここでは接続の両端を 1 つのスレッドで動かし、Worker の代役でつなぐ。
 * 代役はブラウザと同じように、メッセージを後から、順番どおりに、コピーとして
 * 届ける（structuredClone はブラウザが使うものと同じアルゴリズムで、転送した
 * ものは元が空になり、共有したものは共有されたままになる）。
 */

import { describe, expect, it } from "vitest";
import { N64 } from "../src/cores/n64/n64";
import { MovieSession } from "../src/cores/shared/movie";
import { type FrameReply, N64Server, type Reply, type Request } from "../src/web/n64-server";
import { createPluginApi, InputOverrides } from "../src/web/plugins/api";
import { RemoteN64, WorkerFailure, type WorkerLike } from "../src/web/remote-n64";
import { AudioRing } from "../src/web/audio-ring";
import { haveN64Rom, N64_ROMS } from "./n64_helpers";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Streams triangles, so every frame looks different.
// 三角形を送り続けるので、どのフレームも絵が違う。
const ROM = "N64NICCC/N64NICCC.N64";

class FakeWorker implements WorkerLike {
  onmessage: ((e: MessageEvent<Reply>) => void) | null = null;
  onerror: ((e: ErrorEvent) => void) | null = null;
  terminated = false;
  readonly requests: string[] = [];
  private queue = Promise.resolve();
  private readonly server = new N64Server((reply, transfer) => {
    const data = structuredClone(reply, { transfer });
    this.later(() => this.onmessage?.({ data } as MessageEvent<Reply>));
  });

  postMessage(message: Request, transfer: Transferable[]): void {
    this.requests.push(message.type);
    const data = structuredClone(message, { transfer: transfer as ArrayBuffer[] });
    this.later(() => this.server.handle(data));
  }
  private later(f: () => unknown): void {
    this.queue = this.queue.then(() => new Promise((r) => setImmediate(r))).then(async () => void (await f()));
  }
  terminate(): void {
    this.terminated = true;
  }
}

const rom = (): Uint8Array => new Uint8Array(readFileSync(join(N64_ROMS, ROM)));
const start = (shared: boolean, worker = new FakeWorker()): Promise<RemoteN64> =>
  RemoteN64.start(worker, rom(), null, shared);

/** Order a frame and wait for it. / 1 フレームを注文し、届くまで待つ。 */
function frame(m: RemoteN64, meters = false): Promise<FrameReply> {
  return new Promise((resolve) => {
    m.onFrame = resolve;
    m.order({ sound: true, picture: true, skip: 0, watched: true, meters });
  });
}

/** The first thing that differs, instead of megabytes of output.
 *  何 MB もの出力の代わりに、最初に違っている点を示す。 */
function expectSame(a: Uint8Array | Uint32Array, b: Uint8Array | Uint32Array): void {
  expect(a.length).toBe(b.length);
  expect(a.findIndex((v, i) => v !== b[i])).toBe(-1);
}

describe.skipIf(!haveN64Rom(ROM)).each([
  ["shared memory", true],
  ["messages only", false],
])("n64 in a worker, %s", (_, shared) => {
  it("emulates what one on the page does", async () => {
    const here = new N64(rom());
    const there = await start(shared);
    for (let f = 0; f < 30; f++) {
      const pad = f % 5 === 0 ? 0x8000 : 0;
      here.setButtons(0, pad);
      there.setButtons(0, pad);
      here.runFrame();
      const samples = new Float32Array(16384);
      const n = here.drainSamples(samples);
      const done = await frame(there);
      expect([...done.sound!]).toEqual([...samples.subarray(0, n)]);
      expect(there.latestPicture()).toBe(true);
      expect([there.screenWidth, there.screenHeight]).toEqual([here.screenWidth, here.screenHeight]);
      expectSame(there.framebuffer, here.framebuffer);
      expect(there.frameCount()).toBe(f + 1);
    }
    expectSame(await there.saveState(), here.saveState());
    // What plugins read: RAM, SP memory, cartridge.
    // プラグインが読む場所: RAM、SP メモリ、カートリッジ。
    for (let a = 0; a < 0x800000; a += 4099) {
      expect(there.peek(0x80000000 + a)).toBe(here.peek(0x80000000 + a));
      expect(there.peek(0x10000000 + (a & 0xffff))).toBe(here.peek(0x10000000 + (a & 0xffff)));
    }
    for (let a = 0; a < 0x2000; a += 7) expect(there.peek(0xa4000000 + a)).toBe(here.peek(0xa4000000 + a));
  });

  it("being measured changes nothing, and the parts fit into the whole", async () => {
    const [plain, measured] = [await start(shared), await start(shared)];
    let [whole, parts, last] = [0, 0, 0];
    for (let f = 0; f < 30; f++) {
      expect((await frame(plain)).meters).toBeNull();
      const { ms, meters } = await frame(measured, true);
      whole += ms;
      parts = meters!.rsp + meters!.rdp + meters!.video;
      expect(parts).toBeGreaterThanOrEqual(last); // they only go up / 増える一方
      last = parts;
    }
    expect(parts).toBeGreaterThan(0);
    expect(parts).toBeLessThanOrEqual(whole);
    expect(measured.meters().rdp).toBeGreaterThan(0);
    // This one draws a new picture whenever it can. / この ROM は、できしだい次の画像を描く。
    expect(measured.meters().pictures).toBeGreaterThan(0);
    expectSame(await measured.saveState(), await plain.saveState());
  });

  it("keeps the order of frames, resets and states, however many are on order", async () => {
    const here = new N64(rom());
    const there = await start(shared);
    const order = (m: RemoteN64): void => m.order({ sound: false, picture: false, skip: 0, watched: false });
    for (let f = 0; f < 8; f++) here.runFrame();
    const state = here.saveState();
    for (let f = 0; f < 4; f++) here.runFrame();
    here.reset();
    here.runFrame();
    here.pokeRam(0x80400000, 0x5a);
    here.loadState(state);
    here.pokeRam(0x80400001, 0xa5);
    here.setButtons(0, 0x1000);
    here.runFrame();

    // The same without waiting for anything, not even for the state.
    // 同じことを、何も待たずに実行する。ステートも待たない。
    for (let f = 0; f < 8; f++) order(there);
    const saved = there.saveState();
    for (let f = 0; f < 4; f++) order(there);
    there.reset();
    order(there);
    there.pokeRam(0x80400000, 0x5a);
    const loaded = there.loadState(saved);
    there.pokeRam(0x80400001, 0xa5);
    there.setButtons(0, 0x1000);
    order(there);
    expect(there.inFlight).toBe(14);
    expectSame(await there.saveState(), here.saveState());
    await loaded;
    expect(there.inFlight).toBe(0);
    expectSame(await saved, state);
  });

  it("plugins: writes can be read back, states come back, cheats arrive", async () => {
    const there = await start(shared);
    const session = new MovieSession();
    const bridge = {
      getMachine: () => there,
      movieSession: () => session,
      overrides: new InputOverrides(),
    } as unknown as Parameters<typeof createPluginApi>[0];
    const api = createPluginApi(bridge, "t", null, []);
    await frame(there);
    api.mem.write(0x80700000, 0x12);
    expect(api.mem.read(0x80700000)).toBe(0x12);
    const handle = api.state.save();
    api.mem.write(0x80700000, 0x34);
    await frame(there);
    expect(api.mem.read(0x80700000)).toBe(0x34);
    api.state.load(handle);
    await frame(there);
    expect(api.mem.read(0x80700000)).toBe(0x12);
    expect(api.frame()).toBe(2);

    api.cheats.add("80700000 0077");
    expect(api.cheats.list()).toHaveLength(1);
    await frame(there);
    await frame(there);
    expect(api.mem.read(0x80700000)).toBe(0x77);
    // The state was saved without the cheat, so loading it removes it.
    // このステートはチートなしで保存したので、読み込むとチートがなくなる。
    api.state.load(handle);
    await frame(there);
    expect(api.cheats.list()).toHaveLength(0);
  });

  it("starts with the saved game and reports when the game writes to it", async () => {
    const battery = new Uint8Array(512).fill(7);
    const there = await RemoteN64.start(new FakeWorker(), rom(), battery, shared);
    expect([...there.batteryRam()!]).toEqual([...battery]);
    const loaded = new N64(rom());
    loaded.batteryRam()![3] = 99;
    await there.loadState(loaded.saveState());
    expect(there.batteryRam()![3]).toBe(99);
    await there.powerOn(); // as for a movie: nothing saved / ムービーのときと同じで、セーブデータは空
    expect(there.batteryRam()![3]).not.toBe(99);
  });
});

describe.skipIf(!haveN64Rom(ROM))("n64 in a worker", () => {
  it("has the hardware it is told to, and says how fast it should run", async () => {
    const there = await start(true);
    expect(there.hardware).toEqual(new N64(rom()).hardware);
    await there.powerOn(null, null, { save: "flash", paks: [null, "controller", null, null] });
    expect(there.batteryRam()).toHaveLength(0x20000);
    expect(there.hardware.save).toBe("flash");
    expect(there.hardware.paks).toEqual([there.soldWith.paks[0], "controller", ...there.soldWith.paks.slice(2)]);
    const here = new N64(rom(), false, there.hardware);
    for (let f = 0; f < 5; f++) {
      const { fps } = await frame(there);
      here.runFrame();
      expect(fps).toBe(here.nominalFps());
      expect(there.nominalFps()).toBe(fps);
    }
    expectSame(await there.saveState(), here.saveState());
    // A state from a console with other chips can't be loaded.
    // チップの構成が違う本体のステートは読み込めない。
    await expect(there.loadState(new N64(rom()).saveState())).rejects.toThrow(/save hardware/);
  });

  it("writes sound straight into the ring", async () => {
    const here = new N64(rom());
    const there = await start(true);
    const ring = AudioRing.withRoomFor(16384);
    there.setAudio(ring, 44100);
    here.setSampleRate(44100);
    let expected = 0;
    for (let f = 0; f < 5; f++) {
      expect((await frame(there)).sound).toBeNull();
      here.runFrame();
      expected += here.drainSamples(new Float32Array(16384));
    }
    expect(ring.waiting).toBe(expected / 2); // pairs / 左右の組の数
  });

  it("tells a bad ROM from a broken worker", async () => {
    const worker = new FakeWorker();
    const bad = RemoteN64.start(worker, new Uint8Array(100), null, false);
    await expect(bad).rejects.toThrow();
    await expect(bad).rejects.not.toBeInstanceOf(WorkerFailure);
    expect(worker.terminated).toBe(true);

    const dead = new FakeWorker();
    dead.postMessage = () => dead.onerror?.({ message: "no such file" } as ErrorEvent);
    await expect(RemoteN64.start(dead, rom(), null, false)).rejects.toBeInstanceOf(WorkerFailure);
  });

  it("a state from another version is refused, and the game goes on", async () => {
    const there = await start(true);
    await frame(there);
    const state = await there.saveState();
    state[8] ^= 1; // the N64 format number, behind the common header / N64 の形式番号。共通ヘッダの後ろにある
    await expect(there.loadState(state)).rejects.toThrow();
    expect((await frame(there)).count).toBe(2);
  });
});

describe("audio ring", () => {
  it("wraps around, drops what doesn't fit, and flushes", () => {
    const ring = AudioRing.withRoomFor(8);
    /** Left and right, so that it shows if they are ever swapped.
     *  左と右。入れ替わっていれば分かるようにしてある。 */
    const pairs = (...left: number[]) => Float32Array.from(left.flatMap((v) => [v, -v]));
    ring.push(pairs(1, 2, 3, 4, 5), 5);
    expect(ring.waiting).toBe(5);
    ring.push(pairs(6, 7, 8, 9), 4);
    expect(ring.waiting).toBe(7); // one slot stays free / 1 つは空けておく
    ring.flush();
    expect(ring.waiting).toBe(0);
    ring.push(pairs(10, 11), 2);
    expect(ring.waiting).toBe(2);
    const samples = [...new Float32Array(ring.buffer, 16)];
    expect(samples).toEqual([...pairs(11, 2, 3, 4, 5, 6, 7, 10)]);
  });
});
