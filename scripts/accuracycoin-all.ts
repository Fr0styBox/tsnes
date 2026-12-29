/**
 * AccuracyCoin, page by page: like the run-all batch, but every page gets a
 * fresh console, so a test that hangs costs one page instead of the rest of
 * the ROM. Prints only what doesn't pass.
 *
 * Usage: npx vite-node scripts/accuracycoin-all.ts [-- <suite substring> ...]
 *
 * AccuracyCoin をページごとに実行する。ROM の全テスト実行と似ているが、ページ
 * ごとに新しい本体を用意する。そのため、終わらないテストがあっても、失うのは
 * そのページだけで、ROM の残りは調べられる。合格しなかったものだけを出力する。
 *
 * 使い方: npx vite-node scripts/accuracycoin-all.ts [-- <スイート名の一部> ...]
 */
import { Button } from "../src/cores/nes/controller";
import { loadNes } from "../tests/helpers";
import { PAGE_OF_SUITE, TESTS } from "../tests/accuracycoin_table";

const MENU_PAGE = 0x14;
const AUTOMATE_SUITE = 0x34;

const wanted = process.argv.slice(2).filter((a) => a !== "--");
let pass = 0;
let fail = 0;
for (const [suite, page] of Object.entries(PAGE_OF_SUITE)) {
  if (
    wanted.length > 0 &&
    !wanted.some((w) => suite.toLowerCase().includes(w.toLowerCase()))
  ) {
    continue;
  }
  const nes = loadNes("AccuracyCoin.nes");
  const press = (button: number) => {
    for (const b of [button, 0]) {
      nes.setButtons(0, b);
      nes.runFrame();
      nes.runFrame();
    }
  };
  for (let f = 0; f < 60; f++) nes.runFrame();
  for (let i = 0; nes.bus.peek(MENU_PAGE) !== page && i < 60; i++) {
    press(Button.Right);
  }
  press(Button.A);
  let frames = 0;
  // One test borrows all of zero page, flag included, so also wait for every
  // result byte to leave its "running" state.
  // あるテストはゼロページを全部借り、このフラグもその中に入る。そこで、すべて
  // の結果のバイトが「実行中」でなくなるのも待つ。
  const tests = TESTS.filter((t) => t.suite === suite);
  const busy = () =>
    nes.bus.peek(AUTOMATE_SUITE) !== 0 ||
    tests.some((t) => (nes.bus.peek(t.addr) & 3) === 3);
  while (busy() && ++frames < 60 * 60) {
    nes.runFrame();
  }
  if (frames >= 60 * 60) {
    console.log(`!! ${suite}: hung, pc=$${nes.cpu.pc.toString(16)}`);
  }
  for (const t of tests) {
    const b = nes.bus.peek(t.addr);
    if ((b & 3) === 1) {
      pass++;
      continue;
    }
    fail++;
    const code = (b >> 2).toString(36).toUpperCase();
    const what = ["never ran", "", `FAIL ${code}`, "still running"][b & 3];
    console.log(`${what.padEnd(14)} ${suite} / ${t.name}`);
  }
}
console.log(`${pass} pass, ${fail} fail`);
