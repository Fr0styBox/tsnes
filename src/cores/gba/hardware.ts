/**
 * What can be different from one Game Boy Advance game to the next: how the
 * cartridge saves, and whose BIOS is in the console. A movie or a savestate only
 * fits the same combination.
 *
 * ゲームボーイアドバンスで、ゲームによって違うことがあるもの。カートリッジの
 * セーブ方法と、本体に入っている BIOS。ムービーやステートセーブは、同じ
 * 組み合わせでしか使えない。
 */

import { BIOS_SIZE } from "./bus";
import { SAVE_SIZE, type SaveType } from "./cart/cart";

export const GBA_BIOS_SUM = 0xbaae187f;

/** Ours (bios/), or a copy of Nintendo's, which the player has to supply.
 *  自作のもの（bios/）か、プレイヤーが用意した任天堂のもの。 */
export type BiosType = "own" | "original";

export interface GbaHardware {
  readonly saveType: SaveType;
  readonly bios: BiosType;
}

/** What the player wants to be different. Without `bios`, it is the original if
 *  there is one.
 *  プレイヤーが変えたいもの。`bios` がなければ、任天堂のものがあるときは
 *  それを使う。 */
export type GbaChoice = Partial<GbaHardware>;

/** "saves=flash128 bios=own", for movie files.
 *  ムービーファイル用の表記。"saves=flash128 bios=own"のようになる。 */
export function describeGbaHardware({ saveType, bios }: GbaHardware): string {
  return `saves=${saveType} bios=${bios}`;
}

export function parseGbaHardware(text: string): GbaHardware | null {
  const [, saveType, bios] = /^saves=(\w+) bios=(own|original)$/.exec(text.trim()) ?? [];
  if (!saveType || !(saveType in SAVE_SIZE)) return null;
  return { saveType: saveType as SaveType, bios: bios as BiosType };
}

/** What a BIOS itself calculates with SWI 0Dh: the sum of all its words.
 *  BIOS 自身が SWI 0Dh で計算するのと同じもの。全ワードの合計。 */
export function sumOfWords(bios: Uint8Array): number {
  const view = new DataView(bios.buffer, bios.byteOffset, bios.length);
  let sum = 0;
  for (let i = 0; i + 4 <= bios.length; i += 4) sum = (sum + view.getUint32(i, true)) >>> 0;
  return sum;
}

/** Is this file Nintendo's BIOS? All Game Boy Advances have the same one. A DS
 *  has a copy with one byte changed, and that gives another sum.
 *  このファイルは任天堂の BIOS か。どのゲームボーイアドバンスにも同じものが
 *  入っている。DS に入っているものは 1 バイトだけ違い、合計も違う値になる。 */
export function isOriginalBios(file: Uint8Array): boolean {
  return file.length === BIOS_SIZE && sumOfWords(file) === GBA_BIOS_SUM;
}
