/**
 * The cheat engine, shared by all systems.
 *
 * A cheat works in one of two ways, modeled after the real devices:
 *
 * - **ROM patch** (Game Genie): when an address is read, answer with a
 *   different byte. This can depend on the byte the cartridge actually returned
 *   (the "compare" byte), which is needed in games with bank switching, where
 *   many ROM bytes appear at the same address.
 * - **RAM freeze** (Pro Action Replay): write a value again at every frame
 *   boundary, so that the game can't change it.
 *
 * How the codes are written depends on the system (the NES and SNES Game Genies
 * use different ciphers and address widths); see each core's cheats.ts.
 * Addresses here are plain numbers, so the 24-bit addresses of the SNES fit as
 * well.
 *
 * 全機種で共通のチート機能。
 *
 * チートには 2 つの方式があり、どちらも実在した装置に倣っている。
 *
 * - **ROM パッチ**（Game Genie）: あるアドレスが読まれたら、別のバイトを返す。
 *   カートリッジが実際に返したバイトが、指定した値（「比較」バイト）と同じとき
 *   だけ差し替えることもできる。バンク切り替えのあるゲームでは、1 つのアドレス
 *   に ROM のいろいろなバイトが現れるので、これが必要になる。
 * - **RAM 固定**（プロアクションリプレイ）: フレームの境目ごとに値を書き直し、
 *   ゲームが変えられないようにする。
 *
 * コードの書き方は機種によって違う（NES（ファミコン）用と SNES
 * （スーパーファミコン）用の Game Genie では、暗号もアドレスの幅も違う）。各
 * コアの cheats.ts を参照。ここではアドレスはただの数値なので、SNES の 24
 * ビットのアドレスも扱える。
 */

import type { StateReader, StateWriter } from "./serialize";

export interface DecodedCode {
  address: number;
  value: number;
  /** null = unconditional. / 条件なしなら null。 */
  compare: number | null;
}

export interface Cheat extends DecodedCode {
  /** The code as the user typed it. / ユーザーが入力したままのコード。 */
  source: string;
  label: string;
  enabled: boolean;
  /** RAM freezes poke every frame; ROM patches filter reads.
   *  RAM 固定は毎フレーム書き込み、ROM パッチは読み込みを差し替える。 */
  isRamFreeze: boolean;
}

export class CheatEngine {
  cheats: Cheat[] = [];
  /** Fast path flag the bus checks before scanning.
   *  チートの一覧を調べる前に、バスが見るフラグ（高速化のため）。 */
  private anyRomPatch = false;

  add(cheat: Cheat): void {
    this.cheats.push(cheat);
    this.refresh();
  }

  remove(index: number): void {
    this.cheats.splice(index, 1);
    this.refresh();
  }

  toggle(index: number, enabled: boolean): void {
    if (this.cheats[index]) {
      this.cheats[index].enabled = enabled;
      this.refresh();
    }
  }

  refresh(): void {
    this.anyRomPatch = this.cheats.some(
      (c) => c.enabled && !c.isRamFreeze,
    );
  }

  /**
   * The Game Genie intercept, called from the bus on every cartridge
   * read. Single boolean check when no cheats are active.
   *
   * Game Genie の差し替え。カートリッジが読まれるたびに、バスから呼ばれる。有効
   * なチートがなければ、フラグを 1 つ調べるだけで終わる。
   */
  filterRead(addr: number, value: number): number {
    if (!this.anyRomPatch) return value;
    for (const c of this.cheats) {
      if (!c.enabled || c.isRamFreeze || c.address !== addr) continue;
      if (c.compare === null || c.compare === value) return c.value;
    }
    return value;
  }

  /** RAM freezes: applied by the console at every frame boundary.
   *  RAM 固定: フレームの境目ごとに、本体のクラスから呼ばれる。 */
  applyRamFreezes(write: (addr: number, value: number) => void): void {
    for (const c of this.cheats) {
      if (c.enabled && c.isRamFreeze) write(c.address, c.value);
    }
  }

  // Cheats are part of execution, so they belong in savestates (a state
  // saved with infinite lives should replay with infinite lives).
  // チートも実行内容の一部なので、ステートセーブに入れる（残機無限で保存した
  // ステートは、残機無限のまま再現されるべき）。
  saveState(w: StateWriter): void {
    const encoded = new TextEncoder().encode(JSON.stringify(this.cheats));
    w.u32(encoded.length);
    w.bytes(encoded);
  }

  loadState(r: StateReader): void {
    const len = r.u32();
    const buf = new Uint8Array(len);
    r.bytes(buf);
    this.cheats = JSON.parse(new TextDecoder().decode(buf)) as Cheat[];
    this.refresh();
  }
}
