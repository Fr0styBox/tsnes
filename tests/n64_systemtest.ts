/**
 * nemu64-test, the successor of n64-systemtest: thousands of small checks of
 * the console, each compared with what its authors measured on real ones
 * (https://github.com/thelemmy/nemu64-test, MIT). It draws a summary on the
 * screen and sends the details to a debug channel, which is what we read.
 *
 * n64-systemtest.spec.ts runs it with compiled code, and
 * n64-systemtest-interpreted.spec.ts with the interpreters. They are two
 * files because vitest runs files at the same time, and tests in one file one
 * after the other.
 */

import { expect } from "vitest";
import { haveN64Rom, loadN64 } from "./n64_helpers";

const ROM = "n64-systemtest.z64";
export const haveSystemTest = haveN64Rom(ROM);

/** What fails, and is going to: all of it is left out on purpose. */
const KNOWN_FAILURES: ReadonlySet<string> = new Set([
  // Loads and stores ignore the upper half of an address (cpu.ts, "Addressing").
  "LW with address not sign extended",
  "SW with address not sign extended",
  "Address error vs TLB miss (32 bit addressing, upper address bits)",
  "Mapped kuseg address with upper address bits set (32 bit addressing)",
  "Privilege: 32-bit upper address bits and TLB matching",

  // The CPU has no caches here, so memory is always up to date. That is the
  // state a program brings about anyway, by writing back and invalidating,
  // before it depends on what is in memory. These look at what is there before.
  "cache: Read cached vs uncached",
  "data cache: Write back (Using LB 8kb+15 later)",
  "data cache: Write back (Using LBU 8kb+15 later)",
  "data cache: Write back (Using LH 8kb+14 later)",
  "data cache: Write back (Using LW 8kb+14 later)",
  "data cache: Write back (Using LW 8kb+12 later)",
  "data cache: Write back (Using LWU 8kb+12 later)",
  "data cache: Write back (Using LD 8kb+8 later)",
  "data cache: Write back (Using SB 8kb+15 later)",
  "data cache: Write back (Using SH 8kb+14 later)",
  "data cache: Write back (Using SW 8kb+12 later)",
  "data cache: Write back (Using SD 8kb+8 later)",
  "data cache: Write back (Using CACHE with Data-Index Write Back Invalidate)",
  "data cache: Write back (Using CACHE with Data-Index Write Back Invalidate with uncached address)",
  "data cache: Cache Index Load Tag",
  "data cache: Cache Hit Write Back Invalidate)",
  "data cache: Cache Hit Write Back)",
  "data cache: Cache Hit Invalidate)",
  "data cache: Index Write Back Invalidate)",
  "data cache: Create Dirty Exclusive)",
  "cache: Write cache line manually (clean)",
  "cache: Write cache line manually (dirty)",
  "cache: Move cache line",
  "cache: Cache write unused bits",
  "cache: Hit Invalidate keeps dirty flag",
  "cache: Hit Write Back Invalidate keeps dirty flag",
  "cache: Index Write Back Invalidate keeps dirty flag",
  "cache: Conflicting CacheLineIndex vs Ptag",
  "icache: Modify cached",
  "icache: Modify cached (second instruction)",
  "icache: Self-modifying code within basic block (single write)",
  "icache: Cache(IndexInvalidate)",
  "icache: Cache(HitInvalidate)",
  "icache: Cache(Fill)",
  "icache: Cache(IndexStoreTag)",
  "icache: Cache(HitWriteBack)",
  "CACHE icache index invalidate clears valid (TagLo via load tag)",
  "CACHE icache hit invalidate clears valid when line hits",
  "ICACHE: uncached patch does not affect fetched line until invalidate",
  "CACHE icache hit writeback (0x18) pushes line to RAM",
  "DCACHE: cached LW stale after uncached SW until invalidate",
  "DCACHE: hit writeback pushes dirty line to RAM",
  "CACHE dcache index writeback invalidate clears valid (TagLo via load tag)",
  "CACHE dcache create dirty exclusive (0x0D) then store/writeback",
  "CACHE dcache hit writeback invalidate (0x15)",

  // The same, together with repeat mode.
  "MI Repeat: cached writeback",
  "MI Repeat: cached writeback counts",
  "MI Repeat: cached writeback evictions",
  "MI Repeat: cached writeback invalidate ops",
  "MI Repeat: cached writeback high counts",
  "MI Repeat: cached writeback 2 KiB wrap",
  "MI Repeat: cached failed SC does not evict or consume",
]);

export async function runSystemTest(compiled: boolean): Promise<void> {
  const m = loadN64(ROM);
  if (!compiled) m.cpu.jit = m.bus.rsp.jit = m.bus.rdp.jit = null;
  m.bus.isviewer = true;
  let text = "";
  // It takes about four seconds of the console's time.
  for (let frame = 0; frame < 900 && !text.includes("Finished in"); frame++) {
    m.runFrame();
    text += m.bus.isviewerText;
    m.bus.isviewerText = "";
    // Vitest gives up on a test that never lets it have a turn.
    if (frame % 16 === 0) await new Promise((resolve) => setImmediate(resolve));
  }
  expect(text, "it didn't get to the end").toContain("Finished in");

  const failures = new Map<string, string>();
  for (const [, name, message] of text.matchAll(/^Test '(.*?)' (.*failed: .*)$/gm)) {
    if (!failures.has(name)) failures.set(name, message);
  }
  // If this fails right after downloading a newer version of the ROM, it may
  // have new tests, for something that never worked.
  const unexpected = [...failures].filter(([name]) => !KNOWN_FAILURES.has(name));
  expect(unexpected.map(([name, message]) => `${name}: ${message}`)).toEqual([]);

  const ran = [...text.matchAll(/^Running (.*)\.\.\.$/gm)].map(([, name]) => name);
  expect(ran.length).toBeGreaterThan(1000);
  expect(ran.filter((name) => KNOWN_FAILURES.has(name) && !failures.has(name)), "these work now").toEqual([]);
}
