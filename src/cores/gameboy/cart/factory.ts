/**
 * From the header's type number ($0147) to the chips on the board.
 *
 * ヘッダの種類の番号（$0147）から、基板に載っているチップを決める。
 */

import type { GameBoyRom } from "./header";
import type { Clock, Mapper } from "./mapper";
import { Mbc1 } from "./mappers/mbc1";
import { Mbc2 } from "./mappers/mbc2";
import { Mbc3 } from "./mappers/mbc3";
import { Mbc5 } from "./mappers/mbc5";
import { NoMapper } from "./mappers/none";

export interface Cartridge {
  readonly mapper: Mapper;
  /** Is there a battery, so that the RAM outlives the evening?
   *  電池があり、電源を切っても RAM の内容が残るか。 */
  readonly battery: boolean;
  /** For the status bar: "MBC3 + RAM, battery, clock".
   *  ステータスバー用。"MBC3 + RAM, battery, clock"など。 */
  readonly description: string;
}

/** Chips this core doesn't have, and what they are known from.
 *  このコアが対応していないチップと、それを使った代表的なソフト。 */
const MISSING: Record<number, string> = {
  0x0b: "MMM01 (several games on one cartridge)",
  0x0c: "MMM01 (several games on one cartridge)",
  0x0d: "MMM01 (several games on one cartridge)",
  0x20: "MBC6 (Net de Get)",
  0x22: "MBC7 (tilt sensor: Kirby Tilt 'n' Tumble)",
  0xfc: "Pocket Camera",
  0xfd: "TAMA5 (Tamagotchi 3)",
  0xfe: "HuC-3 (infrared and clock, by Hudson)",
  0xff: "HuC1 (infrared, by Hudson)",
};

export function createCartridge(rom: GameBoyRom, clock: Clock): Cartridge {
  const { type } = rom;
  const board = (name: string, mapper: Mapper, extras: Record<string, boolean>): Cartridge => {
    const list = Object.keys(extras).filter((extra) => extras[extra]);
    return {
      mapper,
      battery: extras.battery,
      description: name + (rom.ramSize ? " + RAM" : "") + list.map((extra) => `, ${extra}`).join(""),
    };
  };

  switch (type) {
    case 0x00: case 0x08: case 0x09:
      return board("no mapper", new NoMapper(rom), { battery: type === 0x09 });
    case 0x01: case 0x02: case 0x03:
      return board("MBC1", new Mbc1(rom), { battery: type === 0x03 });
    case 0x05: case 0x06:
      return board("MBC2", new Mbc2(rom), { battery: type === 0x06 });
    case 0x0f: case 0x10: case 0x11: case 0x12: case 0x13: {
      const clockChip = type <= 0x10;
      return board("MBC3", new Mbc3(rom, clock, clockChip), { battery: clockChip || type === 0x13, clock: clockChip });
    }
    case 0x19: case 0x1a: case 0x1b: case 0x1c: case 0x1d: case 0x1e: {
      const motor = type >= 0x1c;
      return board("MBC5", new Mbc5(rom, motor), { battery: type === 0x1b || type === 0x1e, rumble: motor });
    }
  }
  const number = `$${type.toString(16).toUpperCase().padStart(2, "0")}`;
  throw new Error(
    MISSING[type]
      ? `this cartridge has a chip that isn't supported: ${MISSING[type]}`
      : `unknown kind of Game Boy cartridge: ${number}`,
  );
}
