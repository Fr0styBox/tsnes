/**
 * Tools for running test ROMs without a browser.
 *
 * The cores don't use the DOM, so accuracy tests run in plain node: they load a
 * ROM from roms/ (fetched by `npm run download-roms`), run the machine and look
 * at its memory.
 *
 * ブラウザなしでテスト ROM を動かすための道具。
 *
 * コアは DOM を使わないので、正確さのテストは普通の node で動く。roms/から ROM
 * を読み込み（`npm run download-roms` で取得する）、本体を動かし、メモリを
 * 調べる。
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createMachine } from "../src/cores/factory";
import type { Machine } from "../src/cores/machine";
import { parseInes } from "../src/cores/nes/cart/ines";
import { Nes } from "../src/cores/nes/nes";

export const ROMS_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "roms",
);

export function romPath(rel: string): string {
  return join(ROMS_DIR, rel);
}

export function haveRom(rel: string): boolean {
  return existsSync(romPath(rel));
}

export function loadNes(rel: string): Nes {
  const rom = parseInes(new Uint8Array(readFileSync(romPath(rel))));
  return new Nes(rom);
}

/** Load any supported ROM through the system-sniffing factory.
 *  対応している ROM なら何でも読み込む。どのゲーム機かはファクトリが判別する。 */
export function loadMachine(rel: string): Machine {
  return createMachine(new Uint8Array(readFileSync(romPath(rel))), rel);
}

/** NTSC CPU frequency: 21.477272 MHz master clock / 12.
 *  NTSC の CPU 周波数: マスタークロック 21.477272 MHz / 12。 */
export const CPU_HZ = 1789773;

export interface BlarggResult {
  /** Final status byte from $6000 (0 = pass), or -1 on timeout.
   *  $6000 の最終的な状態バイト（0 = 合格）。時間切れなら -1。 */
  status: number;
  /** The zero-terminated report text the ROM wrote at $6004.
   *  ROM が $6004 に書いた、0 で終わる報告の文章。 */
  text: string;
}

/**
 * Run a test ROM by blargg until it is finished.
 *
 * All his suites work the same way. The ROM writes $DE $B0 $61 to $6001-$6003
 * to say that the result is valid, and keeps $80 in $6000 while it is running.
 * $81 asks for a press of the reset button (we do that about 120 ms later, as
 * the docs ask). At the end, $6000 holds the result code: 0 if it passed, a
 * small number for a particular failure. $6004 has a text for humans.
 *
 * blargg のテスト ROM を、終わるまで実行する。
 *
 * どのスイートも方式は同じ。ROM は $6001-$6003 に $DE $B0 $61 を書いて、結果が
 * 有効だと示す。実行中は $6000 が $80 のままになる。$81 は、リセットボタンを
 * 押してほしいという要求（資料に従い、約 120 ms 後に押す）。最後に、結果コード
 * が $6000 に入る。合格なら 0、失敗なら原因ごとの小さな数。$6004 には人が読む
 * ための文章がある。
 */
export function runBlargg(nes: Nes, maxSeconds = 120): BlarggResult {
  const maxCycles = maxSeconds * CPU_HZ;
  let resetAt = -1;
  // After a reset, the old $81 stays in $6000 while the ROM starts up again
  // (~100 ms). Don't take it for a new request and reset twice.
  // リセットのあと、ROM が再起動するまで（約 100 ms）は、$6000 に古い $81 が
  // 残っている。これを新しい要求と間違えて、2 回リセットしないようにする。
  let handled81 = false;

  while (nes.clock.cpuCycles < maxCycles) {
    nes.runCycles(10_000);

    const sigOk =
      nes.bus.peek(0x6001) === 0xde &&
      nes.bus.peek(0x6002) === 0xb0 &&
      nes.bus.peek(0x6003) === 0x61;
    if (!sigOk) continue;

    const status = nes.bus.peek(0x6000);
    if (status !== 0x81) handled81 = false;
    if (status === 0x80) continue; // still running / まだ実行中
    if (status === 0x81) {
      // The ROM asks for the RESET button. Press it about 120 ms later (the
      // docs ask for "at least 100 ms"), once per request.
      // ROM が RESET ボタンを求めている。約 120 ms 後に（資料では「100 ms
      // 以上」）、要求ごとに 1 回押す。
      if (!handled81 && resetAt < 0) {
        resetAt = nes.clock.cpuCycles + Math.round(0.12 * CPU_HZ);
      }
      if (resetAt > 0 && nes.clock.cpuCycles >= resetAt) {
        nes.reset();
        resetAt = -1;
        handled81 = true;
      }
      continue;
    }
    return { status, text: blarggText(nes) };
  }
  return { status: -1, text: blarggText(nes) };
}

