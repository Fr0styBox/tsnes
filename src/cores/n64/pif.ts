/**
 * The PIF, a small 4-bit computer of its own. It starts the console, keeps
 * talking to the cartridge's security chip, and runs the serial bus on which
 * the controllers hang: the "joybus", one wire for each of the four ports,
 * and a fifth to the cartridge, for EEPROM.
 *
 * The game never sees that bus. It leaves a list of commands in the PIF's 64
 * bytes of RAM and finds the answers there, next to the questions:
 *
 *   [bytes to send] [bytes to receive] [what to send...] [room for the answer...]
 *
 * once per port, in order, where 00 instead of a count skips a port, FF is
 * filler and FE ends the list. The last of the 64 bytes tells the PIF what to
 * do. Bit 7 of the receive count comes back set if nobody answered.
 *
 * On the wire, a bit takes 4 microseconds. Asking all controllers takes a
 * few milliseconds, so games do it in the background (SI DMA, in bus.ts).
 */

import type { StateReader, StateWriter } from "../shared/serialize";
import type { PakType } from "./library";

export const PAK_BYTES = 0x8000;

/** RCP cycles, as measured by the ares project: a base, then for each port,
 *  depending on whether something answers. */
const TIME_BASE = 13600;
const TIME_CONTROLLER = 22000;
const TIME_NOBODY = 18000;
const TIME_EEPROM = 20000;
const TIME_SKIP = 1420;

export class Pif {
  readonly ram = new Uint8Array(64);
  /** What is in each controller. */
  readonly paks: PakType[];
  /** Motors that are running, a bit each. */
  rumble = 0;
  /** The game has written to the EEPROM or a Controller Pak. */
  dirty = false;
  /** A Controller Pak has been written to, now or in an earlier session. */
  paksUsed = false;

  /**
   * `eeprom`: 512 or 2048 bytes, or none. `memory`: four Controller Paks.
   * `security`: the cartridge has a 6105 chip. `readPad`: the state of a
   * controller, see packPad() in n64.ts.
   */
  constructor(
    private readonly eeprom: Uint8Array,
    private readonly memory: Uint8Array,
    paks: readonly PakType[],
    private readonly security: boolean,
    private readonly readPad: (port: number) => number,
  ) {
    this.paks = [...paks];
  }

  /** The game has written a new list. Some orders are carried out at once. */
  written(): void {
    if (this.ram[63] & 2) this.challenge();
    this.ram[63] &= ~3;
  }

  /** Run the list. Returns how long that takes, in RCP cycles. */
  run(): number {
    const { ram } = this;
    let time = TIME_BASE;
    let at = 0;
    for (let port = 0; port < 5 && at < 63; ) {
      const send = ram[at++];
      if (send === 0xfe) break;
      if (send === 0xff) {
        time += TIME_SKIP;
        continue;
      }
      // FD resets the port, and so do the upper two bits of a count.
      if (send === 0 || send === 0xfd) {
        time += TIME_SKIP;
        port++;
        continue;
      }
      const receive = ram[at] & 0x3f;
      const query = at + 1;
      const answer = query + (send & 0x3f);
      if (answer + receive > 63) break;
      if (!(send & 0xc0)) {
        ram[at] = receive;
        time += port === 4 ? TIME_EEPROM : TIME_CONTROLLER;
        const known = port === 4
          ? this.eepromCommand(query, answer, receive)
          : this.controllerCommand(port, query, answer);
        if (!known) {
          ram[at] |= 0x80;
          time += TIME_NOBODY - TIME_CONTROLLER;
        }
      }
      at = answer + receive;
      port++;
    }
    return time;
  }

  // ---- controllers ---------------------------------------------------------------

