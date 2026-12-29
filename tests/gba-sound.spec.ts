/**
 * The sound of the Game Boy Advance. No test ROM listens to it, since a program
 * can't hear anything. So these tests do: they play something and measure what
 * comes out, and compare it with the formulas in the documentation (GBATEK).
 *
 * What a program can notice is tested by others: the registers in mGBA's suite
 * (gba-roms.spec.ts), and when samples are fetched in alyosha's fifo_dma
 * (gba-alyosha.spec.ts).
 *
 * ゲームボーイアドバンスの音声。プログラムには音が聞こえないので、音を確かめる
 * テスト ROM はない。代わりに、ここのテストが聞く。何かを鳴らし、出てきたものを
 * 測って、資料（GBATEK）の式と比べる。
 *
 * プログラムから見える部分は、別のテストが調べている。レジスタは mGBA のテスト集
 * （gba-roms.spec.ts）、サンプルがいつ読まれるかは alyosha の fifo_dma
 * （gba-alyosha.spec.ts）。
 */

import { describe, expect, it } from "vitest";
import { CLOCK, Gba } from "../src/cores/gba/gba";

/** The rate of the console's own output: each sample is one of its values.
 *  本体の出力そのものの周波数。1 サンプルが、出力の値 1 つになる。 */
const RATE = 32_768;

/** An endless loop, and the sound switched on, with all voices on both sides at
 *  full volume.
 *  無限ループだけの ROM。音声はオンで、全チャンネルが左右とも最大音量。 */
function console_(rate = RATE): Gba {
  const rom = new Uint8Array(0x1000);
  new Uint32Array(rom.buffer)[0] = 0xeafffffe; // b .
  const gba = new Gba(rom);
  gba.setSampleRate(rate);
  write(gba, 0x84, 0x80);
  write(gba, 0x80, 0xff77);
  write(gba, 0x82, 0x0002);
  return gba;
}

function write(gba: Gba, register: number, value: number): void {
  gba.bus.write16(0x04000000 + register, value, 0);
}
const status = (gba: Gba): number => gba.bus.read16(0x04000084, 0) & 0x0f;

/** What comes out in the next seconds. / 次の数秒間に出てくる音。 */
function listen(gba: Gba, seconds: number): { left: number[]; right: number[] } {
  const out = new Float32Array(16384);
  const left: number[] = [];
  const right: number[] = [];
  const end = gba.time.now + seconds * CLOCK;
  gba.drainSamples(out);
  while (gba.time.now < end) {
    const next = Math.min(gba.time.now + CLOCK / 60, end);
    while (gba.time.now < next) gba.step();
    const count = gba.drainSamples(out);
    for (let i = 0; i < count; i += 2) {
      // In the units of the mixer, up to 512. / ミキサーの単位で表す。最大 512。
      left.push(out[i] * 512);
      right.push(out[i + 1] * 512);
    }
  }
  return { left, right };
}

/** How often the wave goes from low to high, in a second.
 *  波形が 1 秒に何回 Low から High になるか。 */
function pitch(samples: number[], rate = RATE): number {
  let first = -1;
  let last = -1;
  let count = -1;
  for (let i = 1; i < samples.length; i++) {
    if (samples[i - 1] <= 0 && samples[i] > 0) {
      if (first < 0) first = i;
      last = i;
      count++;
    }
  }
  return (count * rate) / (last - first);
}

const loudness = (samples: number[]): number => Math.max(...samples.map(Math.abs));
const mean = (samples: number[]): number => samples.reduce((a, b) => a + b, 0) / samples.length;

/** Registers of the two pulses. / 2 つの矩形波のレジスタ。 */
const PULSES = [[1, 0x62, 0x64], [2, 0x68, 0x6c]] as const;

