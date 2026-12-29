/**
 * Starting a game, in place of the boot ROM (which belongs to Nintendo, so
 * there is none here).
 *
 * Each disc has a small program for this, the APPLOADER. The boot ROM loads
 * it to 0x81200000 and gets three functions from it:
 *
 *   init(print)                       prepare
 *   main(&address, &length, &offset)  what to load next? 0: nothing more
 *   close()                           returns where the game starts
 *
 * They are called here on the emulated processor, with a function in
 * TypeScript in the place of the boot ROM. The apploader also puts the file
 * table where the game will look for it. What else a game expects to find in
 * the first 256 bytes of memory is written below.
 */

import { IDLE_JUMPS } from "./cpu/idle";
import type { GameCube } from "./gamecube";
import { CLOCK } from "./hw/machine";
import { CTR, GPR, LR, MSR, RAM_MASK } from "./memory";

const APPLOADER = 0x2440;
/** Special registers for writing the time base. */
const TIME_LOW = 284;
const TIME_HIGH = 285;
const LOAD_ADDRESS = 0x81200000;
/** Functions called from here return to this place, where there's an endless
 *  loop. The boot ROM's memory is free now. */
const RETURN = 0x81300000;
/** Three words for the results of main(). */
const RESULTS = 0x81300020;
const STACK = 0x81340000;

/** Call a function of the emulated machine. Returns what it returns. */
function call(gc: GameCube, address: number, ...args: number[]): number {
  const { i32 } = gc.mem;
  args.forEach((v, i) => (i32[(GPR >> 2) + 3 + i] = v));
  i32[(GPR >> 2) + 1] = STACK;
  i32[LR >> 2] = RETURN | 0;
  i32[CTR >> 2] = address | 0;
  gc.cpu.pc = address;
  for (let i = 0; gc.cpu.pc !== RETURN; i++) {
    if (i > 10_000_000) throw new Error("the apploader doesn't finish");
    gc.cpu.runBlock(1000);
  }
  return i32[(GPR >> 2) + 3];
}

export function boot(gc: GameCube): void {
  const { mem, disc } = gc;
  const word = (at: number, v: number): void => mem.writePhysical(at, v);
  const read = (at: number): number => mem.readPhysical(at);

  mem.store(0, disc.read(0, 0x20)); // which game this is
  word(0x20, 0x0d15ea5e); // "disease": started the normal way
  word(0x24, 1);
  word(0x28, 24 * 1024 * 1024); // memory
  word(0x2c, 3); // which revision of the machine
  word(0xcc, 0); // NTSC
  word(0xd0, 16 * 1024 * 1024); // ARAM
  word(0xf0, 24 * 1024 * 1024);
  word(0xf8, 162_000_000); // the clocks of the bus and the processor
  word(0xfc, 486_000_000);
  // The processor's time base says what time it is, in ticks since 2000. It's
  // off when the console is, so it's set from the clock with the battery.
  const { settings } = gc.exi;
  const seconds = settings.time + settings.timeOffset;
  const ticks = BigInt(seconds) * BigInt(CLOCK / 12);
  gc.writeSpr(TIME_LOW, Number(BigInt.asIntN(32, ticks)));
  gc.writeSpr(TIME_HIGH, Number(BigInt.asIntN(32, ticks >> 32n)));
  mem.i32[MSR >> 2] = 0x3032; // floats allowed, addresses translated

  const head = new DataView(disc.read(APPLOADER, 0x20).slice().buffer);
  const [entry, size, trailer] = [0x10, 0x14, 0x18].map((at) => head.getUint32(at));
  mem.store(LOAD_ADDRESS, disc.read(APPLOADER + 0x20, size + trailer));
  // Exceptions, until the game has handlers: just go back. System calls are
  // used as a way to wait for the data cache.
  for (let vector = 0x100; vector < 0x1800; vector += 0x100) word(vector, 0x4c000064); // rfi
  word(RETURN & RAM_MASK, 0x48000000); // b .
  word((RETURN & RAM_MASK) + 8, 0x4e800020); // blr: the function that prints
  call(gc, entry, RESULTS, RESULTS + 4, RESULTS + 8);
  const [init, main, close] = [0, 4, 8].map((i) => read(RESULTS + i));
  call(gc, init, RETURN + 8);
  while (call(gc, main, RESULTS, RESULTS + 4, RESULTS + 8)) {
    const [address, length, offset] = [0, 4, 8].map((i) => read(RESULTS + i));
    mem.store(address, disc.read(offset, length));
  }
  gc.cpu.pc = call(gc, close) >>> 0;
  gc.cpu.idleJumps = new Set(IDLE_JUMPS[`${disc.id}-${disc.version}`]);
  gc.cpu.onCodeChange(0x80000000, 24 * 1024 * 1024);
}
