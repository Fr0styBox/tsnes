/* Temporary probe: log DMC DMA stall windows + $4015 writes while the
 * ROM's "Explicit DMA Abort" test runs.
 * 一時的な調査用。ROM の「Explicit DMA Abort」テストの実行中に、DMC の DMA が
 * CPU を止めた期間と、$4015 への書き込みを記録する。 */
import { writeFileSync } from "node:fs";
import { Button } from "../src/cores/nes/controller";
import { loadNes } from "../tests/helpers";

const nes = loadNes("AccuracyCoin.nes");
const bus = nes.bus as any;
const dmc = nes.apu.dmc as any;

let logOn = false;
const log: string[] = [];
const cyc = () => nes.clock.cpuCycles;

const origStalls = bus.dmaStalls.bind(bus);
bus.dmaStalls = (addr: number) => {
  const start = cyc();
  origStalls(addr);
  if (logOn)
    log.push(
      `stall ${start + 1}..${cyc()} (${cyc() - start} cyc) addr=$${addr.toString(16)}`,
    );
};
const origWrite = bus.rawWrite.bind(bus);
bus.rawWrite = (addr: number, v: number) => {
  if (logOn && (addr === 0x4015 || addr === 0x4010))
    log.push(`write $${addr.toString(16)} = $${v.toString(16)} @ ${cyc()}`);
  origWrite(addr, v);
};
const origFetch = dmc.completeFetch.bind(dmc);
dmc.completeFetch = (v: number) => {
  if (logOn) log.push(`  fetch done @ ${cyc()} val=$${v.toString(16)}`);
  origFetch(v);
};

function press(b: number) {
  nes.setButtons(0, b);
  nes.runFrame();
  nes.runFrame();
  nes.setButtons(0, 0);
  nes.runFrame();
  nes.runFrame();
}

for (let f = 0; f < 60; f++) nes.runFrame();
for (let t = 0; t < 60 && nes.bus.peek(0x14) !== 12; t++) press(Button.Right);
for (let i = 0; i <= 8; i++) press(Button.Down); // Explicit DMA Abort row / Explicit DMA Abort の行
logOn = true;
press(Button.A);
for (let f = 0; f < 600; f++) {
  nes.runFrame();
  const b = nes.bus.peek(0x479); // result_ExplicitDMAAbort / result_ExplicitDMAAbort（結果のバイト）
  if ((b & 3) === 1 || (b & 3) === 2) break;
}
logOn = false;

writeFileSync(
  "/private/tmp/claude-501/-Users-jake-personal-tsnes/c713fb74-b554-4feb-bb84-714f7a0049c5/scratchpad/dmalog.txt",
  log.join("\n"),
);
console.log("result:", nes.bus.peek(0x479).toString(16));
let dump = "$50:";
for (let i = 0; i < 16; i++)
  dump += " " + nes.bus.peek(0x50 + i).toString(16).padStart(2, "0");
console.log(dump);
