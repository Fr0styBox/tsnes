/**
 * The system bus: MI interrupts, VI interrupts, PI and SI DMA, the PIF's
 * joybus, and the path of sound through the AI. Each part is tested on the bus
 * by itself, and krom's Interrupt and Input ROMs test the whole.
 *
 * システムバスのテスト。MI の割り込み、VI 割り込み、PI と SI の DMA、PIF の
 * joybus、AI を通る音の経路を調べる。それぞれをバスの上で個別に試し、全体は
 * krom の Interrupt と Input の ROM で確かめる。
 */

import { describe, expect, it } from "vitest";
import { MI_AI, MI_PI, MI_SI, MI_VI } from "../src/cores/n64/bus";
import { N64, N64Button, packPad } from "../src/cores/n64/n64";
import { haveN64Rom, loadN64 } from "./n64_helpers";

/** Synthetic ROM reused from n64.spec.ts's recipe.
 *  テスト用に作った ROM。作り方は n64.spec.ts と同じ。 */
function makeZ64(): Uint8Array {
  const rom = new Uint8Array(0x2000);
  rom.set([0x80, 0x37, 0x12, 0x40], 0x00);
  rom.set([0x80, 0x00, 0x04, 0x00], 0x08);
  for (let i = 0x1000; i < 0x2000; i++) rom[i] = (i * 7) & 0xff;
  return rom;
}

const MI_INTR_REG = 0x04300008;
const MI_MASK_REG = 0x0430000c;

describe("n64 MI + VI interrupts", () => {
  it("VI interrupt raises MI_INTR each frame and acks via VI_CURRENT", () => {
    const m = new N64(makeZ64());
    const bus = m.bus;
    bus.write32(0x0440000c, 256); // VI_INTR; the boot code leaves it at "never"
                                  // VI_INTR。ブートコードは「発生しない」値にしておく
    expect(bus.read32(MI_INTR_REG) & MI_VI).toBe(0);
    bus.tick(bus.cyclesPerFrame); // sweep one full frame / 1 フレーム分進める
    expect(bus.read32(MI_INTR_REG) & MI_VI).toBe(MI_VI);
    bus.write32(0x04400010, 0); // VI_CURRENT write acks / VI_CURRENT への書き込みで取り下げる
    expect(bus.read32(MI_INTR_REG) & MI_VI).toBe(0);
    bus.tick(bus.cyclesPerFrame); // fires again next frame / 次のフレームでまた発生する
    expect(bus.read32(MI_INTR_REG) & MI_VI).toBe(MI_VI);
  });

  it("MI_MASK gates the CPU IP2 line via set/clear bit pairs", () => {
    const m = new N64(makeZ64());
    const bus = m.bus;
    bus.write32(0x0440000c, 256); // VI_INTR
    bus.tick(bus.cyclesPerFrame);
    expect(m.cpu.cop0[13] & (1 << 10)).toBe(0); // IP2 clear while masked / マスクされている間、IP2 は 0
    bus.write32(MI_MASK_REG, 2 << 6); // set VI mask (bit pair 3) / VI のマスクをセット（ビット対 3）
    expect(m.cpu.cop0[13] & (1 << 10)).not.toBe(0); // pending intr now visible
                                                    // 保留中の割り込みが見えるようになる
    bus.write32(MI_MASK_REG, 1 << 6); // clear VI mask / VI のマスクをクリア
    expect(m.cpu.cop0[13] & (1 << 10)).toBe(0);
  });
});

