/**
 * The SM83 against SingleStepTests' vectors: for each opcode 1,000 random
 * states of the CPU, what they turn into, and what happens on the bus in each
 * M-cycle. Memory is 64 KB of plain RAM here, without any hardware.
 *
 * Only some opcodes:  OPCODES=27,cb_46 npx vitest run tests/gameboy-cpu.spec.ts
 *
 * SM83 を SingleStepTests のデータで調べる。オペコードごとに 1,000 通りの
 * ランダムな CPU の状態があり、実行後の状態と、M サイクルごとのバスの動作が記録
 * されている。ここでのメモリはただの 64 KB の RAM で、ハードウェアは何もない。
 *
 * 一部のオペコードだけ: OPCODES=27,cb_46 npx vitest run
 * tests/gameboy-cpu.spec.ts
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { Cpu, type CpuBus, NOTHING } from "../src/cores/gameboy/cpu/cpu";
import { romPath } from "./helpers";

const DIR = romPath("sm83/v1");

interface State {
  pc: number; sp: number;
  a: number; f: number; b: number; c: number; d: number; e: number; h: number; l: number;
  ime: number;
  /** In final states, 1 after EI: interrupts will be on after one more
   *  instruction.
   *  実行後の状態で、EI の後なら 1。あと 1 命令で割り込みがオンになる。 */
  ei?: number;
  ram: [number, number][];
}
interface Vector {
  name: string;
  initial: State;
  final: State;
  cycles: [addr: number, value: number | null, pins: "r-m" | "-wm" | "---"][];
}

/** Writes down what the CPU does, in the form the vectors have it.
 *  CPU がしたことを、テストのデータと同じ形で記録する。 */
class RecordingBus implements CpuBus {
  readonly mem = new Uint8Array(0x10000);
  readonly log: string[] = [];

  read(addr: number): number {
    this.log.push(`r ${addr} ${this.mem[addr]}`);
    return this.mem[addr];
  }
  readAndCount(addr: number): number {
    return this.read(addr);
  }
  write(addr: number, value: number): void {
    this.log.push(`w ${addr} ${value}`);
    this.mem[addr] = value;
  }
  idle(): void {
    this.log.push("idle");
  }
  sleep(): boolean {
    return false;
  }
  stop(): number {
    return 0;
  }
  fetched(): void {}
  requested(): number {
    return 0;
  }
  enabled(): number {
    return 0;
  }
  pending(): number {
    return 0;
  }
  acknowledge(): void {}
}

const REGISTERS = ["pc", "sp", "a", "f", "b", "c", "d", "e", "h", "l"] as const;

function run(cpu: Cpu, bus: RecordingBus, { initial, final, cycles }: Vector, compareCycles: boolean): string | null {
  for (const r of REGISTERS) cpu[r] = initial[r];
  cpu.ime = initial.ime === 1;
  cpu.imeSoon = cpu.halted = cpu.locked = false;
  cpu.early = NOTHING;
  for (const [addr, value] of initial.ram) bus.mem[addr] = value;
  bus.log.length = 0;
  cpu.step();

  for (const r of REGISTERS) {
    if (cpu[r] !== final[r]) return `${r} is ${cpu[r]}, should be ${final[r]}`;
  }
  if (cpu.ime !== (final.ime === 1)) return `IME is ${cpu.ime}`;
  if (cpu.imeSoon !== (final.ei === 1)) return `EI's delay is ${cpu.imeSoon}`;
  for (const [addr, value] of final.ram) {
    if (bus.mem[addr] !== value) return `($${addr.toString(16)}) is ${bus.mem[addr]}, should be ${value}`;
  }
  if (!compareCycles) return null;
  const should = cycles.map(([addr, value, pins]) => (pins === "---" ? "idle" : `${pins === "r-m" ? "r" : "w"} ${addr} ${value}`));
  const got = bus.log.join(", ");
  return got === should.join(", ") ? null : `cycles: ${got}; should be: ${should.join(", ")}`;
}

const wanted = process.env.OPCODES?.toLowerCase().split(",").map((s) => s.replace("_", " "));
const files = existsSync(DIR)
  ? readdirSync(DIR).filter((f) => f.endsWith(".json.gz") && (!wanted || wanted.includes(f.split(".")[0])))
  : [];

describe.skipIf(files.length === 0)("SM83 SingleStepTests", () => {
  const bus = new RecordingBus();
  const cpu = new Cpu(bus);

  it.each(files)("%s", (file) => {
    const vectors = JSON.parse(gunzipSync(readFileSync(join(DIR, file))).toString()) as Vector[];
    // STOP and HALT are recorded with two more cycles each, in which the CPU
    // sleeps already. How long it does isn't something these can test.
    // STOP と HALT には、CPU がすでに眠っている 2 サイクルも記録されている。
    // どれだけ眠るかは、このデータでは調べられない。
    const sleeps = file.startsWith("10.") || file.startsWith("76.");
    const failures = vectors.flatMap((v) => {
      const difference = run(cpu, bus, v, !sleeps);
      return difference ? [`"${v.name}": ${difference}`] : [];
    });
    if (failures.length) expect.fail(`${failures.length} of ${vectors.length} fail, the first is ${failures[0]}`);
  });
});