describe("the pulses", () => {
  it.each(PULSES)("%i: have the right pitch", (_, shape, control) => {
    for (const n of [1024, 1546, 1797, 1899]) {
      const gba = console_();
      write(gba, shape, 0xf080);
      write(gba, control, 0x8000 | n);
      const expected = 131072 / (2048 - n);
      expect(pitch(listen(gba, 0.5).left) / expected, `${expected} Hz`).toBeCloseTo(1, 2);
    }
  });

  it.each(PULSES)("%i: are high for 12.5, 25, 50 or 75% of the time", (_, shape, control) => {
    [0.125, 0.25, 0.5, 0.75].forEach((part, duty) => {
      const gba = console_();
      write(gba, shape, 0xf000 | (duty << 6));
      write(gba, control, 0x8000 | 1024);
      const { left } = listen(gba, 0.5);
      // (The capacitor moves the wave up or down, but not its two levels apart.)
      // （コンデンサは波形を上下にずらすが、2 つの高さの差は変えない）
      const middle = (Math.max(...left) + Math.min(...left)) / 2;
      expect(left.filter((v) => v > middle).length / left.length).toBeCloseTo(part, 1);
    });
  });

  it("change to a new pitch without starting again", () => {
    const gba = console_();
    write(gba, 0x68, 0xf080);
    write(gba, 0x6c, 0x8000 | 1024);
    listen(gba, 0.1);
    write(gba, 0x6c, 1536);
    expect(pitch(listen(gba, 0.3).left)).toBeCloseTo(256, 0);
  });
});

describe("the envelope", () => {
  it("dies away in steps of n/64 s", () => {
    const gba = console_();
    write(gba, 0x62, 0xf280); // from 15 down, every 2/64 s / 15 から、2/64 秒ごとに下がる
    write(gba, 0x64, 0x8000 | 1984); // 2048 Hz
    const volumes = Array.from({ length: 16 }, () => loudness(listen(gba, 2 / 64).left.slice(-16)));
    // Which 1/64 s it begins with depends on the sequencer.
    // 最初の 1/64 秒がどこから始まるかは、シーケンサによる。
    expect(volumes[0]).toBeGreaterThan(100);
    for (let i = 1; i < 15; i++) expect(volumes[i - 1] - volumes[i], `step ${i}`).toBeGreaterThan(3);
    expect(volumes[15]).toBeLessThan(2);
    expect(status(gba)).toBe(1); // silent, but still playing / 無音だが、まだ鳴っている扱い
  });

  it("grows, and stops at 15", () => {
    const gba = console_();
    write(gba, 0x78, 0x0900);
    write(gba, 0x7c, 0x8000);
    expect(loudness(listen(gba, 1 / 64).left)).toBeLessThan(20);
    listen(gba, 0.3);
    expect(loudness(listen(gba, 0.1).left)).toBeGreaterThan(110);
  });

  it("switches the voice off if it can never be heard", () => {
    const gba = console_();
    write(gba, 0x68, 0xf000);
    write(gba, 0x6c, 0x8000);
    expect(status(gba)).toBe(2);
    write(gba, 0x68, 0x0000);
    expect(status(gba)).toBe(0);
    write(gba, 0x6c, 0x8000);
    expect(status(gba)).toBe(0);
  });
});

describe("the length", () => {
  it.each<[number, number, number, number, number]>([
    [1, 0x62, 0x64, 0xf000, 64], [2, 0x68, 0x6c, 0xf000, 64], [3, 0x72, 0x74, 0x2000, 256], [4, 0x78, 0x7c, 0xf000, 64],
  ])("ends voice %i", (voice, shape, control, loud, longest) => {
    for (const n of [longest - 1, longest - 20, 0]) {
      const gba = console_();
      write(gba, 0x70, 0x80);
      write(gba, shape, loud | n);
      write(gba, control, 0xc000);
      const start = gba.time.now;
      expect(status(gba)).toBe(1 << (voice - 1));
      while (status(gba) !== 0 && gba.time.now < start + 2 * CLOCK) gba.step();
      const units = ((gba.time.now - start) * 256) / CLOCK;
      expect(units).toBeGreaterThan(longest - n - 1.01);
      expect(units).toBeLessThan(longest - n + 0.01);
    }
  });

  it("doesn't matter without bit 14", () => {
    const gba = console_();
    write(gba, 0x62, 0xf03f);
    write(gba, 0x64, 0x8000);
    listen(gba, 0.1);
    expect(status(gba)).toBe(1);
  });
});