describe("n64 RSP and RDP status", () => {
  it("a flag that is set and cleared at once stays as it is", () => {
    const { bus } = new N64(makeZ64());
    const status = (v: number): number => {
      bus.write32(0x04040010, v);
      return bus.read32(0x04040010);
    };
    const both = 3 << 5 | 3 << 7 | 3 << 9;
    expect(status(both)).toBe(1); // halted, as it was / 前と同じく停止中
    expect(status(3)).toBe(1);
    expect(status(2 << 7 | 2 << 9)).toBe(1 | 1 << 6 | 1 << 7);
    expect(status(both)).toBe(1 | 1 << 6 | 1 << 7);
    bus.write32(0x04040010, 3 << 3);
    expect(bus.read32(MI_INTR_REG) & 1).toBe(0);
    bus.write32(0x04040010, 2 << 3);
    bus.write32(0x04040010, 3 << 3);
    expect(bus.read32(MI_INTR_REG) & 1).toBe(1);
  });

  it("calls at the end of IMEM return to its start", () => {
    const { bus } = new N64(makeZ64());
    bus.write32(0x04001ffc, 0x0c000040); // jal 0x100
    bus.write32(0x04001000, 0); //          its delay slot / その遅延スロット
    bus.write32(0x04001100, 0xac1f0000); // sw r31, 0(r0)
    bus.write32(0x04001104, 0x0d); //       break
    bus.write32(0x04080000, 0xffc);
    bus.write32(0x04040010, 1);
    bus.tick(5000);
    expect(bus.read32(0x04000000)).toBe(4);
  });

  it("the RDP is busy until a full sync", () => {
    const { bus } = new N64(makeZ64());
    expect(bus.read32(0x0410000c)).toBe(0x80);
    bus.write32(0x9000, 0x27000000); // pipe sync / パイプ同期
    bus.write32(0x9008, 0x29000000); // full sync / フル同期
    bus.write32(0x04100000, 0x9000);
    bus.write32(0x04100004, 0x9008);
    expect(bus.read32(0x0410000c)).toBe(0xa8);
    bus.write32(0x04100004, 0x9010);
    expect(bus.read32(0x0410000c)).toBe(0x80);
  });
});

describe("n64 PI DMA", () => {
  it("copies cart ROM into RDRAM and raises MI_PI", () => {
    const m = new N64(makeZ64());
    const bus = m.bus;
    bus.write32(0x04600000, 0x2000); //   PI_DRAM_ADDR
    bus.write32(0x04600004, 0x10001000); // PI_CART_ADDR (ROM + 0x1000)
    bus.write32(0x0460000c, 0xff); //     PI_WR_LEN: 256 bytes / PI_WR_LEN: 256 バイト
    expect(bus.read32(0x04600010) & 3).toBe(1); // busy / ビジー
    expect(bus.read32(MI_INTR_REG) & MI_PI).toBe(0);
    // This ROM's header asks for the usual speed, about 5 MB a second.
    // この ROM のヘッダは標準の速度を指定している。毎秒約 5 MB。
    bus.tick(256 / 5e6 * 93.75e6 * 1.1);
    expect(bus.read32(0x04600010) & 3).toBe(0);
    for (let i = 0; i < 256; i++) {
      expect(m.peek(0x2000 + i)).toBe(((0x1000 + i) * 7) & 0xff);
    }
    expect(bus.read32(MI_INTR_REG) & MI_PI).toBe(MI_PI);
    bus.write32(0x04600010, 2); // PI_STATUS: clear interrupt / PI_STATUS: 割り込みを取り下げる
    expect(bus.read32(MI_INTR_REG) & MI_PI).toBe(0);
  });
});

