/**
 * The GameCube's game thread: may it go on while pictures wait to be drawn?
 * (Backlog in src/web/gamecube/session.ts)
 *
 * No real threads here, and no real time. A test says how many pictures get
 * drawn during each field, and sees how long the game had to wait. Waiting for
 * longer than the sound lasts, 50 ms, is what a player would hear.
 *
 * ゲームキューブのゲーム用スレッドのテスト。描画待ちの画面があるとき、ゲームは
 * 先へ進んでよいか。（src/web/gamecube/session.ts の Backlog）
 *
 * ここでは本物のスレッドも実際の時間も使わない。各フィールドの間に何画面描き
 * 終わるかをテストが決め、ゲームがどれだけ待たされたかを調べる。音の蓄えが持つ
 * 50 ms より長く待つと、プレイヤーの耳にも分かる。
 */

import { describe, expect, it } from "vitest";
import { Backlog } from "../src/web/gamecube/session";

const FIELD = 1000 / 60;

/** Play for some fields. `drawn` says how many pictures are finished during
 *  each. Returns how long the game had to wait, field by field, in ms.
 *  指定した数のフィールドだけゲームを進める。`drawn` は、各フィールドの間に描き
 *  終わる画面の数を返す。戻り値は、ゲームが待たされた時間（ms）をフィールドごと
 *  に並べたもの。 */
function play(backlog: Backlog, fields: number, drawn: (field: number) => number): number[] {
  const waits: number[] = [];
  let [now, ready] = [0, 0];
  let field = 0;
  /** A field's time passes, and some pictures are drawn. `ready` is what adds
   *  up of those, as `drawn` may be 0.8.
   *  1 フィールド分の時間が過ぎ、その間にいくつかの画面が描き終わる。`drawn` は
   *  0.8 のような値も返すので、端数を `ready` にためる。 */
  const pass = (): void => {
    now += FIELD;
    ready += drawn(field++);
    while (ready >= 1 && backlog.waiting) {
      ready--;
      backlog.waiting--;
    }
    ready = Math.min(ready, 1);
  };
  for (let i = 0; i < fields; i++) {
    const start = now;
    while (!backlog.hasRoom(now)) pass();
    waits.push(now - start);
    backlog.waiting++;
    pass();
  }
  return waits;
}
const total = (waits: number[]): number => waits.reduce((a, b) => a + b, 0);

describe("pictures that wait to be drawn", () => {
  it("while a shader is compiled, the game goes on, again and again", () => {
    const backlog = new Backlog();
    // Half a second of nothing in every two; otherwise fast.
    // 2 秒のうち 0.5 秒はまったく描けず、残りは速い。
    expect(total(play(backlog, 1200, (f) => (f % 120 >= 60 && f % 120 < 90 ? 0 : 3)))).toBe(0);
  });
  it("also if catching up takes as long as the shader did", () => {
    // 0.7 seconds of nothing every five, and then just twice as fast as the
    // game. The pile is there for 1.4 seconds, but it shrinks.
    // 5 秒ごとに 0.7 秒まったく描けず、その後もゲームの 2 倍の速さでしかない。
    // たまった画面は 1.4 秒の間残るが、減り続けてはいる。
    const backlog = new Backlog();
    expect(total(play(backlog, 1800, (f) => (f % 300 >= 60 && f % 300 < 102 ? 0 : 2)))).toBe(0);
  });
  it("but not for too long", () => {
    const backlog = new Backlog();
    const waits = play(backlog, 200, (f) => (f >= 20 && f < 180 ? 0 : 3));
    expect(waits.filter((w) => w > 0).length).toBe(1);
    expect(total(waits) / 1000).toBeGreaterThan(1.8);
    expect(backlog.waiting).toBeLessThanOrEqual(3);
  });
  it("if drawing is always too slow, the game adapts, and isn't seen late", () => {
    const backlog = new Backlog();
    play(backlog, 120, () => 0.8); // 48 per second / 毎秒 48 画面
    let most = 0;
    const waits = play(backlog, 480, () => {
      most = Math.max(most, backlog.waiting);
      return 0.8;
    });
    expect(most).toBeLessThanOrEqual(4);
    expect(Math.max(...waits)).toBeLessThan(3 * FIELD); // slower, but evenly / 遅くはなるが、間隔は均一
  });
  it("nor if it's so slow that the pile is full before we lose patience", () => {
    const backlog = new Backlog();
    play(backlog, 120, () => 0.3); // 18 per second / 毎秒 18 画面
    let most = 0;
    play(backlog, 180, () => {
      most = Math.max(most, backlog.waiting);
      return 0.3;
    });
    expect(most).toBeLessThanOrEqual(4);
  });
});
