/**
 * Writes execution traces in Nintendulator's format.
 *
 * The lines look like this:
 *
 *   C72F  B0 04     BCS $C735     A:00 X:00 Y:00 P:26 SP:FB PPU:  0, 93 CYC:31
 *
 * This is the usual format for checking a CPU. The reference log for nestest,
 * nestest.log, is written in it, so comparing our trace with that log line by
 * line checks the opcodes, the flags and the cycle timing (the CYC column) at
 * once. The notes behind the operands (`= 00`, `@ 0200`) copy the peculiarities
 * of Nintendulator's debugger where needed. In particular, its debug reads of
 * I/O space ($2000-$401F) return $FF.
 *
 * Everything here uses peeks without side effects. Tracing must not disturb the
 * emulation: a tracer that advanced the machine or cleared $2002 would change
 * what it is meant to observe.
 *
 * Nintendulator 形式で実行トレースを書き出す。
 *
 * 次のような行になる。
 *
 *   C72F  B0 04     BCS $C735     A:00 X:00 Y:00 P:26 SP:FB PPU:  0, 93 CYC:31
 *
 * CPU の検証で広く使われている形式で、nestest の基準ログ nestest.log もこの形で
 * 書かれている。トレースをこのログと 1 行ずつ比べれば、オペコード、フラグ、
 * サイクル数（CYC の列）を一度に確かめられる。オペランドの後ろの注釈（`= 00`、
 * `@ 0200`）は、必要なところで Nintendulator のデバッガの癖もまねている。特に、
 * I/O 空間（$2000〜$401F）のデバッグ用の読み込みは $FF を返す。
 *
 * ここでは、副作用のない peek だけを使う。トレースがエミュレーションに影響して
 * はいけない。トレースのせいで時間が進んだり、$2002 がクリアされたりすると、
 * 観察したい動作そのものが変わってしまう。
 */

import type { Nes } from "../nes";
import { DOTS_PER_LINE, POWER_ON_DOT } from "../ppu/ppu";

const enum Mode {
  Imp, // implied / オペランドなし
  Acc, // accumulator ("LSR A") / アキュムレータ
  Imm, // #$nn
  Zp,
  ZpX,
  ZpY,
  Abs,
  AbsX,
  AbsY,
  Izx, // ($nn,X)
  Izy, // ($nn),Y
  Ind, // ($nnnn), only for JMP / JMP だけ
  Rel, // branch offset / 分岐のオフセット
}

interface OpInfo {
  name: string;
  mode: Mode;
  /** Unofficial opcodes are rendered with a '*' prefix.
   *  非公式命令は、先頭に「*」を付けて表示する。 */
  illegal: boolean;
}

function op(name: string, mode: Mode, illegal = false): OpInfo {
  return { name, mode, illegal };
}

/** All 256 opcodes. Mnemonics follow Nintendulator (ISC → "ISB").
 *  全 256 オペコード。ニーモニックは Nintendulator に合わせてある（ISC →
 *  "ISB"）。 */
