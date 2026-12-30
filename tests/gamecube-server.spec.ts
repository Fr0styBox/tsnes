/**
 * The GameCube's worker (src/web/gamecube/gamecube-server.ts), without a browser: what it
 * answers to the page when the console is switched off and on for a movie, and when a cheat
 * goes wrong. The browser's database is faked.
 *
 * ゲームキューブのワーカー（src/web/gamecube/gamecube-server.ts）を、ブラウザなしで動かすテス
 * ト。ムービーのために電源を入れ直すときと、チートが失敗したときに、ページへ何を返すかを調べ
 * る。ブラウザのデータベースは偽物を使う。
 */

import { expect, it, vi } from "vitest";
import * as A from "../src/cores/gamecube/bench/asm";
import { parseGameCubeCheat } from "../src/cores/gamecube/cheats/cheats";
import type { GameCube } from "../src/cores/gamecube/gamecube";

vi.mock("../src/web/storage", () => ({
  GAMECUBE_SETTINGS: "settings",
  sha256Hex: async () => "hash",
  Storage: { loadSetting: async () => undefined, loadBattery: async () => undefined, saveSetting: async () => {} },
}));
const { GameCubeServer } = await import("../src/web/gamecube/gamecube-server");
type Reply = import("../src/web/gamecube/gamecube-server").Reply;
type Request = import("../src/web/gamecube/gamecube-server").Request;

/** Sleeps, and wakes up now and then. / 眠っていて、ときどき目を覚ますだけのプログラム。 */
const CODE = [
  A.lis(7, 0x80), A.mtspr(1008, 7), A.lis(10, 4), A.ori(10, 10, 0xb032),
  A.li(7, 1500), A.mtspr(22, 7), A.xform(31, 10, 0, 0, 146), A.b(-3),
];
const PROGRAM = (() => {
  const out = new DataView(new ArrayBuffer(0x100 + 4 * CODE.length));
  [[0, 0x100], [0x48, 0x80004000], [0x90, 4 * CODE.length], [0xe0, 0x80004000]].forEach(([at, v]) => out.setUint32(at, v));
  CODE.forEach((op, i) => out.setUint32(0x100 + 4 * i, op));
  return new Uint8Array(out.buffer);
})();
const RUN: Request = { type: "run", pads: [0, 0, 0, 0, 0, 0, 0, 0], sound: false, began: 0, meters: false };

async function start(): Promise<{ replies: Reply[]; ask: (request: Request) => Promise<Reply>; gc: GameCube }> {
  const replies: Reply[] = [];
  const server = new GameCubeServer((reply) => void replies.push(reply));
  const ask = async (request: Request): Promise<Reply> => {
    await server.handle(request);
    return replies.at(-1)!;
  };
  expect(await ask({ type: "start", id: 1, source: { program: PROGRAM }, pictures: null })).toMatchObject({ type: "done", id: 1 });
  return { replies, ask, gc: (server as unknown as { session: { gc: GameCube } }).session.gc };
}

it("lets the game finish saving before a movie, and hands over the save", async () => {
  const { ask, gc } = await start();
  // The game writes a byte in each field, ten in all. Three are done when the movie starts.
  // ゲームは 1 フィールドに 1 バイト、全部で 10 バイトを書き込む。ムービーが始まるとき、終わって
  // いるのは 3 バイト。
  const card = gc.exi.cards[0]!;
  const runField = gc.runField.bind(gc);
  let written = 0;
  gc.runField = () => {
    runField();
    if (written >= 10) return;
    card.data[0x8000 + written++] = 0x55;
    card.changes++;
  };
  for (let i = 0; i < 3; i++) await ask(RUN);
  const reply = await ask({ type: "powerOn", id: 2 });
  expect(reply).toMatchObject({ type: "done", id: 2 });
  const { saves, card: empty } = (reply as { value: { saves: { card: Uint8Array } | null; card: Uint8Array } }).value;
  expect([...saves!.card.subarray(0x8000, 0x800a)]).toEqual(Array<number>(10).fill(0x55));
  expect(empty[0x8000]).not.toBe(0x55); // the movie begins with an empty card / ムービーは空のカードで始まる
});

it("has nothing to hand over if the game hasn't saved", async () => {
  const { ask } = await start();
  await ask(RUN);
  expect(await ask({ type: "powerOn", id: 2 })).toMatchObject({ value: { saves: null } });
});

it("says which cheat went wrong, and goes on", async () => {
  const { replies, ask } = await start();
  const cheat = parseGameCubeCheat("6620FFFF 00000000");
  await ask({ type: "cheats", cheats: [cheat] });
  expect(await ask(RUN)).toMatchObject({ type: "frame" });
  expect(replies.at(-2)).toEqual({ type: "cheatFailed", source: cheat.source, reason: "it doesn't come to an end" });
  await ask(RUN);
  expect(replies.filter((r) => r.type === "cheatFailed")).toHaveLength(1);
});
