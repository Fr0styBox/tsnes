/**
 * The ARM7TDMI against the SingleStepTests vectors: for each kind of
 * instruction, 50,000 cases with the CPU before and after, and every memory
 * access in between.
 *
 * They were recorded from the emulator NanoBoyAdvance, not from a console. The
 * order of accesses is reliable, the cycle numbers aren't (their author says
 * so), and are not looked at. Time is what the test ROMs are for.
 *
 * == Format ==
 *
 * All numbers have 32 bits, little-endian. A magic number and the number of
 * cases, then for each case: its size in bytes, two states, the accesses, and
 * the instruction. Each of these parts begins with its own size and a number
 * for its kind. What else is in them can be seen below.
 *
 * Run a part of them:  ARM7=mul npx vitest run tests/gba-cpu.spec.ts
 *
 * ARM7TDMI を SingleStepTests のデータと比べる。命令の種類ごとに 50,000
 * 件あり、それぞれに実行前と実行後の CPU と、その間のすべてのメモリアクセスが
 * 入っている。
 *
 * データは実機ではなく、エミュレーター NanoBoyAdvance から記録したもの。
 * アクセスの順序は信頼できるが、サイクル数は信頼できない（作者がそう
 * 書いている）ので、見ていない。時間はテスト ROM で調べる。
 *
 * == 形式 ==
 *
 * 数はすべて 32 ビットのリトルエンディアン。まずマジックナンバーと件数があり、
 * その後に 1 件ごとに、バイト数、2 つの状態、アクセス、命令が続く。各部分は、
 * 自分の大きさと種類の番号で始まる。残りの中身は、下のコードを見ればわかる。
 *
 * 一部だけ実行するには:  ARM7=mul npx vitest run tests/gba-cpu.spec.ts
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { type Access, Arm7tdmi, type BusArm7, STATUS_BITS } from "../src/cores/gba/cpu/arm7tdmi";
import { romPath } from "./helpers";

const DIR = romPath("arm7tdmi/v1");
const files = existsSync(DIR)
  ? readdirSync(DIR).filter((f) => f.endsWith(".gz") && f.includes(process.env.ARM7 ?? "")).sort()
  : [];

const MAGIC = 0xd33dbae0;
/** 32-bit numbers in a state: R0-R15, then R8-R14 of FIQ and R13-R14 of the
 *  four other modes, CPSR, five SPSRs, the pipeline, and the kind of the next
 *  fetch.
 *  状態に入っている 32 ビットの数。R0〜R15、FIQ の R8〜R14、ほかの 4 つの
 *  モードの R13 と R14、CPSR、5 つの SPSR、パイプライン、次の読み込みの
 *  種類。 */
const STATE_WORDS = 40;
const NAMES = [
  ..."0123456789".split("").map((i) => `r${i}`), "r10", "r11", "r12", "r13", "r14", "r15",
  "r8_fiq", "r9_fiq", "r10_fiq", "r11_fiq", "r12_fiq", "r13_fiq", "r14_fiq",
  "r13_svc", "r14_svc", "r13_abt", "r14_abt", "r13_irq", "r14_irq", "r13_und", "r14_und",
  "cpsr", "spsr_fiq", "spsr_svc", "spsr_abt", "spsr_irq", "spsr_und", "pipeline0", "pipeline1", "next fetch",
];
/** Bits of an access's kind. / アクセスの種類を表すビット。 */
const SEQUENTIAL = 1;

/** Memory as the vectors want it: reads return what is written in the case,
 *  fetches the instruction under test, or from elsewhere just the address.
 *  テストデータが求めるメモリ。読み込みはデータに書いてある値を返す。命令の
 *  読み込みは、テストする命令を返し、それ以外の場所ではアドレスだけを返す。 */
class VectorBus implements BusArm7 {
  data = new Int32Array(0);
  /** Where the current case's accesses are, and how many there are.
   *  今の件のアクセスの位置と、その個数。 */
  at = 0;
  count = 0;
  done = 0;
  problem = "";

  private access(kind: number, size: number, address: number, access: Access, value: number | null): number {
    const at = this.at + this.done * 6;
    if (this.done++ >= this.count) {
      this.problem ||= `one access too many, at ${hex(address)}`;
      return 0;
    }
    const d = this.data;
    const mismatch =
      d[at] !== kind || d[at + 1] !== size || d[at + 2] !== (address | 0) ||
      (d[at + 5] & SEQUENTIAL) !== access || (value !== null && d[at + 3] !== (value | 0));
    if (mismatch) {
      const kinds = ["fetch", "read", "write"];
      this.problem ||=
        `access ${this.done}: ${kinds[kind]}${size * 8} at ${hex(address)} S=${access} value ${hex(value ?? 0)}, not ` +
        `${kinds[d[at]]}${d[at + 1] * 8} at ${hex(d[at + 2])} S=${d[at + 5] & SEQUENTIAL} value ${hex(d[at + 3])}`;
    }
    return d[at + 3];
  }

  fetch32(a: number, s: Access): number { return this.access(0, 4, a, s, null); }
  fetch16(a: number, s: Access): number { return this.access(0, 2, a, s, null) & 0xffff; }
  read32(a: number, s: Access): number { return this.access(1, 4, a, s, null); }
  read16(a: number, s: Access): number { return this.access(1, 2, a, s, null) & 0xffff; }
  read8(a: number, s: Access): number { return this.access(1, 1, a, s, null) & 0xff; }
  write32(a: number, v: number, s: Access): void { this.access(2, 4, a, s, v); }
  write16(a: number, v: number, s: Access): void { this.access(2, 2, a, s, v); }
  write8(a: number, v: number, s: Access): void { this.access(2, 1, a, s, v); }
  idle(): void {}
  lock(): void {}
}

