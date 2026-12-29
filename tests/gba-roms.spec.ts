/**
 * The Game Boy Advance against test ROMs that were compared with real consoles:
 * jsmolka's (CPU and memory), FuzzARM (random instructions), hw-test (timing,
 * by the author of NanoBoyAdvance), and mGBA's test suite. alyosha's are in
 * gba-alyosha.spec.ts. Get them with `npm run download-gba-tests`.
 *
 * If something is known to fail, it is listed here by name, with the reason.
 * These tests also fail when something on the list begins to work, so the lists
 * stay true.
 *
 * 実機と比べてあるテスト ROM で、ゲームボーイアドバンスを調べる。jsmolka
 * 氏のもの（CPU とメモリ）、FuzzARM（ランダムな命令）、NanoBoyAdvance の
 * 作者による hw-test（時間）、mGBA のテスト集。alyosha 氏のものは
 * gba-alyosha.spec.ts にある。`npm run download-gba-tests` でダウンロードする。
 *
 * 失敗するとわかっているものは、理由とともに名前を挙げてある。一覧のどれかが
 * 動くようになったときも失敗にするので、一覧は常に正しい。
 */

import { describe, expect, it } from "vitest";
import type { Gba } from "../src/cores/gba/gba";
import { GbaButton } from "../src/cores/gba/keypad";
import { drawnText, haveGbaTests, loadGba, runFrames, runUntil, tileText, verdict } from "./gba_suite";

describe.skipIf(!haveGbaTests("jsmolka"))("jsmolka's gba-tests", () => {
  it.each(["arm", "thumb", "memory", "bios", "nes", "unsafe"])("%s", (name) => {
    expect(verdict(loadGba(`jsmolka/${name}/${name}.gba`))).toBe("passed");
  });
});

describe.skipIf(!haveGbaTests("fuzzarm"))("FuzzARM", () => {
  // If an instruction gives a wrong result, it stops there and shows it.
  // 命令の結果が違うと、そこで止まってそれを表示する。
  it.each(["ARM_Any", "ARM_DataProcessing", "FuzzARM", "THUMB_Any", "THUMB_DataProcessing"])("%s", (name) => {
    const gba = loadGba(`fuzzarm/${name}.gba`);
    // It is too slow to look at the screen all the time.
    // 毎回画面を見ると遅すぎる。
    runFrames(gba, 700);
    expect(runUntil(gba, () => drawnText(gba, 0, 2), /End of testing/, 300)).toContain("End of testing");
  });
});

/** Lines like "IRQ TIME ROM: PASS 120" or "Toggle Flag: FAIL 92".
 *  "IRQ TIME ROM: PASS 120"や"Toggle Flag: FAIL 92"のような行。 */
function failures(text: string): string[] {
  expect(text).toMatch(/PASS|FAIL/);
  return text.split("\n").filter((line) => line.includes("FAIL"));
}

describe.skipIf(!haveGbaTests("hw-test"))("hw-test", () => {
  it.each([
    "archive/irq/cancel-irq-ie", "archive/irq/cancel-irq-if", "archive/irq/cancel-irq-ime",
    "bus/128kb-boundary", "dma/burst-into-tears", "dma/force-nseq-access", "dma/latch", "dma/start-delay",
    "haltcnt", "irq/irq-delay", "ppu/vmatch-irq-timing",
    "timer/reload", "timer/start-stop", "timer/tick-before-reload",
  ])("%s", (path) => {
    const gba = loadGba(`hw-test/${path}/${path.split("/").pop()}.gba`);
    runFrames(gba, 120);
    expect(failures(tileText(gba, 0))).toEqual([]);
  });

  // This one has a menu. / これにはメニューがある。
  it.each([["DISPSTAT", 0], ["VCOUNT", 1], ["IRQ (IF)", 2], ["DMA", 3]])("ppu/status-irq-dma: %s", (_, entry) => {
    const gba = loadGba("hw-test/ppu/status-irq-dma/status-irq-dma.gba");
    runFrames(gba, 10);
    for (let i = 0; i < entry; i++) tap(gba, GbaButton.Down);
    tap(gba, GbaButton.A);
    // It measures by trying out every cycle of a line, one for each picture.
    // 1 画面に 1 つずつ、1 ラインのすべてのサイクルを試して測る。
    runUntil(gba, () => tileText(gba, 0), /PASS|FAIL/, 2000);
    runFrames(gba, 5);
    expect(failures(tileText(gba, 0))).toEqual([]);
  });
});

