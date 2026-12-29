/**
 * AccuracyCoin: 147 tests of NES accuracy in a single ROM, by 100thCoin.
 * https://github.com/100thCoin/AccuracyCoin
 *
 * The ROM was written for an NTSC front-loading console with an RP2A03G CPU and
 * an RP2C02G PPU, which is the machine this emulator models.
 *
 * How to run it without a screen (from AccuracyCoin.asm):
 * - At boot the menu cursor is on the page header (menuCursorYPos=$FF).
 *   Pressing Start there runs every test in the ROM, one after the other
 *   (AutomaticallyRunEveryTestInROM).
 * - $35 (RunningAllTests) is 1 while the tests run, 0 when they are finished.
 *   But "Implied Dummy Reads" borrows all of zero page and blanks it for about
 *   36 frames, so the run is only over once this has stayed 0 for longer.
 * - Each test has one result byte in $400-$4FF. Bits 0-1 are the verdict (0=not
 *   run, 1=PASS, 2=FAIL, 3=running), bits 2-7 the failure code that "FAIL x" on
 *   the screen would show. The README on GitHub explains every failure code of
 *   every test.
 *
 * The TESTS table (accuracycoin_table.ts) comes from the `table "name", $FF,
 * result_addr, entry` records in AccuracyCoin.asm. The five "Power On State"
 * entries aren't listed: they only display information (DRAW tests, with
 * results in page 3), and the ROM itself skips them when it runs all tests.
 *
 * AccuracyCoin: 100thCoin が作った、NES（ファミコン）の正確さを調べるテスト集。
 * 1 つの ROM に 147 個のテストが入っている。
 * https://github.com/100thCoin/AccuracyCoin
 *
 * ROM が想定しているのは、RP2A03G の CPU と RP2C02G の PPU を積んだ NTSC の
 * フロントローディング式の本体で、このエミュレーターが再現しているのも同じ
 * もの。
 *
 * 画面なしで実行する方法（AccuracyCoin.asm による）:
 * - 起動時、メニューのカーソルはページの見出しにある（menuCursorYPos=$FF）。
 *   そこで Start を押すと、ROM の全テストが続けて実行される
 *   （AutomaticallyRunEveryTestInROM）。
 * - $35（RunningAllTests）は、実行中は 1、終わると 0 になる。ただし"Implied
 *   Dummy Reads"がゼロページ全体を借り、約 36 フレームの間 0 で埋める。
 *   そのため、それより長く 0 が続いたときに初めて、全体が終わったと判断できる。
 * - テストごとに、$400-$4FF に結果のバイトが 1 つある。ビット 0〜1 が判定（0=未
 *   実行、1=PASS、2=FAIL、3=実行中）、ビット 2〜7 が失敗コードで、画面の「FAIL
 *   x」に出るものと同じ。各テストの失敗コードの意味は、GitHub の README に
 *   すべて書かれている。
 *
 * TESTS の表（accuracycoin_table.ts）は、AccuracyCoin.asm にある `table "name",
 * $FF, result_addr, entry` の記述から作った。"Power On State"の 5 項目は載せ
 * ていない。情報を表示するだけの DRAW テスト（結果はページ 3）で、全テスト実行
 * では ROM 自身も飛ばす。
 */

import { beforeAll, describe, expect, it } from "vitest";
import { Button } from "../src/cores/nes/controller";
import { haveRom, loadNes } from "./helpers";
import { TESTS } from "./accuracycoin_table";


const ROM = "AccuracyCoin.nes";

// RAM addresses from AccuracyCoin.asm.
// AccuracyCoin.asm にある RAM のアドレス。
const RUNNING_ALL_TESTS = 0x35; // 1 while the run-all batch is in flight / 全テストの実行中は 1
const POST_ALL_TEST_TALLY = 0x37; // tests completed so far, for diagnostics
                                  // これまでに終わったテストの数（原因調査用）

/** Snapshot of $400-$4FF after the run-all batch finishes.
 *  全テストの実行が終わったあとの、$400-$4FF の内容。 */
let results: Uint8Array | null = null;
let runDiagnostic = "";

function runAllTests(): void {
  const nes = loadNes(ROM);

  // Let the menu finish booting (power-on probes, table drawing).
  // メニューの起動が終わるまで待つ（電源投入時の状態の調査、表の描画）。
  for (let f = 0; f < 60; f++) nes.runFrame();

  // At boot the cursor is on the page header, where Start means "run every test
  // in the ROM". Hold it for a few frames so that the controller poll in the
  // NMI can't miss it (controller_New only reacts to the press itself anyway).
  // 起動直後のカーソルはページの見出しにあり、そこでの Start は「ROM の全テスト
  // を実行」を意味する。NMI の中のコントローラー読み取りが見逃さないように、数
  // フレーム押し続ける（controller_New は押した瞬間だけに反応するので、長く
  // 押しても問題ない）。
  nes.setButtons(0, Button.Start);
  for (let f = 0; f < 5; f++) nes.runFrame();
  nes.setButtons(0, 0);

  // The batch runs synchronously inside the NMI handler with NMI then
  // disabled; RunningAllTests ($35) drops back to 0 when it's done. A
  // full run is several minutes of emulated time (the DMA sweeps are
  // slow); cap at 20 to catch hangs.
  // テストはすべて NMI ハンドラの中で続けて実行され、その間 NMI は無効になって
  // いる。終わると RunningAllTests（$35）が 0 に戻る。全部で、エミュレーション
  // 内の時間で数分かかる（DMA のタイミングを少しずつずらすテストが遅い）。止ま
  // らなくなった場合に備え、20 分を上限にする。
  let sawRunning = false;
  let idleFrames = 0;
  const maxFrames = 20 * 60 * 60;
  for (let f = 0; f < maxFrames; f++) {
    nes.runFrame();
    if (nes.bus.peek(RUNNING_ALL_TESTS) !== 0) {
      sawRunning = true;
      idleFrames = 0;
    } else if (sawRunning && ++idleFrames >= 120) {
      break;
    }
  }

  if (!sawRunning) {
    runDiagnostic = "run-all mode never engaged (menu did not take Start)";
  } else if (nes.bus.peek(RUNNING_ALL_TESTS) !== 0) {
    runDiagnostic = `run-all mode hung after ${nes.bus.peek(
      POST_ALL_TEST_TALLY,
    )} tests`;
  }

  results = new Uint8Array(0x100);
  for (let i = 0; i < 0x100; i++) results[i] = nes.bus.peek(0x400 + i);
}

describe.skipIf(!haveRom(ROM))("AccuracyCoin", () => {
  beforeAll(() => {
    runAllTests();
  }, 600_000);

  const suites = [...new Set(TESTS.map((t) => t.suite))];
  for (const suite of suites) {
    describe(suite, () => {
      for (const t of TESTS.filter((t) => t.suite === suite)) {
        it(t.name, () => {
          const byte = results![t.addr - 0x400];
          const status = byte & 3;
          const failCode = byte >> 2;
          const label =
            status === 1
              ? "PASS"
              : status === 2
                ? `FAIL ${failCode}`
                : status === 0
                  ? `never ran${runDiagnostic ? ` (${runDiagnostic})` : ""}`
                  : "still running";
          expect(label, `result byte $${byte.toString(16)}`).toBe("PASS");
        });
      }
    });
  }
});