const hex = (x: number): string => (x >>> 0).toString(16);

/** R8-R14 of the banks, as the vectors order them and as the CPU does: bank
 *  number times 7, plus register. (Fiq 1, Supervisor 2, Abort 3, Irq 4,
 *  Undefined 5.)
 *  テストデータの順での、バンクの R8〜R14。CPU の側では、バンク番号 × 7 +
 *  レジスタ。（Fiq 1、Supervisor 2、Abort 3、Irq 4、Undefined 5） */
const BANKED = [7, 8, 9, 10, 11, 12, 13, 19, 20, 26, 27, 33, 34, 40, 41];

function enter(cpu: Arm7tdmi, d: Int32Array, at: number): void {
  // Start in User mode, where nothing is hidden, and switch from there.
  // 何も隠れていない User モードから始めて、そこから切り替える。
  cpu.cpsr = 0x10;
  for (let i = 0; i < 16; i++) cpu.r[i] = d[at + i];
  BANKED.forEach((place, i) => (cpu.banks[place] = d[at + 16 + i]));
  for (let i = 0; i < 5; i++) cpu.spsr[1 + i] = d[at + 32 + i];
  cpu.cpsr = d[at + 31];
  cpu.pipeline[0] = d[at + 37];
  cpu.pipeline[1] = d[at + 38];
  cpu.nextFetch = d[at + 39] & SEQUENTIAL;
}

/** MRC and MCR for coprocessor 14. That emulator doesn't have it, consoles do.
 *  (Test ROM: alyosha's arm/Coprocessor_14, in gba-roms.spec.ts.)
 *  コプロセッサ 14 に対する MRC と MCR。そのエミュレーターにはないが、
 *  実機にはある。（テスト ROM: alyosha の arm/Coprocessor_14、
 *  gba-roms.spec.ts） */
const isDebugChannel = (cpu: Arm7tdmi): boolean =>
  cpu.thumb === 0 && (cpu.pipeline[0] & 0x0f000f10) === 0x0e000e10;

/**
 * Two more things are different on purpose, and left out:
 *
 *  - After a jump to an uneven address, the vectors still have its lowest bits
 *    in R15. That emulator drops them at the next fetch, we do it right away.
 *    No instruction can tell.
 *  - Status registers there have 32 bits. On the console, 20 of them don't
 *    exist.
 *
 * ほかに、わざと違えてあり、比べないものが 2 つある。
 *
 *  - 奇数アドレスへジャンプしたあと、データの側では R15 に下位のビットが
 *    残っている。そのエミュレーターは次の読み込みで消すが、こちらはその場で
 *    消す。どの命令からも違いはわからない。
 *  - データの側のステータスレジスタは 32 ビットある。実機では、そのうちの 20
 *    ビットは存在しない。
 */
function compare(cpu: Arm7tdmi, d: Int32Array, at: number): string {
  const { cpsr, nextFetch, thumb } = cpu;
  const problems: string[] = [];
  const check = (i: number, actual: number, mask = -1): void => {
    if ((actual & mask) !== (d[at + i] & mask)) problems.push(`${NAMES[i]} is ${hex(actual)}, not ${hex(d[at + i])}`);
  };
  cpu.switchMode(0x10);
  for (let i = 0; i < 15; i++) check(i, cpu.r[i]);
  check(15, cpu.r[15], thumb ? ~1 : ~3);
  BANKED.forEach((place, i) => check(16 + i, cpu.banks[place]));
  check(31, cpsr, STATUS_BITS);
  for (let i = 0; i < 5; i++) check(32 + i, cpu.spsr[1 + i], STATUS_BITS);
  check(37, cpu.pipeline[0]);
  check(38, cpu.pipeline[1]);
  if (nextFetch !== (d[at + 39] & SEQUENTIAL)) problems.push(`next fetch is S=${nextFetch}`);
  return problems.join(", ");
}

describe.skipIf(files.length === 0)("ARM7TDMI SingleStepTests", () => {
  it.each(files.map((f) => [f.replace(".json.bin.gz", "")]))("%s", (name) => {
    const bytes = gunzipSync(readFileSync(`${DIR}/${name}.json.bin.gz`));
    const d = new Int32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length));
    expect(d[0] >>> 0).toBe(MAGIC);
    const bus = new VectorBus();
    bus.data = d;
    const cpu = new Arm7tdmi(bus);
    // After an LDM for User mode's registers, we execute the next instruction
    // along with it. The vectors don't have a next instruction.
    // User モードのレジスタをロードする LDM のあと、こちらは次の命令も一緒に
    // 実行する。データには次の命令が入っていない。
    cpu.stepWithMixedRegisters = () => {};
    const failures: string[] = [];
    let failed = 0;
    let at = 2;
    for (let i = 0; i < d[1]; i++) {
      const before = at + 1 + 2;
      const after = before + STATE_WORDS + 2;
      const accesses = after + STATE_WORDS;
      bus.count = d[accesses + 2];
      bus.at = accesses + 3;
      bus.done = 0;
      bus.problem = "";
      at += d[at] / 4;
      enter(cpu, d, before);
      if (isDebugChannel(cpu)) continue;
      cpu.step();
      let problem = compare(cpu, d, after);
      if (bus.problem) problem += `; ${bus.problem}`;
      else if (bus.done !== bus.count) problem += `; ${bus.done} accesses, not ${bus.count}`;
      if (problem) {
        failed++;
        if (failures.length < 5) {
          failures.push(`#${i} ${hex(d[before + 37])} cpsr ${hex(d[before + 31])}: ${problem}`);
        }
      }
    }
    if (failed) expect.fail(`${failed} of ${d[1]} failed:\n${failures.join("\n")}`);
  });
});