describe("n64 PIF joybus", () => {
  /** Build a 1-channel controller-state command block in PIF RAM.
   *  コントローラーの状態を尋ねる 1 チャンネル分のコマンドブロックを、PIF RAM
   *  に作る。 */
  function padQuery(m: N64): void {
    const bus = m.bus;
    // tx=1 rx=4, command 0x01 (read state) on channel 0, then end.
    // tx=1 rx=4、チャンネル 0 にコマンド 0x01（状態の読み取り）、その後に終了。
    bus.write32(0x1fc007c0, 0x01040100);
    bus.write32(0x1fc007c4, 0x00000000);
    bus.write32(0x1fc007c8, 0xfe000000);
    bus.write32(0x1fc007fc, 1); // control byte: run joybus / 制御バイト: joybus を実行
  }

  it("reports pad buttons and stick through the wire format", () => {
    const m = new N64(makeZ64());
    m.setButtons(0, packPad(N64Button.A | N64Button.Z | N64Button.CLeft, 42, -17));
    padQuery(m);
    // Response follows [tx][rx][cmd] directly: bytes 3-6 of PIF RAM.
    // 応答は[tx][rx][cmd]のすぐ後ろ、PIF RAM のバイト 3〜6 に入る。
    const w0 = m.bus.read32(0x1fc007c0) >>> 0;
    const w1 = m.bus.read32(0x1fc007c4) >>> 0;
    expect(w0 & 0xff).toBe(0xa0); // buttons byte 0: A|Z / ボタンのバイト 0: A|Z
    expect(w1 >>> 24).toBe(0x02); // buttons byte 1: C-Left / ボタンのバイト 1: C ボタン左
    expect((w1 >>> 16) & 0xff).toBe(42); // stick X / スティック X
    expect((w1 >>> 8) & 0xff).toBe(0xef); // stick Y: -17 as unsigned / スティック Y: -17 を符号なしで表した値
  });

  it("SI DMA runs the joybus and raises MI_SI", () => {
    const m = new N64(makeZ64());
    m.setButtons(0, packPad(N64Button.Start, 0, 0));
    // Command block staged in RDRAM at 0x3000, DMA'd through the PIF.
    // RDRAM の 0x3000 に用意したコマンドブロックを、DMA で PIF に通す。
    m.bus.write32(0x3000, 0x01040100);
    m.bus.write32(0x3004, 0x00000000);
    m.bus.write32(0x3008, 0xfe000000);
    m.bus.write32(0x04800000, 0x3000); // SI_DRAM_ADDR
    m.bus.write32(0x04800010, 0); //     WR64B: RDRAM → PIF
    m.bus.tick(10000);
    m.bus.write32(0x04800018, 0); //     SI_STATUS: clear interrupt / SI_STATUS: 割り込みを取り下げる
    expect(m.bus.read32(MI_INTR_REG) & MI_SI).toBe(0);
    m.bus.write32(0x04800004, 0); //     RD64B: joybus + PIF → RDRAM / RD64B: joybus を実行し、PIF → RDRAM
    expect(m.bus.read32(0x04800018) & 1).toBe(1); // busy / ビジー
    expect(m.peek(0x3003)).toBe(0);
    m.bus.tick(100000);
    expect(m.bus.read32(MI_INTR_REG) & MI_SI).toBe(MI_SI);
    expect(m.peek(0x3003)).toBe(0x10); // Start in buttons byte 0 / ボタンのバイト 0 にあるスタート
  });

  it("EEPROM round-trips block writes (one transaction per block)", () => {
    const m = new N64(makeZ64());
    const bus = m.bus;
    const run = (cmd: number[]): void => {
      bus.pifRam.fill(0);
      bus.pifRam.set(cmd);
      bus.write32(0x1fc007fc, 1); // control byte: run joybus / 制御バイト: joybus を実行
    };
    // Channels 0-3 skipped, then ch4: write block 2.
    // チャンネル 0〜3 を飛ばし、チャンネル 4 でブロック 2 に書き込む。
    run([0, 0, 0, 0, 10, 1, 0x05, 2, 1, 2, 3, 4, 5, 6, 7, 8, 0, 0xfe]);
    expect(Array.from(m.batteryRam()!.slice(16, 24))).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    // Separate block: read block 2 back.
    // 別のコマンドブロックで、ブロック 2 を読み戻す。
    run([0, 0, 0, 0, 2, 8, 0x04, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0xfe]);
    expect(Array.from(bus.pifRam.slice(8, 16))).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });
});