describe("the sweep", () => {
  it("moves the pitch by 1/2^n of itself", () => {
    for (const [direction, first] of [[0x08, 2000], [0x00, 1300]]) {
      const gba = console_();
      write(gba, 0x60, 0x74 | direction); // by 1/16, every 7/128 s / 7/128 秒ごとに 1/16 ずつ
      write(gba, 0x62, 0xf080);
      write(gba, 0x64, 0x8000 | first);
      // Keep a distance from the moments when it changes: those depend on the
      // sequencer, but are within 1/128 s.
      // 音程が変わる瞬間は避ける。シーケンサしだいだが、ずれは 1/128 秒以内。
      listen(gba, 1 / 128);
      let n = first;
      for (let i = 0; i < 5; i++) {
        const heard = pitch(listen(gba, 5 / 128).left);
        expect(heard / (131072 / (2048 - n)), `step ${i}`).toBeCloseTo(1, 1);
        n += direction ? -(n >> 4) : n >> 4;
        listen(gba, 2 / 128);
      }
    }
  });

  it("stops the voice when it would get too high", () => {
    const gba = console_();
    write(gba, 0x60, 0x71);
    write(gba, 0x62, 0xf080);
    write(gba, 0x64, 0x8000 | 1400); // half more is above 2047, which is seen at once / 1.5 倍は 2047 を超える。すぐにわかる
    expect(status(gba)).toBe(0);
    write(gba, 0x64, 0x8000 | 1300); // one step is possible, the next isn't / 1 回は上がれるが、次は無理
    expect(status(gba)).toBe(1);
    listen(gba, 0.1);
    expect(status(gba)).toBe(0);
  });
});

describe("the wave", () => {
  /** A slope from 0 to 15, twice in a bank, and one from 15 to 0.
   *  0 から 15 への坂を 1 つのバンクに 2 回。もう 1 つは 15 から 0 への坂。 */
  function slopes(rate = RATE): Gba {
    const gba = console_(rate);
    const fill = (bank: number, up: boolean) => {
      write(gba, 0x70, bank ? 0x00 : 0x40); // the program sees the other one / 見えるのはもう一方
      for (let i = 0; i < 16; i += 2) {
        const at = (n: number) => (up ? n & 15 : 15 - (n & 15));
        const byte = (k: number) => (at(2 * k) << 4) | at(2 * k + 1);
        write(gba, 0x90 + i, byte(i) | (byte(i + 1) << 8));
      }
    };
    fill(0, true);
    fill(1, false);
    return gba;
  }
  /** One sample of the wave for each value of the output.
   *  波形の 1 サンプルが、出力の値 1 つに対応する速さ。 */
  const ONE_EACH = 2048 - 64;
  const levels = (samples: number[]) => samples.map((v) => Math.abs(Math.round(v / 16 + 7.5)));

  it("plays the bank that is selected, upper halves first", () => {
    for (const bank of [0, 1]) {
      const gba = slopes();
      write(gba, 0x70, bank ? 0xc0 : 0x80);
      write(gba, 0x72, 0x2000);
      write(gba, 0x74, 0x8000 | ONE_EACH);
      const heard = levels(listen(gba, 0.1).left.slice(64, 128));
      const start = heard.indexOf(bank ? 15 : 0);
      for (let i = 0; i < 32; i++) expect(heard[start + i], `sample ${i}`).toBe(bank ? 15 - (i & 15) : i & 15);
    }
  });

  it("plays both, one after the other", () => {
    const gba = slopes();
    write(gba, 0x70, 0xa0);
    write(gba, 0x72, 0x2000);
    write(gba, 0x74, 0x8000 | ONE_EACH);
    const heard = levels(listen(gba, 0.1).left.slice(64, 256));
    // Where one slope down ends and the first of two up begins.
    // 下り坂が終わり、2 つの上り坂の最初が始まるところ。
    const start = heard.findIndex((v, i) => v === 0 && heard[i + 1] === 0) + 1;
    expect(start).toBeGreaterThan(0);
    const expected = Array.from({ length: 64 }, (_, i) => (i < 32 ? i & 15 : 15 - (i & 15)));
    expect(heard.slice(start, start + 64)).toEqual(expected);
  });

  it("has five volumes", () => {
    const heard = [0x2000, 0x8000, 0x4000, 0x6000, 0x0000].map((volume) => {
      const gba = slopes();
      write(gba, 0x70, 0x80);
      write(gba, 0x72, volume);
      write(gba, 0x74, 0x8000 | ONE_EACH);
      const { left } = listen(gba, 0.2);
      return Math.max(...left) - Math.min(...left);
    });
    expect(heard.map((v) => Math.round((v / heard[0]) * 100) / 100).map((v) => Math.round(v * 20) / 20)).toEqual([1, 0.75, 0.5, 0.25, 0]);
  });

  it("keeps its samples when the sound is switched off", () => {
    const gba = slopes();
    const before = gba.bus.read16(0x04000092, 0);
    write(gba, 0x84, 0);
    write(gba, 0x84, 0x80);
    write(gba, 0x70, 0x00);
    const other = gba.bus.read16(0x04000092, 0);
    write(gba, 0x70, 0x40);
    expect([gba.bus.read16(0x04000092, 0), other]).toContain(before);
    expect(gba.bus.read16(0x04000092, 0)).toBe(0x6745);
  });
});

