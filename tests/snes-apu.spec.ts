/**
 * Tests of the SNES APU as a whole. From the side of the S-CPU, a program is
 * uploaded with the real protocol of the IPL ROM, the same handshake that every
 * commercial game goes through at boot. The uploaded SPC program then has to
 * run. There is also a basic test of the DSP: a BRR sample that is keyed on
 * must produce sound.
 *
 * SNES（スーパーファミコン）の APU 全体のテスト。S-CPU の側から、IPL ROM の本来
 * のプロトコルでプログラムを転送する。市販のゲームが起動時に必ず行うのと同じ
 * 手順（ハンドシェイク）。そのあと、転送した SPC のプログラムが動くことを
 * 確かめる。DSP の基本的なテストもあり、BRR サンプルをキーオンすると音が出なけ
 * ればならない。
 */

import { beforeEach, describe, expect, it } from "vitest";
import { SnesApu } from "../src/cores/snes/apu/apu";
import { Snes } from "../src/cores/snes/snes";

// Reuse the synthetic LoROM builder shape from the bus spec.
// バスのテストと同じ形の、合成した LoROM を作る。
function buildRom(): Uint8Array {
  const rom = new Uint8Array(0x8000);
  rom.set([0x58, 0x80, 0xfe], 0); // CLI; BRA -2
  const h = 0x7fb0;
  const title = "TSNES APU TEST       ";
  for (let i = 0; i < 21; i++) rom[h + 0x10 + i] = title.charCodeAt(i);
  rom[h + 0x25] = 0x20;
  rom[h + 0x2c] = 0xff;
  rom[h + 0x2d] = 0xff;
  rom[h + 0x4c] = 0x00;
  rom[h + 0x4d] = 0x80;
  return rom;
}

describe("SNES APU", () => {
  let snes: Snes;
  beforeEach(() => {
    snes = new Snes(buildRom());
  });

  /** Let the console run a bit (the CPU spin loop advances all clocks).
   *  本体を少し進める（CPU が同じ場所を回っている間に、すべてのクロックが
   *  進む）。 */
  function run(masters: number): void {
    const end = snes.bus.master + masters;
    while (snes.bus.master < end) {
      if (!snes.cpu.serviceInterrupts()) snes.cpu.step();
    }
  }

  function port(n: number): number {
    return snes.bus.read(0x2140 + n);
  }

  function waitPort(n: number, value: number, label: string): void {
    for (let tries = 0; tries < 10000; tries++) {
      if (port(n) === value) return;
      run(200);
    }
    expect.fail(`timeout waiting for port${n} == ${value.toString(16)} (${label})`);
  }

  it("boots the IPL, uploads a program through the handshake, runs it", () => {
    // 1. IPL announces readiness with $AA $BB.
    // 1. IPL が $AA $BB で準備完了を知らせる。
    waitPort(0, 0xaa, "IPL ready signature");
    expect(port(1)).toBe(0xbb);

    // 2. Begin transfer to $0200.
    // 2. $0200 への転送を始める。
    snes.bus.write(0x2142, 0x00);
    snes.bus.write(0x2143, 0x02);
    snes.bus.write(0x2141, 0x01); // non-zero = transfer / 0 以外 = 転送
    snes.bus.write(0x2140, 0xcc);
    waitPort(0, 0xcc, "transfer accepted");

    // 3. Upload: MOV $F4,#$77 ; BRA -2  (writes 0x77 to port 0, spins)
    // 3. 転送する内容: MOV $F4,#$77 ; BRA -2（ポート 0 に 0x77 を書き、あとは
    //    同じ場所を回る）
    const program = [0x8f, 0x77, 0xf4, 0x2f, 0xfe];
    program.forEach((byte, i) => {
      snes.bus.write(0x2141, byte);
      snes.bus.write(0x2140, i & 0xff);
      waitPort(0, i & 0xff, `byte ${i} ack`);
    });

    // 4. Jump to $0200: new address, zero in port 1, index += 2.
    // 4. $0200 へジャンプする。新しいアドレスを書き、ポート 1 は 0、番号は 2 つ
    //    進める。
    snes.bus.write(0x2142, 0x00);
    snes.bus.write(0x2143, 0x02);
    snes.bus.write(0x2141, 0x00);
    snes.bus.write(0x2140, (program.length + 2) & 0xff);

    // 5. The uploaded program announces itself.
    // 5. 転送したプログラムが、動いていることを知らせてくる。
    waitPort(0, 0x77, "uploaded program running");
    expect(snes.apu.ram[0x0200]).toBe(0x8f); // program landed in APU RAM
                                             // プログラムが APU の RAM に入っている
  });

  it("DSP produces sound from a keyed-on BRR sample", () => {
    const apu = new SnesApu();
    // BRR sample at $1000: shift 12, filter 0, loop+end on block 1. Its nibbles
    // alternate between +7 and -3, which makes a rough square wave.
    // $1000 の BRR サンプル。シフト 12、フィルタ 0、ブロック 1 にループと終わり
    // の印がある。ニブルは +7 と -3 が交互に並び、おおまかな矩形波になる。
    const brr = [0xc3, 0x7d, 0x7d, 0x7d, 0x7d, 0x7d, 0x7d, 0x7d, 0x7d];
    apu.ram.set(brr, 0x1000);
    // Sample directory at $0200, source 0 → start=$1000 loop=$1000.
    // サンプルの一覧（ディレクトリ）は $0200 にある。音源 0 → 開始=$1000、
    // ループ=$1000。
    apu.ram.set([0x00, 0x10, 0x00, 0x10], 0x0200);

    const w = (reg: number, v: number) => apu.dsp.write(reg, v);
    w(0x5d, 0x02); // DIR = $0200
    w(0x6c, 0x20); // FLG: echo write off, not muted/reset
                   // FLG: エコーの書き込みはオフ、ミュートもリセットもしない
    w(0x0c, 0x7f); // MVOL L / MVOL L（全体の左音量）
    w(0x1c, 0x7f); // MVOL R / MVOL R（全体の右音量）
    w(0x00, 0x7f); // V0 VOL L / ボイス 0 の左音量
    w(0x01, 0x7f); // V0 VOL R / ボイス 0 の右音量
    w(0x02, 0x00); // pitch = $1000 (native rate) / 音程 = $1000（元の速さ）
    w(0x03, 0x10);
    w(0x07, 0x7f); // GAIN: direct, max / GAIN: 直接指定、最大
    w(0x05, 0x00); // ADSR disabled → GAIN / ADSR は無効 → GAIN を使う
    w(0x4c, 0x01); // KON voice 0 / ボイス 0 を KON

    // Run ~1/8 second of SPC time.
    // SPC の時間で約 1/8 秒動かす。
    apu.catchUp(21477272 / 8);
    const n = apu.dsp.outWrite;
    expect(n).toBeGreaterThan(1000);
    let energy = 0;
    for (let i = 0; i < n; i++) energy += Math.abs(apu.dsp.out[i]);
    expect(energy / n).toBeGreaterThan(0.01); // audibly nonzero / 0 ではなく、聞こえる大きさ
  });

  it("APU savestate roundtrip is byte-identical mid-handshake", () => {
    waitPort(0, 0xaa, "IPL ready");
    snes.bus.write(0x2140, 0xcc);
    run(40000);
    const s1 = snes.saveState();
    snes.loadState(s1);
    const s2 = snes.saveState();
    expect(Buffer.from(s2).equals(Buffer.from(s1))).toBe(true);
  });
});