describe("n64 AI audio", () => {
  const AI_LEN = 0x04500004;
  const AI_STATUS = 0x0450000c;
  /** Queue `n` stereo samples: left counts up, right is its negative.
   *  ステレオのサンプルを `n` 個、再生待ちに入れる。左は増えていく値、右はその
   *  符号を変えたもの。 */
  function queue(m: N64, at: number, n: number): void {
    for (let i = 0; i < n; i++) m.bus.write32(at + 4 * i, ((i * 16) << 16) | ((-i * 16) & 0xffff));
    m.bus.write32(0x04500000, at); // AI_DRAM_ADDR
    m.bus.write32(AI_LEN, 4 * n); //  starts it / 再生が始まる
  }
  const pending = (m: N64) => (m.bus.read32(MI_INTR_REG) & MI_AI) !== 0;

  it("interrupts when a buffer starts to play, and says how much is left", () => {
    const m = new N64(makeZ64());
    const { bus } = m;
    bus.write32(0x04500010, 1521); // AI_DACRATE: 48681812 / 1522 = 31985 Hz
    const cycles = (samples: number) => Math.round((samples / 31985.4) * 93.75e6);
    expect(bus.read32(AI_STATUS) >>> 30).toBe(0);

    queue(m, 0x4000, 320); // 10 ms / 10 ミリ秒
    expect(pending(m)).toBe(true);
    bus.write32(AI_STATUS, 0);
    expect(pending(m)).toBe(false);
    expect(bus.read32(AI_STATUS) >>> 30).toBe(1); // busy / ビジー
    expect(bus.read32(AI_LEN)).toBe(1280);

    bus.tick(cycles(100));
    expect(bus.read32(AI_LEN)).toBe(880);
    queue(m, 0x5000, 160);
    expect(bus.read32(AI_STATUS) >>> 30).toBe(3); // and full / さらに満杯
    expect(pending(m)).toBe(false);
    queue(m, 0x6000, 160); // no room, ignored / 空きがないので無視される

    bus.tick(cycles(230)); // 10 into the second / 2 つ目の 10 サンプル目
    expect(pending(m)).toBe(true);
    expect(bus.read32(AI_STATUS) >>> 30).toBe(1);
    expect(bus.read32(AI_LEN)).toBe(600);
    bus.tick(cycles(160));
    expect(bus.read32(AI_STATUS) >>> 30).toBe(0);
    expect(bus.read32(AI_LEN)).toBe(0);
  });

  it("comes out in stereo, at the page's sample rate", () => {
    const m = new N64(makeZ64());
    m.setSampleRate(48000);
    m.bus.write32(0x04500010, 2027); // half of 48011 Hz / 48011 Hz の半分
    queue(m, 0x4000, 240);
    const out = new Float32Array(4096);
    const n = m.drainSamples(out);
    expect(n / 2).toBeGreaterThan(470);
    expect(n / 2).toBeLessThan(482);
    for (let i = 20; i < 400; i++) {
      expect(out[2 * i]).toBeCloseTo((i * 8) / 32768, 3);
      expect(out[2 * i + 1]).toBe(-out[2 * i]);
    }
  });

  it("is silent, but not absent, when a game plays nothing", () => {
    // The page lets sound set the pace, so there has to be some.
    // ページは音に合わせて進むので、何かしらの音が必要になる。
    const m = new N64(makeZ64());
    m.setSampleRate(48000);
    const out = new Float32Array(8192);
    let n = 0;
    for (let f = 0; f < 60; f++) {
      m.bus.tick(m.bus.cyclesPerFrame);
      n += m.drainSamples(out);
    }
    expect(n / 2 / 48000).toBeCloseTo(60 / m.nominalFps(), 3);
    expect(out.every((s) => s === 0)).toBe(true);
  });
});

