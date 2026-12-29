/** What a file from another program does to a memory card. The part of
 *  ../cards.tsx that has nothing to do with the screen.
 *  ほかのプログラムのファイルを読み込むと、メモリーカードがどうなる
 *  か。../cards.tsx のうち、画面と関係のない部分。 */

import { type CardFile, files, isCard, isGci, putFile } from "../../cores/gamecube/card-files";

export const count = (n: number, what: string): string => `${n} ${what}${n === 1 ? "" : "s"}`;
/** As Dolphin names them: publisher, game, name ("01-GALE-...gci"). What not
 *  every system allows in a name becomes "_".
 *  Dolphin と同じ付け方のファイル名。発売元、ゲーム、名前の順
 *  （"01-GALE-...gci"）。システムによってはファイル名に使えない文字を"_"に
 *  置き換える。 */
export const fileName = ({ game, name }: CardFile): string => `${game.slice(4)}-${game.slice(0, 4)}-${name}.gci`.replace(/[^\w.-]/g, "_");

/** What a file from outside would make of the card, and what to tell the
 *  player about it. Throws if it's of no use. The card itself stays as it is:
 *  the player may still say no.
 *  外から来たファイルを読み込むとカードがどうなるかと、プレイヤーに伝える文。使
 *  えないファイルなら例外を投げる。プレイヤーはまだ断れるので、カードそのものは
 *  変更しない。 */
export function withImport(card: Uint8Array, bytes: Uint8Array, game: string): { card: Uint8Array; text: string } {
  const before = files(card);
  if (isCard(bytes)) {
    const mine = files(bytes).filter((f) => f.game === game).length;
    const lost = before.length ? ` It takes the place of the one in use, with ${count(before.length, "save")}.` : "";
    return { card: bytes, text: `This card has ${count(mine, "save")} of this game.${lost}` };
  }
  if (!isGci(bytes)) throw new Error("This is neither a memory card (.raw) nor a save (.gci).");
  const out = card.slice();
  const file = putFile(out, bytes);
  if (file.game !== game) throw new Error(`This save is for another game (${file.game}).`);
  const old = before.some((f) => f.game === file.game && f.name === file.name);
  return { card: out, text: `"${file.name}" ${old ? "takes the place of the save with the same name" : "is added to the card"}.` };
}
