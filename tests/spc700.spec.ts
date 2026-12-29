/**
 * Tests the SPC700 against the SingleStepTests vectors: 256 files with 1000
 * cases each, which also list what the bus does in every cycle
 * ("read"/"write"/"wait").
 *
 * SPC700 を SingleStepTests のテストベクタで検証する。256 個のファイルに 1000
 * 件ずつあり、サイクルごとのバスの動き（"read"/"write"/"wait"）も含む。
 */

import { describe, expect, it } from "vitest";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { type BusSpc700, Spc700 } from "../src/cores/snes/apu/spc700";
import { romPath } from "./helpers";

const DIR = romPath("spc700/v1");

interface TestCase {
  name: string;
  initial: { pc: number; a: number; x: number; y: number; sp: number; psw: number; ram: [number, number][] };
  final: { pc: number; a: number; x: number; y: number; sp: number; psw: number; ram: [number, number][] };
  cycles: [number | null, number | null, string][];
}

class VectorBus implements BusSpc700 {
  mem = new Uint8Array(0x10000);
  cycles: { addr: number; value: number; kind: string }[] = [];

  reset(ram: [number, number][]): void {
    this.mem.fill(0);
    this.cycles.length = 0;
    for (const [a, v] of ram) this.mem[a] = v;
  }

  read(addr: number): number {
    const v = this.mem[addr & 0xffff];
    this.cycles.push({ addr, value: v, kind: "read" });
    return v;
  }

  write(addr: number, value: number): void {
    this.mem[addr & 0xffff] = value & 0xff;
    this.cycles.push({ addr, value: value & 0xff, kind: "write" });
  }

  idle(): void {
    this.cycles.push({ addr: -1, value: -1, kind: "wait" });
  }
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

describe.skipIf(selected.length === 0)("SPC700 SingleStepTests", () => {
  const bus = new VectorBus();
  const cpu = new Spc700(bus);

  it.each(selected.map((f) => [f]))("%s", (file) => {
    const cases = JSON.parse(
      gunzipSync(readFileSync(join(DIR, file))).toString("utf8"),
    ) as TestCase[];

    let failures = 0;
    let first = "";
    for (const t of cases) {
      bus.reset(t.initial.ram);
      cpu.pc = t.initial.pc;
      cpu.a = t.initial.a;
      cpu.x = t.initial.x;
      cpu.y = t.initial.y;
      cpu.sp = t.initial.sp;
      cpu.psw = t.initial.psw;
      cpu.stopped = false;
      cpu.step();
      // SLEEP/STOP vectors record a few halt-loop iterations.
      // SLEEP/STOP のテストベクタには、停止中の繰り返しが何回か記録されている。
      while (cpu.stopped && bus.cycles.length < t.cycles.length) {
        cpu.step();
      }

      let err: string | null = null;
      const f = t.final;
      const regs: [string, number, number][] = [
        ["pc", cpu.pc, f.pc],
        ["a", cpu.a, f.a],
        ["x", cpu.x, f.x],
        ["y", cpu.y, f.y],
        ["sp", cpu.sp, f.sp],
        ["psw", cpu.psw, f.psw],
      ];
      const bad = regs.filter(([, got, want]) => got !== want);
      if (bad.length) {
        err = bad
          .map(([n, g, w]) => `${n}: got ${g.toString(16)} want ${w.toString(16)}`)
          .join(", ");
      }
      if (!err) {
        for (const [addr, want] of f.ram) {
          if (bus.mem[addr] !== want) {
            err = `ram[${addr.toString(16)}]: got ${bus.mem[addr].toString(16)} want ${want.toString(16)}`;
            break;
          }
        }
      }
      if (!err) {
        if (bus.cycles.length !== t.cycles.length) {
          err = `cycle count: got ${bus.cycles.length} want ${t.cycles.length}`;
        } else {
          for (let i = 0; i < t.cycles.length; i++) {
            const [addr, value, kind] = t.cycles[i];
            const mine = bus.cycles[i];
            if (kind === "wait") {
              if (mine.kind !== "wait") { err = `cycle ${i}: want wait got ${mine.kind}`; break; }
              continue;
            }
            // null fields are don't-cares (dummy reads record no value).
            // null の項目は何でもよい（ダミーリードでは値が記録されない）。
            if (
              mine.kind !== kind ||
              (addr !== null && mine.addr !== addr) ||
              (value !== null && mine.value !== value)
            ) {
              err = `cycle ${i}: got ${mine.kind} ${mine.addr.toString(16)}:${mine.value.toString(16)} want ${kind} ${addr?.toString(16)}:${value?.toString(16)}`;
              break;
            }
          }
        }
      }
      if (err) {
        failures++;
        if (!first) first = `"${t.name}": ${err}`;
      }
    }
    if (failures > 0) {
      expect.fail(`${failures}/${cases.length} failed; first: ${first}`);
    }
  });
});