describe("the noise", () => {
  /** r = 4, s = 1: a step takes 512 cycles, just as the output's.
   *  r = 4、s = 1。1 ステップが 512 サイクルで、出力と同じ長さになる。 */
  const ONE_EACH = 0x14;
  const bits = (samples: number[]) => samples.map((v) => (v > mean(samples) ? 1 : 0));

  it.each([["127", 0x08, 127], ["32767", 0x00, 32767]])("repeats after %s steps", (_, mode, length) => {
    const gba = console_();
    write(gba, 0x78, 0xf000);
    write(gba, 0x7c, 0x8000 | mode | ONE_EACH);
    const heard = bits(listen(gba, (2.2 * length) / RATE + 0.01).left).slice(8);
    const same = (shift: number) => heard.slice(0, length).every((bit, i) => bit === heard[i + shift]);
    expect(same(length)).toBe(true);
    for (const shift of [1, 7, 31, 63, 100, 126]) expect(same(shift)).toBe(false);
    // As good as random: about as many ones as zeros.
    // でたらめに近い。1 と 0 がほぼ同じ数ある。
    expect(heard.slice(0, length).filter((bit) => bit === 1).length).toBe((length + 1) / 2);
  });
});

describe("samples through the FIFO", () => {
  /** What to play, at 02000000. / 再生するもの。02000000 に置く。 */
  const SOUND = Int8Array.from({ length: 4096 }, (_, i) => Math.round(100 * Math.sin((2 * Math.PI * i) / 64)));

  function playing(channel: 0 | 1, timer: 0 | 1, mixer: number): Gba {
    const gba = console_();
    gba.bus.largeRam.set(new Uint8Array(SOUND.buffer));
    write(gba, 0x82, mixer);
    const dma = channel ? 0xc8 : 0xbc;
    const registers = [0x0000, 0x0200, channel ? 0xa4 : 0xa0, 0x0400, 0, 0xb600];
    registers.forEach((value, i) => write(gba, dma + 2 * i, value));
    write(gba, timer ? 0x104 : 0x100, 0x10000 - 1024); // 16,384 Hz: each sample twice / 各サンプルが 2 回出る
    write(gba, timer ? 0x106 : 0x102, 0x80);
    return gba;
  }

  it.each([
    ["A, timer 0", 0, 0, 0x0304], ["A, timer 1", 0, 1, 0x0704], ["B, timer 0", 1, 0, 0x3008], ["B, timer 1", 1, 1, 0x7008],
  ] as const)("%s", (_, channel, timer, mixer) => {
    const { left, right } = listen(playing(channel, timer, mixer), 0.1);
    expect(left).toEqual(right);
    expect(pitch(left)).toBeCloseTo(256, 0); // 16384 / 64
    // From one sample to the next it moves by the difference between them, times 4.
    // (The capacitor slowly pulls the wave back to the middle, by up to 3 here.)
    // サンプルからサンプルへ、その差の 4 倍だけ動く。（コンデンサが波形をゆっくり
    // 中央へ引き戻すので、ここでは最大 3 の差が出る）
    const start = left.findIndex((v) => Math.abs(v) > 20);
    for (let i = 1; i < 256; i++) {
      const moved = left[start + 2 * i] - left[start + 2 * i - 2];
      expect(Math.abs(moved - 4 * (SOUND[i + 1] - SOUND[i])), `sample ${i}`).toBeLessThan(4);
    }
    expect(loudness(left)).toBeGreaterThan(390);
  });

  it("can be on one side only, and at half the volume", () => {
    const { left, right } = listen(playing(0, 0, 0x0200), 0.1);
    expect(loudness(right)).toBe(0);
    expect(loudness(left)).toBeGreaterThan(190);
    expect(loudness(left)).toBeLessThan(215);
  });

  it("holds the last sample when nothing new comes", () => {
    const gba = console_();
    write(gba, 0x82, 0x0304);
    write(gba, 0xa0, 0x2010);
    write(gba, 0xa2, 0x4030);
    write(gba, 0x100, 0x10000 - 512);
    write(gba, 0x102, 0x80);
    const { left } = listen(gba, 10 / RATE);
    const heard = [...new Set(left.map((v) => Math.round(v / 64)))];
    expect(heard).toEqual([0, 1, 2, 3, 4]); // 10h, 20h, 30h, 40h, times 4 / それぞれの 4 倍
    expect(Math.round(left.at(-1)! / 64)).toBe(4);
  });
});