  private controllerCommand(port: number, query: number, answer: number): boolean {
    const { ram } = this;
    const pak = this.paks[port];
    switch (ram[query]) {
      case 0xff: // reset, and then the same as
      case 0x00: // who are you? A controller, and whether there is a pak in it.
        ram[answer] = 0x05;
        ram[answer + 1] = 0x00;
        ram[answer + 2] = pak === "none" ? 2 : 1;
        return true;
      case 0x01: { // buttons and stick
        const word = this.readPad(port);
        ram[answer] = word >>> 8;
        ram[answer + 1] = word;
        ram[answer + 2] = word >>> 16; // X
        ram[answer + 3] = word >>> 24; // Y
        return true;
      }
      case 0x02: { // read 32 bytes from the pak
        const addr = pakAddress(ram, query);
        for (let i = 0; i < 32; i++) ram[answer + i] = this.readPak(port, addr + i);
        ram[answer + 32] = pakChecksum(ram, answer) ^ (pak === "none" ? 0xff : 0);
        return true;
      }
      case 0x03: { // write 32 bytes to it
        const addr = pakAddress(ram, query);
        for (let i = 0; i < 32; i++) this.writePak(port, addr + i, ram[query + 3 + i]);
        ram[answer] = pakChecksum(ram, query + 3) ^ (pak === "none" ? 0xff : 0);
        return true;
      }
    }
    return false;
  }

  /**
   * Paks have 64KB of addresses. The lower half is a Controller Pak's memory.
   * The upper half is for paks of other kinds: a Rumble Pak identifies itself
   * at 0x8000, and its motor is at 0xc000.
   */
  private readPak(port: number, addr: number): number {
    const pak = this.paks[port];
    if (pak === "controller" && addr < PAK_BYTES) return this.memory[port * PAK_BYTES + addr];
    return pak === "rumble" && addr >= 0x8000 && addr < 0x9000 ? 0x80 : 0;
  }

  private writePak(port: number, addr: number, value: number): void {
    const pak = this.paks[port];
    if (pak === "controller" && addr < PAK_BYTES) {
      this.memory[port * PAK_BYTES + addr] = value;
      this.dirty = this.paksUsed = true;
    } else if (pak === "rumble" && addr >= 0xc000) {
      this.rumble = value & 1 ? this.rumble | (1 << port) : this.rumble & ~(1 << port);
    }
  }

  // ---- EEPROM ----------------------------------------------------------------------

  /** In blocks of 8 bytes. */
  private eepromCommand(query: number, answer: number, receive: number): boolean {
    const { ram, eeprom } = this;
    if (eeprom.length === 0) return false;
    const at = (ram[query + 1] * 8) % eeprom.length;
    switch (ram[query]) {
      case 0xff:
      case 0x00: // who are you?
        ram[answer] = 0x00;
        ram[answer + 1] = eeprom.length > 512 ? 0xc0 : 0x80;
        ram[answer + 2] = 0x00; // bit 7: still busy with the last write
        return true;
      case 0x04:
        for (let i = 0; i < receive; i++) ram[answer + i] = eeprom[at + (i & 7)];
        return true;
      case 0x05:
        for (let i = 0; i < 8; i++) eeprom[at + i] = ram[query + 2 + i];
        ram[answer] = 0x00;
        this.dirty = true;
        return true;
    }
    return false;
  }

  // ---- security ----------------------------------------------------------------------

  /**
   * Cartridges with a 6105 chip can be asked a riddle at any time: 30 digits
   * of 4 bits, which the chip turns into 30 others. Banjo-Tooie does, and uses
   * the answer as a key: some of its files are encrypted with it, so that a
   * copy with an easier chip can't even read them.
   *
   * Each digit is scrambled with a key that depends on the digit before, by
   * one of two tables that take turns by odd-looking rules. (Worked out by
   * X-Scale in 2011, by comparing questions and answers. Any other chip
   * apparently just inverts everything.)
   */
  private challenge(): void {
    const { ram } = this;
    let key = 0xb;
    let table = 0;
    for (let i = 0; i < 30; i++) {
      const at = 0x30 + (i >> 1);
      const shift = i & 1 ? 0 : 4;
      const asked = (ram[at] >> shift) & 15;
      let digit = ~asked & 15;
      if (this.security) {
        digit = (key + 5 * asked) & 15;
        key = KEYS[16 * table + digit];
        const high = digit >> 3;
        const low = (high ? ~digit : digit) & 7;
        let next = low % 3 === 1 ? high : 1 - high;
        if (table === 1) {
          if (digit === 0x1 || digit === 0x9) next = 1;
          if (digit === 0xb || digit === 0xe) next = 0;
        }
        table = next;
      }
      ram[at] = (ram[at] & ~(15 << shift)) | (digit << shift);
    }
    ram[0x2e] = ram[0x2f] = 0; // answered
  }