export function blarggText(nes: Nes): string {
  let s = "";
  for (let a = 0x6004; a < 0x6004 + 0x1000; a++) {
    const c = nes.bus.peek(a);
    if (c === 0) break;
    s += String.fromCharCode(c);
  }
  return s.trim();
}

/**
 * Read the text that a ROM has drawn into the first nametable. blargg's test
 * ROMs from before 2007 report on the screen instead of through $6000. In their
 * font, the tile number is the ASCII code of the character, so the nametable
 * can be read as text. (That is also much more reliable than hashing pixels.)
 *
 * ROM が最初のネームテーブルに描いた文章を読む。2007 年より前の blargg のテスト
 * ROM は、$6000 ではなく画面に結果を出す。そのフォントではタイル番号が文字の
 * ASCII コードと同じなので、ネームテーブルをそのまま文章として読める。
 * （ピクセルのハッシュを比べるよりずっと確実でもある。）
 */
export function nametableText(nes: Nes): string {
  let out = "";
  for (let row = 0; row < 30; row++) {
    let line = "";
    for (let col = 0; col < 32; col++) {
      const tile = nes.mapper.ppuRead(0x2000 + row * 32 + col);
      line += tile >= 0x20 && tile < 0x7f ? String.fromCharCode(tile) : " ";
    }
    out += line.trimEnd() + "\n";
  }
  return out.replace(/\n{2,}/g, "\n").trim();
}

/**
 * Run a test ROM that reports on the screen, until a result appears in the
 * nametable (checked once per frame) or the time is up.
 *
 * There are two kinds of report. The 2005.10 sprite suites print PASSED or
 * FAILED. The 2005.09 PPU suite prints a result code as "$NN": $01 means
 * passed, anything else is the number of the failure.
 *
 * 画面に結果を出すテスト ROM を、ネームテーブルに結果が現れる（1 フレームに 1
 * 回調べる）か、時間切れになるまで実行する。
 *
 * 報告の形式は 2 種類ある。2005.10 のスプライトのスイートは、PASSED か FAILED
 * を表示する。2005.09 の PPU のスイートは、結果コードを"$NN"の形で表示する。$01
 * なら合格、それ以外は失敗の番号。
 */
export function runScreenTest(
  nes: Nes,
  maxSeconds = 30,
): { passed: boolean; text: string } {
  const maxFrames = Math.ceil(maxSeconds * 60.1);
  for (let f = 0; f < maxFrames; f++) {
    nes.runFrame();
    const text = nametableText(nes);
    if (/PASSED|Passed/.test(text)) return { passed: true, text };
    if (/FAILED|Failed|ERROR/.test(text)) return { passed: false, text };
    const code = /^\$([0-9A-F]{2})/m.exec(text);
    if (code) return { passed: code[1] === "01", text };
  }
  return { passed: false, text: "(timeout)\n" + nametableText(nes) };
}

/**
 * Read BG1's tilemap as text. PeterLemon's test ROMs load an ASCII font where
 * the tile number is the character code, so this works the same way as
 * nametableText for the NES.
 *
 * BG1 のタイルマップを文章として読む。PeterLemon のテスト ROM は、タイル番号と
 * 文字コードが同じ ASCII のフォントを読み込むので、NES の nametableText と同じ
 * 方法が使える。
 */
export function snesScreenText(machine: Machine): string {
  const snes = machine as unknown as {
    ppu: { vram: Uint16Array; bgSc?: Uint8Array };
  };
  const bgSc = (snes.ppu as unknown as { bgSc: Uint8Array }).bgSc;
  const base = ((bgSc[0] & 0xfc) << 8) & 0x7fff;
  let out = "";
  for (let row = 0; row < 28; row++) {
    let line = "";
    for (let x = 0; x < 32; x++) {
      const t = snes.ppu.vram[(base + row * 32 + x) & 0x7fff] & 0x3ff;
      line += t >= 0x20 && t < 0x7f ? String.fromCharCode(t) : " ";
    }
    out += line.trimEnd() + "\n";
  }
  return out.replace(/\n{2,}/g, "\n").trim();
}