// prettier-ignore
export const OPCODE_TABLE: readonly OpInfo[] = [
  /* 00 */ op("BRK", Mode.Imp), op("ORA", Mode.Izx), op("JAM", Mode.Imp, true), op("SLO", Mode.Izx, true),
  /* 04 */ op("NOP", Mode.Zp, true), op("ORA", Mode.Zp), op("ASL", Mode.Zp), op("SLO", Mode.Zp, true),
  /* 08 */ op("PHP", Mode.Imp), op("ORA", Mode.Imm), op("ASL", Mode.Acc), op("ANC", Mode.Imm, true),
  /* 0C */ op("NOP", Mode.Abs, true), op("ORA", Mode.Abs), op("ASL", Mode.Abs), op("SLO", Mode.Abs, true),
  /* 10 */ op("BPL", Mode.Rel), op("ORA", Mode.Izy), op("JAM", Mode.Imp, true), op("SLO", Mode.Izy, true),
  /* 14 */ op("NOP", Mode.ZpX, true), op("ORA", Mode.ZpX), op("ASL", Mode.ZpX), op("SLO", Mode.ZpX, true),
  /* 18 */ op("CLC", Mode.Imp), op("ORA", Mode.AbsY), op("NOP", Mode.Imp, true), op("SLO", Mode.AbsY, true),
  /* 1C */ op("NOP", Mode.AbsX, true), op("ORA", Mode.AbsX), op("ASL", Mode.AbsX), op("SLO", Mode.AbsX, true),
  /* 20 */ op("JSR", Mode.Abs), op("AND", Mode.Izx), op("JAM", Mode.Imp, true), op("RLA", Mode.Izx, true),
  /* 24 */ op("BIT", Mode.Zp), op("AND", Mode.Zp), op("ROL", Mode.Zp), op("RLA", Mode.Zp, true),
  /* 28 */ op("PLP", Mode.Imp), op("AND", Mode.Imm), op("ROL", Mode.Acc), op("ANC", Mode.Imm, true),
  /* 2C */ op("BIT", Mode.Abs), op("AND", Mode.Abs), op("ROL", Mode.Abs), op("RLA", Mode.Abs, true),
  /* 30 */ op("BMI", Mode.Rel), op("AND", Mode.Izy), op("JAM", Mode.Imp, true), op("RLA", Mode.Izy, true),
  /* 34 */ op("NOP", Mode.ZpX, true), op("AND", Mode.ZpX), op("ROL", Mode.ZpX), op("RLA", Mode.ZpX, true),
  /* 38 */ op("SEC", Mode.Imp), op("AND", Mode.AbsY), op("NOP", Mode.Imp, true), op("RLA", Mode.AbsY, true),
  /* 3C */ op("NOP", Mode.AbsX, true), op("AND", Mode.AbsX), op("ROL", Mode.AbsX), op("RLA", Mode.AbsX, true),
  /* 40 */ op("RTI", Mode.Imp), op("EOR", Mode.Izx), op("JAM", Mode.Imp, true), op("SRE", Mode.Izx, true),
  /* 44 */ op("NOP", Mode.Zp, true), op("EOR", Mode.Zp), op("LSR", Mode.Zp), op("SRE", Mode.Zp, true),
  /* 48 */ op("PHA", Mode.Imp), op("EOR", Mode.Imm), op("LSR", Mode.Acc), op("ALR", Mode.Imm, true),
  /* 4C */ op("JMP", Mode.Abs), op("EOR", Mode.Abs), op("LSR", Mode.Abs), op("SRE", Mode.Abs, true),
  /* 50 */ op("BVC", Mode.Rel), op("EOR", Mode.Izy), op("JAM", Mode.Imp, true), op("SRE", Mode.Izy, true),
  /* 54 */ op("NOP", Mode.ZpX, true), op("EOR", Mode.ZpX), op("LSR", Mode.ZpX), op("SRE", Mode.ZpX, true),
  /* 58 */ op("CLI", Mode.Imp), op("EOR", Mode.AbsY), op("NOP", Mode.Imp, true), op("SRE", Mode.AbsY, true),
  /* 5C */ op("NOP", Mode.AbsX, true), op("EOR", Mode.AbsX), op("LSR", Mode.AbsX), op("SRE", Mode.AbsX, true),
  /* 60 */ op("RTS", Mode.Imp), op("ADC", Mode.Izx), op("JAM", Mode.Imp, true), op("RRA", Mode.Izx, true),
  /* 64 */ op("NOP", Mode.Zp, true), op("ADC", Mode.Zp), op("ROR", Mode.Zp), op("RRA", Mode.Zp, true),
  /* 68 */ op("PLA", Mode.Imp), op("ADC", Mode.Imm), op("ROR", Mode.Acc), op("ARR", Mode.Imm, true),
  /* 6C */ op("JMP", Mode.Ind), op("ADC", Mode.Abs), op("ROR", Mode.Abs), op("RRA", Mode.Abs, true),
  /* 70 */ op("BVS", Mode.Rel), op("ADC", Mode.Izy), op("JAM", Mode.Imp, true), op("RRA", Mode.Izy, true),
  /* 74 */ op("NOP", Mode.ZpX, true), op("ADC", Mode.ZpX), op("ROR", Mode.ZpX), op("RRA", Mode.ZpX, true),
  /* 78 */ op("SEI", Mode.Imp), op("ADC", Mode.AbsY), op("NOP", Mode.Imp, true), op("RRA", Mode.AbsY, true),
  /* 7C */ op("NOP", Mode.AbsX, true), op("ADC", Mode.AbsX), op("ROR", Mode.AbsX), op("RRA", Mode.AbsX, true),
  /* 80 */ op("NOP", Mode.Imm, true), op("STA", Mode.Izx), op("NOP", Mode.Imm, true), op("SAX", Mode.Izx, true),
  /* 84 */ op("STY", Mode.Zp), op("STA", Mode.Zp), op("STX", Mode.Zp), op("SAX", Mode.Zp, true),
  /* 88 */ op("DEY", Mode.Imp), op("NOP", Mode.Imm, true), op("TXA", Mode.Imp), op("ANE", Mode.Imm, true),
  /* 8C */ op("STY", Mode.Abs), op("STA", Mode.Abs), op("STX", Mode.Abs), op("SAX", Mode.Abs, true),
  /* 90 */ op("BCC", Mode.Rel), op("STA", Mode.Izy), op("JAM", Mode.Imp, true), op("SHA", Mode.Izy, true),
  /* 94 */ op("STY", Mode.ZpX), op("STA", Mode.ZpX), op("STX", Mode.ZpY), op("SAX", Mode.ZpY, true),
  /* 98 */ op("TYA", Mode.Imp), op("STA", Mode.AbsY), op("TXS", Mode.Imp), op("TAS", Mode.AbsY, true),
  /* 9C */ op("SHY", Mode.AbsX, true), op("STA", Mode.AbsX), op("SHX", Mode.AbsY, true), op("SHA", Mode.AbsY, true),
  /* A0 */ op("LDY", Mode.Imm), op("LDA", Mode.Izx), op("LDX", Mode.Imm), op("LAX", Mode.Izx, true),
  /* A4 */ op("LDY", Mode.Zp), op("LDA", Mode.Zp), op("LDX", Mode.Zp), op("LAX", Mode.Zp, true),
  /* A8 */ op("TAY", Mode.Imp), op("LDA", Mode.Imm), op("TAX", Mode.Imp), op("LXA", Mode.Imm, true),
  /* AC */ op("LDY", Mode.Abs), op("LDA", Mode.Abs), op("LDX", Mode.Abs), op("LAX", Mode.Abs, true),
  /* B0 */ op("BCS", Mode.Rel), op("LDA", Mode.Izy), op("JAM", Mode.Imp, true), op("LAX", Mode.Izy, true),
  /* B4 */ op("LDY", Mode.ZpX), op("LDA", Mode.ZpX), op("LDX", Mode.ZpY), op("LAX", Mode.ZpY, true),
  /* B8 */ op("CLV", Mode.Imp), op("LDA", Mode.AbsY), op("TSX", Mode.Imp), op("LAS", Mode.AbsY, true),
  /* BC */ op("LDY", Mode.AbsX), op("LDA", Mode.AbsX), op("LDX", Mode.AbsY), op("LAX", Mode.AbsY, true),
  /* C0 */ op("CPY", Mode.Imm), op("CMP", Mode.Izx), op("NOP", Mode.Imm, true), op("DCP", Mode.Izx, true),
  /* C4 */ op("CPY", Mode.Zp), op("CMP", Mode.Zp), op("DEC", Mode.Zp), op("DCP", Mode.Zp, true),
  /* C8 */ op("INY", Mode.Imp), op("CMP", Mode.Imm), op("DEX", Mode.Imp), op("SBX", Mode.Imm, true),
  /* CC */ op("CPY", Mode.Abs), op("CMP", Mode.Abs), op("DEC", Mode.Abs), op("DCP", Mode.Abs, true),
  /* D0 */ op("BNE", Mode.Rel), op("CMP", Mode.Izy), op("JAM", Mode.Imp, true), op("DCP", Mode.Izy, true),
  /* D4 */ op("NOP", Mode.ZpX, true), op("CMP", Mode.ZpX), op("DEC", Mode.ZpX), op("DCP", Mode.ZpX, true),
  /* D8 */ op("CLD", Mode.Imp), op("CMP", Mode.AbsY), op("NOP", Mode.Imp, true), op("DCP", Mode.AbsY, true),
  /* DC */ op("NOP", Mode.AbsX, true), op("CMP", Mode.AbsX), op("DEC", Mode.AbsX), op("DCP", Mode.AbsX, true),
  /* E0 */ op("CPX", Mode.Imm), op("SBC", Mode.Izx), op("NOP", Mode.Imm, true), op("ISB", Mode.Izx, true),
  /* E4 */ op("CPX", Mode.Zp), op("SBC", Mode.Zp), op("INC", Mode.Zp), op("ISB", Mode.Zp, true),
  /* E8 */ op("INX", Mode.Imp), op("SBC", Mode.Imm), op("NOP", Mode.Imp), op("SBC", Mode.Imm, true),
  /* EC */ op("CPX", Mode.Abs), op("SBC", Mode.Abs), op("INC", Mode.Abs), op("ISB", Mode.Abs, true),
  /* F0 */ op("BEQ", Mode.Rel), op("SBC", Mode.Izy), op("JAM", Mode.Imp, true), op("ISB", Mode.Izy, true),
  /* F4 */ op("NOP", Mode.ZpX, true), op("SBC", Mode.ZpX), op("INC", Mode.ZpX), op("ISB", Mode.ZpX, true),
  /* F8 */ op("SED", Mode.Imp), op("SBC", Mode.AbsY), op("NOP", Mode.Imp, true), op("ISB", Mode.AbsY, true),
  /* FC */ op("NOP", Mode.AbsX, true), op("SBC", Mode.AbsX), op("INC", Mode.AbsX), op("ISB", Mode.AbsX, true),
];

