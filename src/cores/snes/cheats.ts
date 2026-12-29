/**
 * The formats of SNES cheat codes.
 *
 * - Game Genie: "XXXX-YYYY". The device intercepts cartridge reads like the one
 *   for the NES, but the cipher is different. Each character stands for a hex
 *   digit through the substitution alphabet DF4709156BC8A23E. The first byte is
 *   the patch value, and the other 24 bits are the ROM address with its bits in
 *   a fixed different order (taken from snes9x, which everyone uses as the
 *   reference).
 * - Pro Action Replay: "AAAAAA:VV" or "AAAAAAVV", a plain 24-bit address and a
 *   value. WRAM/SRAM addresses are frozen every frame, ROM addresses patch
 *   reads.
 *
 * SNES（スーパーファミコン）のチートコードの形式。
 *
 * - Game Genie: "XXXX-YYYY"。カートリッジからの読み込みに割り込む点は NES 用と
 *   同じだが、暗号の方式が違う。各文字は、置き換え表 DF4709156BC8A23E を通して
 *   16 進数の 1 桁になる。最初の 1 バイトが書き換える値で、残りの 24 ビットは、
 *   ビットを決まった順に並べ替えた ROM のアドレス（並べ方は、事実上の基準に
 *   なっている snes9x による）。
 * - プロアクションリプレイ（Pro Action Replay）: "AAAAAA:VV"または"AAAAAAVV"。
 *   24 ビットのアドレスと値をそのまま書いたもの。WRAM/SRAM のアドレスなら毎
 *   フレーム値を固定し、ROM のアドレスなら読み込んだ値を書き換える。
 */

import type { Cheat, DecodedCode } from "../shared/cheats";

const GENIE = "DF4709156BC8A23E";

export function decodeSnesGameGenie(codeRaw: string): DecodedCode {
  const code = codeRaw.toUpperCase().trim();
  if (!/^[DF4709156BC8A23E]{4}-[DF4709156BC8A23E]{4}$/.test(code)) {
    throw new Error(`not an SNES Game Genie code: "${codeRaw}"`);
  }
  let hex = "";
  for (const c of code.replace("-", "")) {
    hex += GENIE.indexOf(c).toString(16);
  }
  const data = parseInt(hex, 16);
  const value = data >>> 24;
  const a = data & 0xffffff;
  // The hardware's address-line transposition (via snes9x).
  // ハードウェアによるアドレス線の並べ替え（snes9x による）。
  const address =
    ((a & 0x003c00) << 10) +
    ((a & 0x00003c) << 14) +
    ((a & 0xf00000) >> 8) +
    ((a & 0x000003) << 10) +
    ((a & 0x00c000) >> 6) +
    ((a & 0x0f0000) >> 12) +
    ((a & 0x0003c0) >> 6);
  return { address, value, compare: null };
}

function isRamAddress(address: number): boolean {
  const bank = (address >> 16) & 0xff;
  return bank === 0x7e || bank === 0x7f || (address & 0xffff) < 0x2000;
}

/** Parse any SNES cheat: Game Genie, PAR, or raw addr?compare:value.
 *  SNES のチートをどの形式でも解釈する: Game Genie、PAR、または
 *  addr?compare:value の直接指定。 */
export function parseSnesCheat(input: string, label = ""): Cheat {
  const text = input.trim();

  // Raw / PAR with optional compare: AAAAAA:VV, AAAAAA VV, AAAAAAVV.
  // 直接指定または PAR。比較値は省略できる: AAAAAA:VV、AAAAAA VV、AAAAAAVV。
  const raw =
    /^([0-9a-fA-F]{6})(?:\?([0-9a-fA-F]{1,2}))?[\s:]?([0-9a-fA-F]{2})$/.exec(text);
  if (raw) {
    const address = parseInt(raw[1], 16);
    return {
      source: text.toUpperCase(),
      label: label || text.toUpperCase(),
      enabled: true,
      address,
      value: parseInt(raw[3], 16),
      compare: raw[2] !== undefined ? parseInt(raw[2], 16) : null,
      isRamFreeze: isRamAddress(address),
    };
  }

  const decoded = decodeSnesGameGenie(text);
  return {
    source: text.toUpperCase(),
    label: label || text.toUpperCase(),
    enabled: true,
    ...decoded,
    isRamFreeze: false,
  };
}