describe("n64 VI timing", () => {
  const VI_INTR = 0x0440000c;
  const VI_CURRENT = 0x04400010;
  const console64 = (region: string) => {
    const rom = makeZ64();
    rom[0x3e] = region.charCodeAt(0);
    return new N64(rom);
  };

  it("fields are as long as the TV standard, and the game, want", () => {
    // Before a game has set the VI up.
    // ゲームが VI を設定する前。
    expect(console64("E").nominalFps()).toBeCloseTo(59.83, 1);
    expect(console64("P").nominalFps()).toBeCloseTo(49.92, 1);
    expect(console64("B").nominalFps()).toBeCloseTo(59.8, 0);
    // With what libultra sets for a picture that isn't interlaced.
    // インターレースではない映像のために libultra が設定する値。
    for (const [region, vSync, hSync, fps] of [["E", 0x20d, 0xc15, 59.83], ["P", 0x271, 0xc69, 49.92]] as const) {
      const m = console64(region);
      m.bus.write32(0x04400018, vSync);
      m.bus.write32(0x0440001c, hSync);
      m.bus.tick(m.bus.cyclesPerFrame);
      expect(m.nominalFps()).toBeCloseTo(fps, 1);
    }
  });

  it("the beam moves down the screen", () => {
    const { bus } = console64("E");
    const lines: number[] = [];
    for (let i = 0; i < 21; i++) {
      lines.push(bus.read32(VI_CURRENT));
      bus.tick(bus.cyclesPerFrame / 20);
    }
    expect(lines[0]).toBe(0);
    expect(lines[10]).toBeGreaterThanOrEqual(260);
    expect(lines[10]).toBeLessThanOrEqual(264);
    expect(lines[20]).toBeLessThan(4);
    expect(lines.slice(0, 20)).toEqual([...lines.slice(0, 20)].sort((a, b) => a - b));
  });

  it("interrupts at the line that was asked for, once per field", () => {
    const { bus } = console64("E");
    const lines: number[] = [];
    const watch = (fields: number) => {
      lines.length = 0;
      for (let i = 0; i < 500 * fields; i++) {
        bus.tick(bus.cyclesPerFrame / 500);
        if (!(bus.read32(MI_INTR_REG) & MI_VI)) continue;
        lines.push(bus.read32(VI_CURRENT));
        bus.write32(VI_CURRENT, 0);
      }
      return lines;
    };
    expect(watch(2)).toEqual([]); // the boot code asks for a line that doesn't exist
                                  // ブートコードは存在しないラインを指定している
    bus.write32(VI_INTR, 100);
    expect(watch(2)).toHaveLength(2);
    for (const line of lines) expect(Math.abs(line - 101)).toBeLessThan(3);
    // Changed to a line that has gone by: not in this field.
    // もう過ぎたラインに変えた場合、このフィールドでは発生しない。
    bus.tick(bus.cyclesPerFrame / 2);
    bus.write32(VI_CURRENT, 0);
    bus.write32(VI_INTR, 50);
    expect(bus.read32(MI_INTR_REG) & MI_VI).toBe(0);
    expect(watch(1)).toHaveLength(1);
    expect(Math.abs(lines[0] - 51)).toBeLessThan(3);
  });
});

