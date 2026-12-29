/** Turns a folder of Game Boy test ROMs into tests.
 *  ゲームボーイのテスト ROM が入ったフォルダを、テストにする。 */

import { describe, expect, it } from "vitest";
import { haveSuite } from "./gameboy_helpers";
import type { RomTest } from "./gameboy_roms";

/**
 * One test per ROM. `known` lists those that don't pass yet, by name, with the
 * reason. If one of them passes after all, that's a failure as well, so that
 * the list stays true.
 *
 * ROM 1 つにつき 1 つのテスト。`known` には、まだ通らないものの名前と理由を
 * 並べる。その中のどれかが通るようになった場合も失敗にして、一覧がいつも正しい
 * ようにする。
 */
export function romSuite(title: string, folder: string, tests: () => RomTest[], known: Record<string, string> = {}): void {
  describe.skipIf(!haveSuite(folder))(title, () => {
    const all = haveSuite(folder) ? tests() : [];
    for (const { name, run } of all) {
      if (name in known) {
        it(`${name} (known to fail: ${known[name]})`, () => {
          expect(run(), "passes now, so take it off the list").not.toBe("");
        });
      } else {
        it(name, () => expect(run()).toBe(""));
      }
    }
    if (all.length) {
      it("knows all ROMs on the list of failures", () => {
        const names = all.map((t) => t.name);
        expect(Object.keys(known).filter((name) => !names.includes(name))).toEqual([]);
      });
    }
  });
}
