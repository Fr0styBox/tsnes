/* Where does a hanging AccuracyCoin test spin? Run it, then histogram PCs.
   AccuracyCoin のテストが終わらないとき、どこで回り続けているのか。テストを実行
   し、PC の値を集計して調べる。 */
import { Button } from "../src/cores/nes/controller";
import { loadNes } from "../tests/helpers";
import { PAGE_OF_SUITE, TESTS } from "../tests/accuracycoin_table";

const [suitePat, idxStr] = process.argv.slice(2).filter((a) => a !== "--");
const suite = Object.keys(PAGE_OF_SUITE).find((s) =>
  s.toLowerCase().includes(suitePat.toLowerCase()),
)!;
const testIndex = parseInt(idxStr, 10);
const t = TESTS.filter((x) => x.suite === suite)[testIndex];
console.log("running:", suite, "/", t.name);

const nes = loadNes("AccuracyCoin.nes");
function press(b: number) {
  nes.setButtons(0, b);
  nes.runFrame();
  nes.runFrame();
  nes.setButtons(0, 0);
  nes.runFrame();
  nes.runFrame();
}
for (let f = 0; f < 60; f++) nes.runFrame();
for (let k = 0; k < 60 && nes.bus.peek(0x14) !== PAGE_OF_SUITE[suite]; k++)
  press(Button.Right);
for (let i = 0; i <= testIndex; i++) press(Button.Down);
press(Button.A);

// Give it 20 seconds of emulated time, then histogram the PC.
// エミュレーション内の時間で 20 秒待ってから、PC を集計する。
for (let f = 0; f < 60 * 20; f++) {
  nes.runFrame();
  const b = nes.bus.peek(t.addr) & 3;
  if (b === 1 || b === 2) {
    console.log("finished, result byte:", nes.bus.peek(t.addr).toString(16));
    process.exit(0);
  }
}
// Run it again from scratch and keep the last PCs in a ring buffer, to see
// where it goes off course.
// 最初から実行し直し、直前までの PC をリングバッファに残して、どこで道を外れ
// たかを調べる。
{
  const nes2 = loadNes("AccuracyCoin.nes");
  const press2 = (b: number) => {
    nes2.setButtons(0, b);
    nes2.runFrame();
    nes2.runFrame();
    nes2.setButtons(0, 0);
    nes2.runFrame();
    nes2.runFrame();
  };
  for (let f = 0; f < 60; f++) nes2.runFrame();
  for (let k = 0; k < 60 && nes2.bus.peek(0x14) !== PAGE_OF_SUITE[suite]; k++)
    press2(Button.Right);
  for (let i = 0; i <= testIndex; i++) press2(Button.Down);
  press2(Button.A);
  const ring: number[] = [];
  const RING = 400;
  for (let i = 0; i < 200_000_000; i++) {
    ring.push(nes2.cpu.pc);
    if (ring.length > RING) ring.shift();
    nes2.stepInstruction();
    if (nes2.cpu.jammed) break;
    const b = nes2.bus.peek(t.addr) & 3;
    if (i % 4096 === 0 && (b === 1 || b === 2)) {
      console.log("finished:", nes2.bus.peek(t.addr).toString(16));
      process.exit(0);
    }
  }
  console.log(
    "jammed:",
    nes2.cpu.jammed,
    "pc",
    nes2.cpu.pc.toString(16),
    "a",
    nes2.cpu.a.toString(16),
    "x",
    nes2.cpu.x.toString(16),
    "sp",
    nes2.cpu.sp.toString(16),
  );
  // Print the trail, deduping tight loops.
  // 通ってきた道筋を出力する。短いループの繰り返しは 1 つにまとめる。
  const trail = ring
    .map((p) => p.toString(16))
    .join(" ")
    .replace(/(\b\w{1,4} )\1{3,}/g, "$1(xN) ");
  console.log(trail.slice(-3000));
}
