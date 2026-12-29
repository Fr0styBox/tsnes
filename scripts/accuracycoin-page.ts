/**
 * AccuracyCoin page-level debug runner.
 *
 * Usage: npx vite-node scripts/accuracycoin-page.ts -- <suite substring> ...
 *
 * Boots the ROM, walks the menu to each requested page with Right
 * presses, presses A (run every test in the suite), and prints the
 * result byte per test. Much faster than the run-all batch when
 * chasing a single failure. With no arguments, lists the suite names.
 */
import { Button } from "../src/cores/nes/controller";
import { loadNes } from "../tests/helpers";
import { PAGE_OF_SUITE, TESTS } from "../tests/accuracycoin_table";

const AUTOMATE_SUITE = 0x34; // 1 while a page's run-all-in-suite is in flight

function press(nes: ReturnType<typeof loadNes>, button: number): void {
  nes.setButtons(0, button);
  nes.runFrame();
  nes.runFrame();
  nes.setButtons(0, 0);
  nes.runFrame();
  nes.runFrame();
}

// Options: --test <index> runs one test (cursor moved down index+1 rows,
// then Start); --dump <hex>:<len> prints a RAM range after the run.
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
  for (let tries = 0; nes.bus.peek(0x14) !== page && tries < 60; tries++) {
    press(nes, Button.Right);
  }
  if (nes.bus.peek(0x14) !== page) {
    console.log(`could not navigate to page ${page} for ${suite}`);
    continue;
  }
  if (testIndex >= 0) {
    // Move the cursor onto the test row, then A runs just that test.
    for (let i = 0; i <= testIndex; i++) press(nes, Button.Down);
    press(nes, Button.A);
  } else {
    press(nes, Button.A); // run every test on this page
  }

  // The suite batch runs inside the NMI handler; AutomateTestSuite ($34)
  // drops to 0 when done (a single test instead flips its result byte
  // from 3/"running" to a verdict). Cap generously to catch hangs.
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
