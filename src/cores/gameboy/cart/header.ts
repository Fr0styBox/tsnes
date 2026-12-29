/**
 * The cartridge header: what a Game Boy game says about itself.
 *
 * NES ROM files need a header that somebody added later (iNES), because the
 * cartridge says nothing about its own chips. Game Boy cartridges do. Every one
 * has these fields in its ROM:
 *
 *   $0100-$0103  the first instructions, usually "NOP, JP $0150"
 *   $0104-$0133  the Nintendo logo, as a picture of 48 x 8 dots
 *   $0134-$0143  the title, in capital letters
 *   $0143        $80: also has colours; $C0: only for the Game Boy Color
 *                (the last letter of the title in older games)
 *   $0144-$0145  who published it, as two letters...
 *   $0147        which chips are on the board (see factory.ts)
 *   $0148        size of the ROM: 32 KB, doubled this many times
 *   $0149        size of the RAM
 *   $014B        ...or as one number, in older games
 *   $014D        checksum of $0134-$014C
 *
 * The logo is there for lawyers. The boot ROM inside the console scrolls it
 * down the screen, compares it with its own copy, and refuses to start the
 * game if they differ. So everybody who wanted to sell a game without a
 * licence had to print Nintendo's trademark. (A court later decided, in a case
 * about Sega's version of this trick, that such a use is fair.)
 */

export interface GameBoyRom {
  readonly bytes: Uint8Array;
  readonly title: string;
  /** What the game knows about the Game Boy Color. */
  readonly color: "none" | "supported" | "only";
  /** The byte at $0147. */
  readonly type: number;
  readonly ramSize: number;
}

const LOGO = 0x104;
const LOGO_SIZE = 48;

/** Sizes of RAM that $0149 stands for. (1 was never used by a real game, but
 *  some home-made ones mean 2 KB by it.) */
const RAM_SIZES = [0, 0x800, 0x2000, 0x8000, 0x20000, 0x10000];

/** The boot ROM checks this sum, too, and hangs if it is wrong. */
export function headerChecksum(bytes: Uint8Array): number {
  let sum = 0;
  for (let i = 0x134; i < 0x14d; i++) sum = (sum - bytes[i] - 1) & 0xff;
  return sum;
}

/** Could these bytes be a Game Boy game? One file in 256 passes by chance. */
export function looksLikeGameBoy(bytes: Uint8Array): boolean {
  return bytes.length >= 0x8000 && bytes[0x14d] === headerChecksum(bytes);
}

export function parseGameBoyRom(bytes: Uint8Array): GameBoyRom {
  if (bytes.length < 0x150) throw new Error("too short for a Game Boy ROM");
  const flag = bytes[0x143];
  let title = "";
  for (let i = 0x134; i < 0x144; i++) {
    if (bytes[i] < 0x20 || bytes[i] > 0x7e) break;
    title += String.fromCharCode(bytes[i]);
  }
  return {
    bytes,
    title: title.trim(),
    color: !(flag & 0x80) ? "none" : flag & 0x40 ? "only" : "supported",
    type: bytes[0x147],
    ramSize: RAM_SIZES[bytes[0x149]] ?? 0,
  };
}

/** The logo in the header, which is where the boot ROM takes it from, too. */
export function logoOf(bytes: Uint8Array): Uint8Array {
  return bytes.subarray(LOGO, LOGO + LOGO_SIZE);
}

/**
 * Cartridges with several games on them have a complete header, logo included,
 * at the start of each game. That is how a MBC1 board with its unusual wiring
 * (mbc1.ts) can be recognized; the main header doesn't tell.
 */
export function hasLogoAt(bytes: Uint8Array, gameStart: number): boolean {
  const start = gameStart + LOGO;
  if (start + LOGO_SIZE > bytes.length) return false;
  return logoOf(bytes).every((b, i) => b === bytes[start + i]);
}
