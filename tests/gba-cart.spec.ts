/**
 * What a Game Boy Advance cartridge has besides its ROM: memory for saves, and a
 * clock. Four test ROMs by alyosha check SRAM and flash. For the EEPROM and the
 * clock there are none, so these tests do what Nintendo's library does, access by
 * access.
 *
 * ゲームボーイアドバンスのカートリッジにある、ROM 以外のもの。セーブ用の
 * メモリと時計。SRAM とフラッシュメモリは、alyosha 氏の 4 つのテスト ROM で
 * 調べる。EEPROM と時計にはテスト ROM がないので、任天堂のライブラリがする
 * ことを、1 アクセスずつ同じように行う。
 */

import { describe, expect, it } from "vitest";
import type { CartOptions, SaveType } from "../src/cores/gba/cart/cart";
import { CLOCK, Gba } from "../src/cores/gba/gba";
import { haveGbaTests, loadGba, verdict } from "./gba_suite";

describe.skipIf(!haveGbaTests("alyosha"))("alyosha's tests for saves", () => {
  it.each<[string, SaveType]>([
    ["none", "none"], ["sram", "sram"], ["flash64", "flash64"], ["flash128", "flash128"],
  ])("%s", (name, saveType) => {
    const gba = loadGba(`alyosha/save/${name}.gba`);
    expect(gba.cart.saveType).toBe(saveType);
    expect(verdict(gba)).toBe("passed");
  });
});

/** An endless loop, and the names of some parts of the library.
 *  無限ループと、ライブラリの各部分の名前だけの ROM。 */
function cartridge(names: string[], options: CartOptions = {}, size = 0x1000): Gba {
  const rom = new Uint8Array(size);
  new Uint32Array(rom.buffer)[0] = 0xeafffffe; // b .
  names.forEach((name, i) => rom.set(new TextEncoder().encode(name), 0x200 + 32 * i));
  return new Gba(rom, options);
}

const write8 = (gba: Gba, address: number, value: number) => gba.bus.write8(address, value, 0);
const read8 = (gba: Gba, address: number) => gba.bus.read8(address, 0);
const write16 = (gba: Gba, address: number, value: number) => gba.bus.write16(address, value, 0);
const read16 = (gba: Gba, address: number) => gba.bus.read16(address, 0);

describe("which memory a cartridge has", () => {
  it.each<[string, SaveType, number]>([
    ["EEPROM_V124", "eeprom", 0x2000], ["SRAM_V113", "sram", 0x8000], ["SRAM_F_V102", "sram", 0x8000],
    ["FLASH_V126", "flash64", 0x10000], ["FLASH512_V131", "flash64", 0x10000], ["FLASH1M_V103", "flash128", 0x20000],
    ["FLASHY_V1", "none", 0],
  ])("%s", (name, saveType, size) => {
    const { cart } = cartridge([name]);
    expect([cart.saveType, cart.battery.length]).toEqual([saveType, size]);
    // The clock's 16 bytes come after it / その後ろに、時計の 16 バイトが来る
    expect(cartridge(["SIIRTC_V001", name]).cart.battery.length).toBe(size + 16);
  });

  it("can be chosen", () => {
    expect(cartridge(["SRAM_V113"], { saveType: "flash128" }).cart.saveType).toBe("flash128");
  });
});

describe("saves from other places", () => {
  const save = (length: number) => Uint8Array.from({ length }, (_, i) => (i * 7 + 1) & 0xff);

  it("with or without the clock's 16 bytes", () => {
    const [plain, clock] = [cartridge(["FLASH1M_V103"]), cartridge(["SIIRTC_V001", "FLASH1M_V103"])];
    for (const gba of [plain, clock]) {
      for (const length of [0x20000, 0x20010]) {
        gba.cart.battery.fill(0);
        gba.loadBattery(save(length));
        expect(gba.batteryRam()!.subarray(0, 0x20000)).toEqual(save(0x20000));
      }
    }
  });

  it("a small EEPROM's 512 bytes", () => {
    const gba = cartridge(["EEPROM_V124"]);
    gba.loadBattery(save(512));
    expect(gba.batteryRam()!.subarray(0, 512)).toEqual(save(512));
  });

  it("nothing that can't be from this kind of cartridge", () => {
    const gba = cartridge(["SRAM_V113"]);
    const before = gba.batteryRam()!.slice();
    for (const length of [0, 512, 0x2000, 0x10000, 0x20000]) gba.loadBattery(save(length));
    expect(gba.batteryRam()).toEqual(before);
    expect(cartridge([]).batteryRam()).toBeNull();
  });
});