describe("the mixer", () => {
  function pulse(gba: Gba): Gba {
    write(gba, 0x62, 0xf080);
    write(gba, 0x64, 0x8000 | 1920); // 1024 Hz
    return gba;
  }

  it("sends each voice to the left, the right, or both", () => {
    const heard = [0x1077, 0x0177, 0x1177, 0x2277].map((volume) => {
      const gba = pulse(console_());
      write(gba, 0x80, volume);
      const { left, right } = listen(gba, 0.05);
      return [loudness(left) > 50, loudness(right) > 50];
    });
    expect(heard).toEqual([[true, false], [false, true], [true, true], [false, false]]);
  });

  it("has eight volumes, and three for all voices together", () => {
    const at = (volume: number, all: number): number => {
      const gba = pulse(console_());
      write(gba, 0x80, 0xff00 | volume);
      write(gba, 0x82, all);
      listen(gba, 0.1);
      return loudness(listen(gba, 0.05).left) / 15;
    };
    for (let v = 0; v < 8; v++) expect(at(v << 4, 2), `volume ${v}`).toBeCloseTo(v + 1, 0);
    expect(at(0x70, 1)).toBeCloseTo(4, 0);
    expect(at(0x70, 0)).toBeCloseTo(2, 0);
  });

  it("cuts off what is too loud", () => {
    const gba = console_();
    write(gba, 0x82, 0x330c);
    for (const register of [0xa0, 0xa2, 0xa4, 0xa6]) write(gba, register, 0x7f7f);
    write(gba, 0x100, 0xffff);
    write(gba, 0x102, 0x80);
    expect(loudness(listen(gba, 0.002).left)).toBeLessThanOrEqual(511);
  });

  it("is silent when switched off, and forgets the voices", () => {
    const gba = pulse(console_());
    write(gba, 0x84, 0);
    expect(status(gba)).toBe(0);
    listen(gba, 0.5);
    expect(loudness(listen(gba, 0.1).left)).toBeLessThan(0.1);
    write(gba, 0x80, 0xff77);
    expect(gba.bus.read16(0x04000080, 0)).toBe(0);
    write(gba, 0x84, 0x80);
    expect(gba.bus.read16(0x04000062, 0)).toBe(0);
  });

  it("starts without a bang", () => {
    expect(loudness(listen(console_(), 0.5).left)).toBeLessThan(0.1);
  });
});