function tap(gba: Gba, button: number): void {
  gba.keypad.press(button);
  runFrames(gba, 4);
  gba.keypad.press(0);
  runFrames(gba, 4);
}

/** The entries of mGBA's menu, in order.
 *  mGBA のメニューの項目。順番どおり。 */
const SUITES = [
  "Memory tests", "I/O read tests", "Timing tests", "Timer count-up tests", "Timer IRQ tests",
  "Shifter tests", "Carry tests", "Multiply long tests", "BIOS math tests", "DMA tests",
  "SIO register R/W tests", "SIO timing tests", "Misc. edge case tests", "Video tests",
];

/**
 * What fails, as "test: detail", or only the detail where the report doesn't name
 * the test. A * stands for all details.
 *
 * The H-blank test measures its own loop, and expects numbers from another build
 * of the ROM. In this one, the compiler has put three more instructions behind
 * the second "Halt" than behind the first. So the time between them can't be
 * 4D0h, one line, on any console.
 *
 * 失敗するもの。「テスト名: 詳細」、または、結果にテスト名が出ない場合は
 * 詳細だけ。* はすべての詳細。
 *
 * HBlank のテストは自分のループを測り、別にビルドした ROM の値を期待している。
 * この ROM では、2 回目の Halt のあとに、コンパイラが 1 回目より 3 つ多い命令を
 * 入れている。そのため、その間の時間が 1 ライン（4D0h）になることは、どの
 * 本体でもありえない。
 *
 * The three registers that can't be read here lie between those of the link cable,
 * which isn't connected to anything.
 * 読めない 3 つのレジスタは、通信ケーブルのレジスタの間にある。ケーブルの機能は
 * まだない。
 */
const KNOWN_FAILURES: Record<string, string[]> = {
  "I/O read tests": ["INVALID (136)", "INVALID (142)", "INVALID (15A)"],
  "Misc. edge case tests": ["Hblank", "Flip 1", "Flip 2", "Flip 3", "Flip 4", "Flip 6"],
};

describe.skipIf(!haveGbaTests("mgba"))("mGBA's test suite", () => {
  it.each([
    ["Memory tests", 1552], ["I/O read tests", 130], ["Timing tests", 2020], ["Timer count-up tests", 936], ["Timer IRQ tests", 90],
    ["Shifter tests", 140], ["Carry tests", 93], ["Multiply long tests", 72], ["BIOS math tests", 615],
    ["DMA tests", 1244],
    ["Misc. edge case tests", 12],
  ])("%s", (suite, count) => {
    const gba = loadGba("mgba/suite.gba");
    runFrames(gba, 60);
    for (let i = 0; i < SUITES.indexOf(suite); i++) tap(gba, GbaButton.Down);
    tap(gba, GbaButton.A);
    const screen = runUntil(gba, () => tileText(gba, 1, 32), /\d+\/\d+/, 1000);
    expect(screen).toContain(`/${count}`);

    // It also writes a report where a game would save.
    // ゲームがセーブする場所にも、結果を書き出す。
    const report = Buffer.from(gba.cart.battery).toString("latin1").split("\0")[0];
    const failed = new Set<string>();
    let test = "";
    for (const line of report.split("\n")) {
      const [, name] = /^[^:]+ tests?: (.*)$/.exec(line) ?? [];
      if (name) test = `${name}: `;
      const [, detail] = /^(.*?): Got.*FAIL/.exec(line) ?? [];
      if (detail) failed.add(test + detail);
    }
    const known = KNOWN_FAILURES[suite] ?? [];
    const matches = (entry: string, failure: string) =>
      entry.endsWith("*") ? failure.startsWith(entry.slice(0, -1)) : entry === failure;
    expect([...failed].filter((f) => !known.some((k) => matches(k, f)))).toEqual([]);
    expect(known.filter((k) => ![...failed].some((f) => matches(k, f))), "these work now").toEqual([]);
    if (known.length === 0) expect(screen).toContain(`${count}/${count}`);
  });
});
