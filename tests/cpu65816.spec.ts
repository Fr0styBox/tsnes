/**
 * 65C816 verification against the SingleStepTests vectors (the
 * community successor to TomHarte's ProcessorTests): per-opcode JSON
 * files, 10,000 cases each, covering every M/X/E combination, decimal
 * mode, and the cycle-by-cycle bus activity. This is the SNES
 * equivalent of the NES core's nestest golden log — only ~570x bigger.
 *
 * Cycle states are strings like "dp-r-mx-": 'd' (VDA) and/or 'p' (VPA)
 * mark a real bus access, 'r'/'w' its direction. Cycles with neither
 * d nor p are internal — the address bus floats and we only require
 * our core to have an internal cycle there too.
 *
 * Run subset while iterating:  OPCODES=a9,69 npx vitest run tests/cpu65816.spec.ts
 */

import { describe, expect, it } from "vitest";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { type Bus65816, W65816 } from "../src/cores/snes/cpu/cpu65816";
import { romPath } from "./helpers";

const DIR = romPath("65816/v1");

interface TestCase {
  name: string;
  initial: CpuState;
  final: CpuState;
  cycles: [number | null, number | null, string][];
}

interface CpuState {
  pc: number;
  s: number;
  p: number;
  a: number;
  x: number;
  y: number;
  dbr: number;
  d: number;
  pbr: number;
  e: number;
  ram: [number, number][];
}

/** Thrown by the bus when the per-test cycle budget is exhausted —
 *  the vectors truncate MVN/MVP mid-flight at 100 cycles. */
class BudgetStop extends Error {}

/** Records each bus event for comparison with the vector's cycle list. */
class VectorBus implements Bus65816 {
  mem = new Map<number, number>();
  cycles: { addr: number; value: number; kind: "r" | "w" | "i" }[] = [];
  limit = Infinity;

  reset(ram: [number, number][], limit: number): void {
    this.mem.clear();
    this.cycles.length = 0;
    this.limit = limit;
    for (const [a, v] of ram) this.mem.set(a, v);
  }

  private guard(): void {
    if (this.cycles.length >= this.limit) throw new BudgetStop();
  }

  read(addr: number): number {
    this.guard();
    const v = this.mem.get(addr) ?? 0;
    this.cycles.push({ addr, value: v, kind: "r" });
    return v;
  }

  write(addr: number, value: number): void {
    this.guard();
    this.mem.set(addr, value);
    this.cycles.push({ addr, value, kind: "w" });
  }

  idle(): void {
    this.guard();
    this.cycles.push({ addr: -1, value: -1, kind: "i" });
  }
}

function applyState(cpu: W65816, s: CpuState): void {
  cpu.pc = s.pc;
  cpu.s = s.s;
  cpu.p = s.p;
  cpu.a = s.a;
  cpu.x = s.x;
  cpu.y = s.y;
  cpu.dbr = s.dbr;
  cpu.d = s.d;
  cpu.pbr = s.pbr;
  cpu.e = s.e === 1;
  cpu.waiting = false;
  cpu.stopped = false;
}

function diffState(cpu: W65816, bus: VectorBus, t: TestCase): string | null {
  const f = t.final;
  const regs: [string, number, number][] = [
    ["pc", cpu.pc, f.pc],
    ["s", cpu.s, f.s],
    ["p", cpu.p, f.p],
    ["a", cpu.a, f.a],
    ["x", cpu.x, f.x],
    ["y", cpu.y, f.y],
    ["dbr", cpu.dbr, f.dbr],
    ["d", cpu.d, f.d],
    ["pbr", cpu.pbr, f.pbr],
    ["e", cpu.e ? 1 : 0, f.e],
  ];
  const bad = regs.filter(([, got, want]) => got !== want);
  if (bad.length > 0) {
    return bad
      .map(
        ([n, got, want]) =>
          `${n}: got ${got.toString(16)} want ${want.toString(16)}`,
      )
      .join(", ");
  }
  for (const [addr, want] of f.ram) {
    const got = bus.mem.get(addr) ?? 0;
    if (got !== want) {
      return `ram[${addr.toString(16)}]: got ${got.toString(16)} want ${want.toString(16)}`;
    }
  }
  return null;
}

function diffCycles(bus: VectorBus, t: TestCase): string | null {
  const fmt = () =>
    `\n  expected: ${t.cycles
      .map(([a, v, s]) => `${a?.toString(16) ?? "-"}:${v?.toString(16) ?? "-"}:${s}`)
      .join(" ")}` +
    `\n  got:      ${bus.cycles
      .map((c) => (c.kind === "i" ? "(i)" : `${c.addr.toString(16)}:${c.value.toString(16)}:${c.kind}`))
      .join(" ")}`;

  if (bus.cycles.length !== t.cycles.length) {
    return `cycle count: got ${bus.cycles.length} want ${t.cycles.length}${fmt()}`;
  }
  for (let i = 0; i < t.cycles.length; i++) {
    const [addr, value, state] = t.cycles[i];
    const mine = bus.cycles[i];
    const real = state.includes("d") || state.includes("p");
    if (!real) {
      if (mine.kind !== "i") return `cycle ${i}: expected internal${fmt()}`;
      continue;
    }
    const wantKind = state.includes("w") ? "w" : "r";
    if (mine.kind !== wantKind) {
      return `cycle ${i}: got ${mine.kind} want ${wantKind}${fmt()}`;
    }
    if (mine.addr !== addr || mine.value !== value) {
      return (
        `cycle ${i}: got ${mine.addr.toString(16)}:${mine.value.toString(16)} ` +
        `want ${addr?.toString(16)}:${value?.toString(16)}${fmt()}`
      );
    }
  }
  return null;
}

const files = existsSync(DIR)
  ? readdirSync(DIR).filter((f) => f.endsWith(".json.gz")).sort()
  : [];

const opcodeFilter = process.env.OPCODES
  ? new Set(process.env.OPCODES.toLowerCase().split(","))
  : null;

const selected = opcodeFilter
  ? files.filter((f) => opcodeFilter.has(f.split(".")[0]))
  : files;

describe.skipIf(selected.length === 0)("65816 SingleStepTests", () => {
  const bus = new VectorBus();
  const cpu = new W65816(bus);

  it.each(selected.map((f) => [f]))("%s", (file) => {
    const cases = JSON.parse(
      gunzipSync(readFileSync(join(DIR, file))).toString("utf8"),
    ) as TestCase[];

    // Block moves repeat one instruction per byte; the vectors cap them
    // at their recorded cycle count (possibly mid-iteration), so those
    // run under a budget and stop exactly where the vector stopped.
    const isBlockMove = /^(44|54)\./.test(file);

    let failures = 0;
    let firstMessage = "";
    for (const t of cases) {
      bus.reset(t.initial.ram, isBlockMove ? t.cycles.length : Infinity);
      applyState(cpu, t.initial);
      try {
        cpu.step();
        while (isBlockMove && bus.cycles.length < t.cycles.length) {
          cpu.step();
        }
      } catch (e) {
        if (!(e instanceof BudgetStop)) throw e;
      }

      const err = diffState(cpu, bus, t) ?? diffCycles(bus, t);
      if (err) {
        failures++;
        if (!firstMessage) firstMessage = `"${t.name}": ${err}`;
      }
    }
    if (failures > 0) {
      expect.fail(`${failures}/${cases.length} failed; first: ${firstMessage}`);
    }
  });
});