describe("flash memory", () => {
  const command = (gba: Gba, value: number, address = 0x0e005555) => {
    write8(gba, 0x0e005555, 0xaa);
    write8(gba, 0x0e002aaa, 0x55);
    write8(gba, address, value);
  };
  const store = (gba: Gba, address: number, value: number) => {
    command(gba, 0xa0);
    write8(gba, address, value);
  };

  it("says who it is", () => {
    for (const [name, identity] of [["FLASH512_V131", 0x1b32], ["FLASH1M_V103", 0x09c2]] as const) {
      const gba = cartridge([name]);
      command(gba, 0x90);
      expect(read8(gba, 0x0e000000) | (read8(gba, 0x0e000001) << 8)).toBe(identity);
      command(gba, 0xf0);
      expect(read8(gba, 0x0e000000)).toBe(0xff);
    }
  });

  it("only listens after the knock, and can only turn 1 into 0", () => {
    const gba = cartridge(["FLASH1M_V103"]);
    write8(gba, 0x0e001000, 0x12);
    expect(read8(gba, 0x0e001000)).toBe(0xff);
    store(gba, 0x0e001000, 0xf0);
    store(gba, 0x0e001000, 0x3c);
    expect(read8(gba, 0x0e001000)).toBe(0x30);
  });

  it("two banks, and erasing a sector in one of them", () => {
    const gba = cartridge(["FLASH1M_V103"]);
    const select = (bank: number) => {
      command(gba, 0xb0);
      write8(gba, 0x0e000000, bank);
    };
    const all = () => [0x0e001fff, 0x0e002000, 0x0e002fff, 0x0e003000].map((address) => read8(gba, address));
    for (const bank of [0, 1]) {
      select(bank);
      for (const address of [0x0e001fff, 0x0e002000, 0x0e002fff, 0x0e003000]) store(gba, address, 0x10 + bank);
    }
    command(gba, 0x80);
    command(gba, 0x30, 0x0e002000);
    expect(all()).toEqual([0x11, 0xff, 0xff, 0x11]);
    select(0);
    expect(all()).toEqual([0x10, 0x10, 0x10, 0x10]);
    expect(gba.cart.battery[0x11fff]).toBe(0x11);
  });
});

describe("EEPROM", () => {
  const BITS = 0x02000000;

  /** DMA 3, with one bit in each 16-bit unit. / DMA 3 で、16 ビットに 1 ビットずつ。 */
  function dma(gba: Gba, from: number, to: number, count: number): void {
    gba.bus.write32(0x040000d4, from, 0);
    gba.bus.write32(0x040000d8, to, 0);
    gba.bus.write32(0x040000dc, (0x80000000 | count) >>> 0, 0);
    for (let i = 0; i < 8; i++) gba.step();
  }

  function send(gba: Gba, bits: string, chip: number): void {
    [...bits].forEach((bit, i) => write16(gba, BITS + 2 * i, Number(bit)));
    dma(gba, BITS, chip, bits.length);
  }

  function wait(gba: Gba, seconds: number): void {
    const end = gba.time.now + seconds * CLOCK;
    while (gba.time.now < end) gba.step();
  }

  const binary = (n: number | bigint, length: number) => n.toString(2).padStart(length, "0");

  const save = (gba: Gba, block: number, width: number, data: bigint, chip: number) =>
    send(gba, `10${binary(block, width)}${binary(data, 64)}0`, chip);

  function load(gba: Gba, block: number, width: number, chip: number): bigint {
    send(gba, `11${binary(block, width)}0`, chip);
    dma(gba, chip, BITS, 68);
    let result = 0n;
    for (let i = 4; i < 68; i++) result = (result << 1n) | BigInt(read16(gba, BITS + 2 * i) & 1);
    return result;
  }

  const LARGE = 0x01100000;
  it.each([
    ["512 bytes", 6, 0x3f, 0x0d000000, 0x1000],
    ["8 KB", 14, 0x3ff, 0x0d000000, 0x1000],
    ["8 KB, next to a large ROM", 14, 0x3ff, 0x0dffff00, LARGE],
  ])("%s", (_, width, last, chip, romSize) => {
    const gba = cartridge(["EEPROM_V124"], {}, romSize);
    expect(load(gba, 0, width, chip)).toBe(0xffffffffffffffffn);
    const blocks: [number, bigint][] = [[0, 0x0123456789abcdefn], [1, 0xfedcba9876543210n], [last, 0x8000000000000001n]];
    for (const [block, data] of blocks) {
      save(gba, block, width, data, chip);
      expect(read16(gba, chip) & 1, "busy").toBe(0);
      wait(gba, 0.006);
      expect(read16(gba, chip) & 1, "still busy").toBe(0);
      wait(gba, 0.0005);
      expect(read16(gba, chip) & 1, "ready").toBe(1);
    }
    for (const [block, data] of blocks) expect(load(gba, block, width, chip)).toBe(data);
    expect([...gba.cart.battery.subarray(0, 8)]).toEqual([0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef]);
  });

  it("doesn't cover a large ROM", () => {
    const gba = cartridge(["EEPROM_V124"], {}, LARGE);
    gba.cart.rom16[0x800000] = 0x1234;
    expect(read16(gba, 0x0d000000)).toBe(0x1234);
    expect(read16(gba, 0x0dffff00)).toBe(1);
  });

  it("a savestate between a request and its answer", () => {
    const gba = cartridge(["EEPROM_V124"]);
    save(gba, 5, 14, 0x1122334455667788n, 0x0d000000);
    wait(gba, 0.01);
    send(gba, `11${binary(5, 14)}0`, 0x0d000000);
    const copy = cartridge(["EEPROM_V124"]);
    copy.loadState(gba.saveState());
    dma(copy, 0x0d000000, BITS, 68);
    expect(read16(copy, BITS + 2 * (4 + 3)) & 1).toBe(1); // 11h = 0001 0001
    expect(read16(copy, BITS + 2 * (4 + 4)) & 1).toBe(0);
  });
});

