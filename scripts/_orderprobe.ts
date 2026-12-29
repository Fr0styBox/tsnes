/* Reproduce the run-all order dependence of "DMC DMA Bus Conflicts".
   全テスト実行のとき、「DMC DMA Bus Conflicts」の結果がテストの順序に左右される
   現象を再現する。 */
import { Button } from "../src/cores/nes/controller";
import { loadNes } from "../tests/helpers";

const nes = loadNes("AccuracyCoin.nes");
const bus = nes.bus as any;
const ring: string[] = [];
const push = (s: string) => {
  ring.push(s);
  if (ring.length > 120) ring.shift();
};
const origPad = bus.readPad.bind(bus);
bus.readPad = (port: number) => {
  const v = origPad(port);
  push(`pad${port} @${nes.clock.cpuCycles} -> ${v}`);
  return v;
};
const origWrite = bus.rawWrite.bind(bus);
bus.rawWrite = (a: number, v: number) => {
  if (a === 0x4016)
    push(`strobe write ${v & 1} @${nes.clock.cpuCycles}`);
  origWrite(a, v);
};
function press(b: number) {
  nes.setButtons(0, b);
  for (let i = 0; i < 3; i++) nes.runFrame();
  nes.setButtons(0, 0);
  for (let i = 0; i < 3; i++) nes.runFrame();
}
for (let f = 0; f < 60; f++) nes.runFrame();
nes.setButtons(0, Button.Start);
for (let f = 0; f < 5; f++) nes.runFrame();
nes.setButtons(0, 0);

const RESULT = 0x46b; // result_DMABusConflict / result_DMABusConflict（結果のバイト）
for (let f = 0; f < 20 * 60 * 60; f++) {
  nes.runFrame();
  const b = nes.bus.peek(RESULT) & 3;
  if (b === 1 || b === 2) break;
}
console.log("DMC Bus Conflicts result:", nes.bus.peek(RESULT).toString(16));
for (const base of [0x50, 0x500, 0x520]) {
  let line = `$${base.toString(16)}:`;
  for (let i = 0; i < 16; i++)
    line += " " + nes.bus.peek(base + i).toString(16).padStart(2, "0");
  console.log(line);
}