describe("n64 boot", () => {
  it("leaves behind what the boot code would, by kind of security chip", () => {
    const m = new N64(makeZ64());
    expect(m.bus.read32(0x300)).toBe(1); // NTSC, by default / 標準では NTSC
    expect(m.bus.read32(0x308)).toBe(0xb0000000);
    expect(m.bus.read32(0x310)).toBe(0x3f); // the 6102's seed / 6102 のシード
    expect(m.bus.read32(0x318)).toBe(0x800000); // memory / メモリ容量
    expect(m.bus.read32(0x04040010)).toBe(1); // RSP: halted / RSP: 停止中
    expect(m.cpu.cop0[16] >>> 0).toBe(0x7006e463);
    expect(m.cpu.pc).toBe(0x80000400);
  });

  /** Banjo-Tooie calculates with two of the leftovers. In the real boot code
   *  they are the instructions 0xad090010 and 0xad170014, at 0x73c and 0x750.
   *  「バンジョーとカズーイの大冒険 2」（Banjo-Tooie）は、残った値のうち 2 つを
   *  計算に使う。実際のブートコードでは、0x73c と 0x750 にある命令 0xad090010
   *  と 0xad170014 にあたる。 */
  it("a 6105 leaves pieces of its boot code in memory", () => {
    const rom = makeZ64();
    const view = new DataView(rom.buffer);
    // Any boot code whose words add up to the real one's counts as that.
    // ワードの合計が本物と同じになるブートコードは、すべて本物とみなされる。
    let left = 0x11a49f60e96;
    for (let at = 0x40; at < 0x1000; at += 4) {
      const word = at === 0xffc ? left : Math.floor(left / ((0x1000 - at) / 4)) - (at % 64);
      view.setUint32(at, word);
      left -= word;
    }
    const m = new N64(rom);
    expect(m.rom.cic.name).toBe("6105");
    const { bus } = m;
    for (let i = 0; i < 24; i++) {
      for (const half of [0, 4]) {
        expect(bus.read32(0x2fb1f0 + i * 0xff0 + half)).toBe(view.getUint32(0x738 + i * 8 + half));
      }
    }
    expect(bus.read32(0x2fb1f4)).toBe(view.getUint32(0x73c));
    expect(bus.read32(0x2fe1c0)).toBe(view.getUint32(0x750));
    expect(bus.read32(0x2fb1f8)).toBe(0); // nothing in between / 間には何もない
    expect(bus.read32(0x200)).toBe(view.getUint32(0x750)); // the second half / 後半
    expect(bus.read32(0x300)).toBe(1);
    expect(bus.read32(0x308)).toBe(0xb0000000);
    expect(bus.read32(0x310)).toBe(6105);
    expect(bus.read32(0x318)).toBe(0x800000); // memory, twice / メモリ容量、2 か所
    expect(bus.read32(0x3f0)).toBe(0x800000);
    expect(bus.read32(0x04000000)).toBe(0xa4002000); // wiped / 消去済み
    expect(bus.read32(0x04001ffc)).toBe(0xa4002000);
  });

  it("PAL games find a PAL console", () => {
    const rom = makeZ64();
    rom[0x3e] = "P".charCodeAt(0);
    const m = new N64(rom);
    expect(m.bus.read32(0x300)).toBe(0);
    expect(m.cpu.gpr[2 * 20]).toBe(0);
  });

  it("the reset button stops everything but keeps memory", () => {
    const m = new N64(makeZ64());
    const { bus } = m;
    bus.write32(0x00200000, 1234);
    bus.write32(MI_MASK_REG, 0xaaa); // all on / すべて有効
    bus.write32(0x04400000, 0x320e);
    bus.write32(0x04500004, 4096);
    bus.write32(0x04040010, 1); // RSP: run / RSP: 実行
    m.reset();
    expect(bus.read32(0x00200000)).toBe(1234);
    expect(bus.read32(MI_MASK_REG)).toBe(0);
    expect(bus.read32(MI_INTR_REG)).toBe(0);
    expect(bus.read32(0x04400000)).toBe(0);
    expect(bus.read32(0x0450000c) >>> 30).toBe(0);
    expect(bus.read32(0x04040010) & 1).toBe(1);
    expect(bus.read32(0x30c)).toBe(1); // how the game knows / ゲームはこれで見分ける
  });
});

describe.skipIf(!haveN64Rom("Interrupt/VI/InterruptVI.N64"))("krom InterruptVI", () => {
  it("counts 60 VI interrupts per counter tick", () => {
    const m = loadN64("Interrupt/VI/InterruptVI.N64");
    const region = () => {
      // The counter is drawn at (200,40): hash that 8x64px strip.
      // カウンタは(200,40)に描かれる。その 8x64 ピクセルの帯のハッシュを
      // 求める。
      let h = 0;
      for (let y = 40; y < 48; y++) {
        for (let x = 200; x < 264; x++) h = (h * 31 + m.framebuffer[y * 320 + x]) >>> 0;
      }
      return h;
    };
    for (let i = 0; i < 5; i++) m.runFrame();
    const before = region();
    // 130 frames ≥ two 60-interrupt sleeps: counter must have redrawn.
    // 130 フレームは、割り込み 60 回分の待ち 2 回以上にあたる。カウンタは描き直
    // されているはず。
    for (let i = 0; i < 125; i++) m.runFrame();
    expect(region()).not.toBe(before);
  });
});

describe.skipIf(!haveN64Rom("Input/CPU/InputCPU.N64"))("krom InputCPU", () => {
  it("reflects pad input polled over the joybus", () => {
    const m = loadN64("Input/CPU/InputCPU.N64");
    for (let i = 0; i < 10; i++) m.runFrame();
    const hash = () => {
      let h = 0;
      const fb = m.framebuffer;
      for (let i = 0; i < fb.length; i += 3) h = (h * 31 + fb[i]) >>> 0;
      return h;
    };
    const idle = hash();
    m.setButtons(0, packPad(N64Button.A | N64Button.Up, 80, -80));
    for (let i = 0; i < 10; i++) m.runFrame();
    const pressed = hash();
    expect(pressed).not.toBe(idle);
  });
});
