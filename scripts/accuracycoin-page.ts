/**
 * AccuracyCoin page-level debug runner.
 *
 * Usage: npx vite-node scripts/accuracycoin-page.ts -- <suite substring> ...
 *
 * Boots the ROM, walks the menu to each requested page with Right
 * presses, presses A (run every test in the suite), and prints the
 * result byte per test. Much faster than the run-all batch when
 * chasing a single failure. With no arguments, lists the suite names.
 *
 * AccuracyCoin をページ単位で実行する、デバッグ用のスクリプト。
 *
 * 使い方: npx vite-node scripts/accuracycoin-page.ts -- <スイート名の一部> ...
 *
 * ROM を起動し、右ボタンでメニューを目的のページまで進め、A を押して（その
 * スイートの全テストを実行）、テストごとに結果のバイトを出力する。1 つの失敗を
 * 追っているときは、全テスト実行よりずっと速い。引数がなければ、スイート名の
 * 一覧を出す。
 */
import { Button } from "../src/cores/nes/controller";
import { loadNes } from "../tests/helpers";
import { PAGE_OF_SUITE, TESTS } from "../tests/accuracycoin_table";

const AUTOMATE_SUITE = 0x34; // 1 while a page's run-all-in-suite is in flight
                             // ページの全テストを実行している間は 1

function press(nes: ReturnType<typeof loadNes>, button: number): void {
  nes.setButtons(0, button);
  nes.runFrame();
  nes.runFrame();
  nes.setButtons(0, 0);
  nes.runFrame();
  nes.runFrame();
}

// Options: --test <index> runs one test (cursor moved down index+1 rows, then
// A); --dump <hex>:<len> prints a RAM range after the run.
// オプション。--test <index> はテストを 1 つだけ実行する（カーソルを index+1 行
// 下げてから A）。--dump <hex>:<len> は、実行後に RAM のその範囲を出力する。
const args = process.argv.slice(2).filter((a) => a !== "--");
let testIndex = -1;
const dumps: Array<[number, number]> = [];
const wanted: string[] = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--test") testIndex = parseInt(args[++i], 10);
  else if (args[i] === "--dump") {
    const [s, l] = args[++i].split(":");
    dumps.push([parseInt(s, 16), parseInt(l, 10)]);
  } else wanted.push(args[i]);
}
if (wanted.length === 0) {
  console.log("suites:", Object.keys(PAGE_OF_SUITE).join(" | "));
  process.exit(0);
}

for (const pat of wanted) {
  const suite = Object.keys(PAGE_OF_SUITE).find((s) =>
    s.toLowerCase().includes(pat.toLowerCase()),
  );
  if (!suite) {
    console.log(`no suite matches "${pat}"`);
    continue;
  }
  const page = PAGE_OF_SUITE[suite];
  const nes = loadNes("AccuracyCoin.nes");
  for (let f = 0; f < 60; f++) nes.runFrame();
  // Presses can be dropped while the NMI redraws a page, so watch the
  // menu's tab position ($14) instead of counting blind.
  // NMI がページを描き直している間は、ボタンが無視されることがある。押した回数
  // を数えるのではなく、メニューのタブの位置（$14）を見る。
  for (let tries = 0; nes.bus.peek(0x14) !== page && tries < 60; tries++) {
    press(nes, Button.Right);
  }
  if (nes.bus.peek(0x14) !== page) {
    console.log(`could not navigate to page ${page} for ${suite}`);
    continue;
  }
  if (testIndex >= 0) {
    // Move the cursor onto the test row, then A runs just that test.
    // カーソルをテストの行に動かしてから A を押すと、そのテストだけが実行さ
    // れる。
    for (let i = 0; i <= testIndex; i++) press(nes, Button.Down);
    press(nes, Button.A);
  } else {
    press(nes, Button.A); // run every test on this page / このページの全テストを実行
  }

  // The suite batch runs inside the NMI handler; AutomateTestSuite ($34)
  // drops to 0 when done (a single test instead flips its result byte
  // from 3/"running" to a verdict). Cap generously to catch hangs.
  // スイートのテストは NMI ハンドラの中でまとめて実行され、終わると
  // AutomateTestSuite（$34）が 0 になる（テスト 1 つだけのときは、代わりに結果
  // のバイトが 3 の"running"から判定に変わる）。止まらなくなったテストに備え
  // て、余裕を持った上限を設ける。
  const suiteTests = TESTS.filter((t) => t.suite === suite);
  const single = testIndex >= 0 ? suiteTests[testIndex] : undefined;
  let sawRunning = false;
  let hung = true;
  for (let f = 0; f < 60 * 90; f++) {
    nes.runFrame();
    const running = single
      ? (nes.bus.peek(single.addr) & 3) !== 1 &&
        (nes.bus.peek(single.addr) & 3) !== 2
      : nes.bus.peek(AUTOMATE_SUITE) !== 0 ||
        // "Implied Dummy Reads" borrows zero page, this flag included.
        // "Implied Dummy Reads"はゼロページを借りる。このフラグも含まれる。
        suiteTests.some((t) => (nes.bus.peek(t.addr) & 3) === 3);
    sawRunning ||= running;
    if (sawRunning && !running) {
      hung = false;
      break;
    }
  }
  console.log(
    `== ${suite} (page ${page})${hung ? "  [HUNG or never ran]" : ""}`,
  );
  if (hung) {
    console.log(
      `   pc=$${nes.cpu.pc.toString(16)} tally $37=${nes.bus.peek(0x37)}`,
    );
  }
  for (const [start, len] of dumps) {
    let line = `   $${start.toString(16)}:`;
    for (let i = 0; i < len; i++) {
      line += " " + nes.bus.peek(start + i).toString(16).padStart(2, "0");
    }
    console.log(line);
  }
  for (const t of single ? [single] : suiteTests) {
    const b = nes.bus.peek(t.addr);
    const st = b & 3;
    const code = b >> 2;
    const label =
      st === 1
        ? "PASS"
        : st === 2
          ? `FAIL ${code}`
          : st === 0
            ? "----"
            : "RUN?";
    console.log(`   ${label.padEnd(9)} ${t.name}  ($${b.toString(16)})`);
  }
}