describe("the output", () => {
  /** A high voice. At 32,768 Hz it can't come through as it is.
   *  高い音。32,768 Hz では、そのままの形では通れない。 */
  function high(bias: number, rate: number): number[] {
    const gba = console_(rate);
    write(gba, 0x88, bias);
    write(gba, 0x62, 0xf080);
    write(gba, 0x64, 0x8000 | (2048 - 6)); // 21,845 Hz
    return listen(gba, 0.2).left;
  }

  it("turns high voices into lower ones, unless its rate is raised", () => {
    // 32768 - 21845 = 10923. This is what a real GBA does as well.
    // 本物の GBA でもこうなる。
    expect(pitch(high(0x0200, 262_144), 262_144) / 10_923).toBeCloseTo(1, 1);
    expect(pitch(high(0xc200, 262_144), 262_144) / 21_845).toBeCloseTo(1, 1);
  });

  it("has fewer steps then", () => {
    // The samples 0 to 63, which are 0 to 252 in the mixer.
    // サンプル 0〜63。ミキサーでは 0〜252 になる。
    const steps = (bias: number): number => {
      const heard = Array.from({ length: 64 }, (_, value) => {
        const gba = console_();
        write(gba, 0x88, bias);
        write(gba, 0x82, 0x0304);
        write(gba, 0xa0, value * 0x0101);
        write(gba, 0xa2, value * 0x0101);
        write(gba, 0x100, 0xff00);
        write(gba, 0x102, 0x80);
        return Math.round(loudness(listen(gba, 4 / RATE).left));
      });
      return new Set(heard).size;
    };
    expect(steps(0x0200)).toBe(64); // 9 bits / 9 ビット
    expect(steps(0x4200)).toBe(64); // 8
    expect(steps(0x8200)).toBe(32); // 7
    expect(steps(0xc200)).toBe(16); // 6
  });

  it("gives any sample rate the same sound", () => {
    for (const rate of [22_050, 44_100, 48_000, 96_000]) {
      const gba = console_(rate);
      write(gba, 0x68, 0xf080);
      write(gba, 0x6c, 0x8000 | 1750); // 439.8 Hz, nearly an A / ほぼ「ラ」の音
      const { left } = listen(gba, 0.5);
      expect(Math.abs(left.length - rate / 2)).toBeLessThan(3);
      expect(pitch(left, rate) / 439.8).toBeCloseTo(1, 2);
    }
  });
});

it("a savestate brings back every voice in the middle of its sound", () => {
  const gba = console_();
  write(gba, 0x82, 0x0306);
  write(gba, 0x60, 0x79);
  write(gba, 0x62, 0xf380);
  write(gba, 0x64, 0x8000 | 1700);
  write(gba, 0x68, 0xa540);
  write(gba, 0x6c, 0xc000 | 900);
  for (let i = 0; i < 16; i += 2) write(gba, 0x90 + i, i * 0x1357);
  write(gba, 0x70, 0xe0);
  write(gba, 0x72, 0x2000);
  write(gba, 0x74, 0x8000 | 1811);
  write(gba, 0x78, 0xf700);
  write(gba, 0x7c, 0x8000 | 0x23);
  write(gba, 0xa0, 0x1122);
  write(gba, 0xa2, 0x3344);
  write(gba, 0x100, 0xe000);
  write(gba, 0x102, 0x80);
  listen(gba, 0.0123);
  const state = gba.saveState();
  gba.loadState(state); // so both begin with an empty output / 両方とも、空の出力から始めるため
  const copy = console_();
  copy.loadState(state);
  const [a, b] = [listen(gba, 0.3), listen(copy, 0.3)];
  expect(loudness(a.left)).toBeGreaterThan(100);
  expect(b).toEqual(a);
});