describe("the clock", () => {
  const DATA = 0x080000c4;
  const DIRECTIONS = 0x080000c6;
  const CONTROL = 0x080000c8;
  const [SCK, SIO, CS] = [1, 2, 4];

  const secondsTo = (...date: [number, number, number, number, number, number]) =>
    (Date.UTC(...date) - Date.UTC(2000, 0, 1)) / 1000;

  function begin(gba: Gba, command: number): void {
    write16(gba, DATA, SCK);
    write16(gba, DATA, SCK | CS);
    write16(gba, DIRECTIONS, SCK | SIO | CS);
    for (let i = 7; i >= 0; i--) {
      const bit = (command >>> i) & 1 ? SIO : 0;
      write16(gba, DATA, bit | CS);
      write16(gba, DATA, bit | CS | SCK);
    }
  }

  function end(gba: Gba): void {
    write16(gba, DATA, SCK);
    write16(gba, DATA, SCK);
  }

  function readBit(gba: Gba): number {
    write16(gba, DATA, CS);
    write16(gba, DATA, CS | SCK);
    return (read16(gba, DATA) & SIO) >>> 1;
  }

  function readBytes(gba: Gba, count: number): number[] {
    write16(gba, DIRECTIONS, SCK | CS);
    return Array.from({ length: count }, () => {
      let byte = 0;
      for (let i = 0; i < 8; i++) byte |= readBit(gba) << i;
      return byte;
    });
  }

  function ask(gba: Gba, command: number, count: number): number[] {
    begin(gba, command | 1);
    const bytes = readBytes(gba, count);
    end(gba);
    return bytes;
  }

  function tell(gba: Gba, command: number, bytes: number[]): void {
    begin(gba, command);
    for (const byte of bytes) {
      for (let i = 0; i < 8; i++) {
        const bit = (byte >>> i) & 1 ? SIO : 0;
        write16(gba, DATA, bit | CS);
        write16(gba, DATA, bit | CS | SCK);
      }
    }
    end(gba);
  }

  const [RESET, STATUS, DATE_TIME, TIME] = [0x60, 0x62, 0x64, 0x66];

  /** `now`: seconds since the beginning of 2000. / `now`: 2000 年の始まりからの秒数。 */
  function withClock(now?: number): Gba {
    const gba = cartridge(["SIIRTC_V001", "FLASH1M_V103"]);
    if (now !== undefined) gba.setWallClock(Date.UTC(2000, 0, 1) / 1000 + now);
    write16(gba, CONTROL, 1);
    return gba;
  }

  const hex = (bytes: number[]) => bytes.map((byte) => byte.toString(16).padStart(2, "0")).join(" ");

  it("can only be seen after it was asked for, and isn't in every cartridge", () => {
    const gba = cartridge(["SIIRTC_V001"]);
    write16(gba, DIRECTIONS, 5);
    expect(read16(gba, DIRECTIONS)).toBe(0); // the ROM / ROM の値
    write16(gba, CONTROL, 1);
    expect([read16(gba, DIRECTIONS), read16(gba, CONTROL)]).toEqual([5, 1]);
    const without = cartridge(["SRAM_V113"]);
    write16(without, CONTROL, 1);
    expect(read16(without, CONTROL)).toBe(0);
  });

  it("tells the date and time", () => {
    const gba = withClock(secondsTo(2026, 11, 29, 23, 59, 58));
    expect(hex(ask(gba, STATUS, 1))).toBe("40");
    // A Tuesday. Bit 7 of the hour: after noon / 火曜日。時のビット 7 は午後
    expect(hex(ask(gba, DATE_TIME, 7))).toBe("26 12 29 02 a3 59 58");
    expect(hex(ask(gba, TIME, 3))).toBe("a3 59 58");
    while (gba.time.now < 3 * CLOCK) gba.runFrame();
    expect(hex(ask(gba, DATE_TIME, 7))).toBe("26 12 30 03 00 00 01");
  });

  it("knows every day of the century", () => {
    for (let day = 0; day < 36525; day += 1 + (day % 13)) {
      const date = new Date(Date.UTC(2000, 0, 1 + day, 12));
      const [year, month, dayOfMonth, weekday] = ask(withClock(day * 86400), DATE_TIME, 7);
      const expected = [date.getUTCFullYear() - 2000, date.getUTCMonth() + 1, date.getUTCDate(), date.getUTCDay()];
      expect([year, month, dayOfMonth, weekday].map((n) => Number(n.toString(16))), date.toISOString()).toEqual(expected);
    }
  });

  it("can be set, and that stays with the save", () => {
    const start = secondsTo(2026, 5, 1, 10, 0, 0);
    const gba = withClock(start);
    tell(gba, DATE_TIME, [0x24, 0x02, 0x29, 0x05, 0x13, 0x30, 0x00]);
    expect(hex(ask(gba, DATE_TIME, 7))).toBe("24 02 29 05 93 30 00");
    tell(gba, TIME, [0x06, 0x07, 0x08]);
    expect(hex(ask(gba, DATE_TIME, 7))).toBe("24 02 29 05 06 07 08");

    const nextDay = withClock(start + 86400);
    nextDay.cart.battery.set(gba.cart.battery);
    expect(hex(ask(nextDay, DATE_TIME, 7))).toBe("24 03 01 06 06 07 08");
  });

  it("twelve hours, and a reset", () => {
    const gba = withClock(secondsTo(2026, 5, 1, 15, 4, 5));
    tell(gba, STATUS, [0x00]);
    expect(hex(ask(gba, TIME, 3))).toBe("83 04 05");
    tell(gba, TIME, [0x81, 0, 0]);
    tell(gba, STATUS, [0xff]);
    expect(hex(ask(gba, STATUS, 1))).toBe("6a");
    expect(hex(ask(gba, TIME, 3))).toBe("93 00 00");
    tell(gba, RESET, []);
    expect(hex(ask(gba, STATUS, 1))).toBe("00");
    expect(hex(ask(gba, DATE_TIME, 7))).toBe("00 01 01 06 00 00 00");
  });

  it("isn't corrected for a second, but for more", () => {
    const start = secondsTo(2026, 11, 29, 12, 0, 0);
    const wall = Date.UTC(2000, 0, 1) / 1000 + start;
    const gba = withClock(start);
    gba.setWallClock(wall + 1.9);
    expect(hex(ask(gba, TIME, 3))).toBe("92 00 00");
    gba.setWallClock(wall + 60.5);
    expect(hex(ask(gba, TIME, 3))).toBe("92 01 00");
    gba.setWallClock(wall - 60);
    expect(hex(ask(gba, TIME, 3))).toBe("11 59 00"); // before noon, so without bit 7 / 午前なので、ビット 7 はない
  });

  it("a savestate while it is telling the time", () => {
    const gba = withClock(secondsTo(2026, 11, 29, 12, 34, 56));
    begin(gba, DATE_TIME | 1);
    readBytes(gba, 5);
    const copy = withClock(0);
    copy.loadState(gba.saveState());
    expect(hex(readBytes(copy, 2))).toBe("34 56");
  });
});