  // ---- savestates ----------------------------------------------------------------------

  saveState(w: StateWriter): void {
    w.bytes(this.ram);
    w.bytes(this.eeprom);
    for (const pak of this.paks) w.u8(PAKS.indexOf(pak));
    this.paks.forEach((pak, port) => {
      if (pak === "controller") w.bytes(this.pakMemory(port));
    });
    w.u8(this.rumble);
    w.bool(this.paksUsed);
  }

  loadState(r: StateReader): void {
    r.bytes(this.ram);
    r.bytes(this.eeprom);
    for (let i = 0; i < 4; i++) this.paks[i] = PAKS[r.u8()] ?? "none";
    this.paks.forEach((pak, port) => {
      if (pak === "controller") r.bytes(this.pakMemory(port));
    });
    this.rumble = r.u8();
    this.paksUsed = r.bool();
  }

  private pakMemory(port: number): Uint8Array {
    return this.memory.subarray(port * PAK_BYTES, (port + 1) * PAK_BYTES);
  }
}

const PAKS: readonly PakType[] = ["none", "controller", "rumble"];

const KEYS = [
  0x4, 0x7, 0xa, 0x7, 0xe, 0x5, 0xe, 0x1, 0xc, 0xf, 0x8, 0xf, 0x6, 0x3, 0x6, 0x9,
  0x4, 0x1, 0xa, 0x7, 0xe, 0x5, 0xe, 0x1, 0xc, 0x9, 0x8, 0x5, 0x6, 0x3, 0xc, 0x9,
];

/** A multiple of 32. The five bits below are a checksum of it, which a
 *  controller would use to notice bad contact; we have none. */
const pakAddress = (ram: Uint8Array, query: number): number => ((ram[query + 1] << 8) | ram[query + 2]) & 0xffe0;

/** The controller answers each transfer with a CRC of the 32 bytes, and
 *  games compare. Polynomial x^8 + x^7 + x^2 + 1. */
function pakChecksum(ram: Uint8Array, from: number): number {
  let crc = 0;
  for (let i = 0; i <= 32; i++) {
    for (let bit = 7; bit >= 0; bit--) {
      const out = crc & 0x80;
      crc = ((crc << 1) | (i < 32 ? (ram[from + i] >> bit) & 1 : 0)) & 0xff;
      if (out) crc ^= 0x85;
    }
  }
  return crc;
}

/**
 * Prepare a Controller Pak, as a game would do before its first use. It has
 * 128 pages of 256 bytes:
 *
 *   page 0      an identification, four times, in case one gets damaged
 *   page 1, 2   which page follows which, like a FAT on a floppy; and a copy
 *   page 3, 4   the names of up to 16 saves ("notes")
 *   the rest    saves
 */
export function formatPak(pak: Uint8Array): void {
  const view = new DataView(pak.buffer, pak.byteOffset, PAK_BYTES);
  pak.fill(0);
  // A serial number would be here. Any will do.
  for (const block of [0x20, 0x60, 0x80, 0xc0]) {
    for (let i = 0; i < 24; i++) pak[block + i] = 0x10 + i;
    view.setUint16(block + 24, 1); //      device
    view.setUint8(block + 26, 1); //       banks of 32KB
    view.setUint8(block + 27, 0); //       version
    let sum = 0;
    for (let i = 0; i < 28; i += 2) sum += view.getUint16(block + i);
    view.setUint16(block + 28, sum & 0xffff);
    view.setUint16(block + 30, (0xfff2 - sum) & 0xffff);
  }
  for (const table of [0x100, 0x200]) {
    let sum = 0;
    for (let page = 5; page < 128; page++) {
      view.setUint16(table + 2 * page, 3); // free
      sum += 3;
    }
    view.setUint8(table + 1, sum & 0xff);
  }
}
