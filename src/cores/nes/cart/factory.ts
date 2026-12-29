import type { RomImage } from "./ines";
import type { Clock, Mapper } from "./mapper";
import { Axrom } from "./mappers/axrom";
import { Cnrom } from "./mappers/cnrom";
import { Mmc1 } from "./mappers/mmc1";
import { Mmc3 } from "./mappers/mmc3";
import { Nrom } from "./mappers/nrom";
import { Uxrom } from "./mappers/uxrom";

export interface MapperOptions {
  /** Use the old-revision MMC3 IRQ semantics (1→0 transitions only). */
  mmc3AltIrq?: boolean;
}

/**
 * Instantiates the right mapper for a parsed ROM. The mapper number is
 * just a community-assigned index (iNES convention) for the cart board's
 * banking hardware.
 */
export function createMapper(
  rom: RomImage,
  clock: Clock,
  opts: MapperOptions = {},
): Mapper {
  let mapper: Mapper;
  // The NES can only address 32 KiB of program and 8 KiB of graphics at a
  // time. Boards with more memory than that swap banks in and out, each in
  // its own way:
  //
  //   0  NROM   no banking at all (Super Mario Bros., Donkey Kong)
  //   1  MMC1   Nintendo's first mapper chip (Zelda, Metroid)
  //   2  UxROM  switches program banks (Mega Man, Castlevania)
  //   3  CNROM  switches graphics banks (Gradius)
  //   4  MMC3   fine-grained banks and a scanline counter (SMB3)
  //   7  AxROM  32 KiB program banks, one-screen mirroring (Battletoads)
  switch (rom.mapperId) {
    case 0:
      mapper = new Nrom(rom, clock);
      break;
    case 1:
      mapper = new Mmc1(rom, clock);
      break;
    case 2:
      mapper = new Uxrom(rom, clock);
      break;
    case 3:
      mapper = new Cnrom(rom, clock);
      break;
    case 4:
      mapper = new Mmc3(rom, clock, opts.mmc3AltIrq);
      break;
    case 7:
      mapper = new Axrom(rom, clock);
      break;
    default:
      throw new Error(`mapper ${rom.mapperId} not supported (yet)`);
  }
  mapper.reset();
  return mapper;
}

/** Mapper ids the emulator can run — used by the UI for friendly errors. */
export const SUPPORTED_MAPPERS: ReadonlyArray<number> = [0, 1, 2, 3, 4, 7];
