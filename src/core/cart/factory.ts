import type { RomImage } from "./ines";
import type { Clock, Mapper } from "./mapper";
import { Nrom } from "./mappers/nrom";

/**
 * Instantiates the right mapper for a parsed ROM. The mapper number is
 * just a community-assigned index (iNES convention) for the cart board's
 * banking hardware.
 */
export function createMapper(rom: RomImage, clock: Clock): Mapper {
  let mapper: Mapper;
  switch (rom.mapperId) {
    case 0:
      mapper = new Nrom(rom, clock);
      break;
    default:
      throw new Error(`mapper ${rom.mapperId} not supported (yet)`);
  }
  mapper.reset();
  return mapper;
}

/** Mapper ids the emulator can run — used by the UI for friendly errors. */
export const SUPPORTED_MAPPERS: ReadonlyArray<number> = [0];