const MODE_SIZE: Record<Mode, number> = {
  [Mode.Imp]: 1,
  [Mode.Acc]: 1,
  [Mode.Imm]: 2,
  [Mode.Zp]: 2,
  [Mode.ZpX]: 2,
  [Mode.ZpY]: 2,
  [Mode.Abs]: 3,
  [Mode.AbsX]: 3,
  [Mode.AbsY]: 3,
  [Mode.Izx]: 2,
  [Mode.Izy]: 2,
  [Mode.Ind]: 3,
  [Mode.Rel]: 2,
};

const hex2 = (v: number) => v.toString(16).toUpperCase().padStart(2, "0");
const hex4 = (v: number) => v.toString(16).toUpperCase().padStart(4, "0");

/**
 * Returns the Nintendulator trace line for the instruction at the current PC.
 * Call it before stepping the instruction.
 *
 * 今の PC にある命令の、Nintendulator 形式のトレース行を返す。命令を実行する前
 * に呼ぶこと。
 */
export function traceLine(nes: Nes): string {
  const { cpu, bus, ppu } = nes;
  const pc = cpu.pc;

  // Nintendulator's debugger reads I/O space as $FF (its debug bus doesn't
  // reach the live hardware). We do the same, so that the logs match byte for
  // byte.
  // Nintendulator のデバッガは、I/O 空間を $FF として読む（デバッグ用のバスが、
  // 動いているハードウェアにつながっていないため）。ログが 1 バイトも違わない
  // ように、ここでも同じにする。
  const peek = (addr: number): number => {
    const a = addr & 0xffff;
    if (a >= 0x2000 && a < 0x4020) return 0xff;
    return bus.peek(a);
  };

  const opcode = peek(pc);
  const info = OPCODE_TABLE[opcode];
  const size = MODE_SIZE[info.mode];
  const b1 = size > 1 ? peek(pc + 1) : 0;
  const b2 = size > 2 ? peek(pc + 2) : 0;

  // -- raw byte column ("4C F5 C5", padded to 8) / 命令のバイト列（"4C F5 C5"。8 文字にそろえる） ---
  let bytes = hex2(opcode);
  if (size > 1) bytes += " " + hex2(b1);
  if (size > 2) bytes += " " + hex2(b2);

  // -- operands, with the values that Nintendulator adds / オペランド（Nintendulator 式の値の注釈付き） ---
  let operand = "";
  switch (info.mode) {
    case Mode.Imp:
      break;
    case Mode.Acc:
      operand = "A";
      break;
    case Mode.Imm:
      operand = `#$${hex2(b1)}`;
      break;
    case Mode.Zp:
      operand = `$${hex2(b1)} = ${hex2(peek(b1))}`;
      break;
    case Mode.ZpX: {
      const ea = (b1 + cpu.x) & 0xff;
      operand = `$${hex2(b1)},X @ ${hex2(ea)} = ${hex2(peek(ea))}`;
      break;
    }
    case Mode.ZpY: {
      const ea = (b1 + cpu.y) & 0xff;
      operand = `$${hex2(b1)},Y @ ${hex2(ea)} = ${hex2(peek(ea))}`;
      break;
    }
    case Mode.Abs: {
      const addr = (b2 << 8) | b1;
      // Jumps show only the target; data accesses also show the value.
      // ジャンプでは飛び先だけを、データのアクセスでは値も表示する。
      operand =
        opcode === 0x4c || opcode === 0x20
          ? `$${hex4(addr)}`
          : `$${hex4(addr)} = ${hex2(peek(addr))}`;
      break;
    }
    case Mode.AbsX: {
      const base = (b2 << 8) | b1;
      const ea = (base + cpu.x) & 0xffff;
      operand = `$${hex4(base)},X @ ${hex4(ea)} = ${hex2(peek(ea))}`;
      break;
    }
    case Mode.AbsY: {
      const base = (b2 << 8) | b1;
      const ea = (base + cpu.y) & 0xffff;
      operand = `$${hex4(base)},Y @ ${hex4(ea)} = ${hex2(peek(ea))}`;
      break;
    }
    case Mode.Izx: {
      const p = (b1 + cpu.x) & 0xff;
      const ea = peek(p) | (peek((p + 1) & 0xff) << 8);
      operand = `($${hex2(b1)},X) @ ${hex2(p)} = ${hex4(ea)} = ${hex2(peek(ea))}`;
      break;
    }
    case Mode.Izy: {
      const base = peek(b1) | (peek((b1 + 1) & 0xff) << 8);
      const ea = (base + cpu.y) & 0xffff;
      operand = `($${hex2(b1)}),Y = ${hex4(base)} @ ${hex4(ea)} = ${hex2(peek(ea))}`;
      break;
    }
    case Mode.Ind: {
      const ptr = (b2 << 8) | b1;
      // Reproduce the 6502's page-wrap bug in the shown target too.
      // 表示する飛び先でも、6502 のページ折り返しのバグを再現する。
      const target =
        peek(ptr) | (peek((ptr & 0xff00) | ((ptr + 1) & 0xff)) << 8);
      operand = `($${hex4(ptr)}) = ${hex4(target)}`;
      break;
    }
    case Mode.Rel: {
      const target = (pc + 2 + ((b1 << 24) >> 24)) & 0xffff;
      operand = `$${hex4(target)}`;
      break;
    }
  }

  const asm = `${info.illegal ? "*" : " "}${info.name}${operand ? " " + operand : ""}`;

  // The log counts dots from power-on, where our PPU is already ahead.
  // ログは電源投入からのドットを数えるが、このコアの PPU は、その時点ですでに
  // 先に進んでいる。
  const dots = ppu.scanline * DOTS_PER_LINE + ppu.dot - POWER_ON_DOT;
  const line = Math.floor(dots / DOTS_PER_LINE);
  const dot = dots - line * DOTS_PER_LINE;

  return (
    hex4(pc) +
    "  " +
    bytes.padEnd(8) +
    " " +
    asm.padEnd(33) +
    `A:${hex2(cpu.a)} X:${hex2(cpu.x)} Y:${hex2(cpu.y)} ` +
    `P:${hex2(cpu.composeP(0))} SP:${hex2(cpu.sp)} ` +
    `PPU:${String(line).padStart(3)},${String(dot).padStart(3)} ` +
    `CYC:${nes.clock.cpuCycles}`
  );
}
