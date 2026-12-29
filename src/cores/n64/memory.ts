/**
 * All mutable N64 memory and processor state, in one WebAssembly.Memory.
 *
 * Why one linear memory: the interpreters (TypeScript) and the code the
 * recompilers generate (WebAssembly, see jit/) have to work on the same
 * bytes, and generated code can only reach a memory it imports.
 *
 * == Byte order ==
 *
 * The N64 is big-endian; every machine that runs this is little-endian.
 * Storing bytes in N64 order would put a byte swap on every 32-bit
 * access, which is most of them. Instead each aligned 32-bit word is
 * stored in HOST order, so word access is a plain load, and narrower
 * accesses adjust the address to find the right part of the word:
 *
 *   word  at a:  u32[a >> 2]
 *   half  at a:  u16[(a ^ 2) >> 1]
 *   byte  at a:  u8[a ^ 3]
 *
 * RDRAM, SP memory and TMEM all follow this rule. Anything copying
 * between one of them and an outside (big-endian) byte array must go
 * through the XOR, or swap whole words.
 */

/** RDRAM size with the Expansion Pak (always present — see
 *  docs/N64-PLAN.md, Scope). A power of two: DMA addresses wrap by mask. */
export const RDRAM_SIZE = 8 * 1024 * 1024;
export const RDRAM_MASK = RDRAM_SIZE - 1;

// Byte offsets into the linear memory. RDRAM sits at 0 so that a
// physical RDRAM address IS its offset.
export const SPMEM_BASE = RDRAM_SIZE; //          DMEM 4KB, then IMEM 4KB
export const IMEM_BASE = SPMEM_BASE + 0x1000;
export const TMEM_BASE = SPMEM_BASE + 0x2000; //  RDP texture memory, 4KB

/** RSP registers: 32 scalar words, 32 vector registers (lane 0 first,
 *  so each is directly an i16x8), then three accumulator slices. */
export const RSP_GPR = SPMEM_BASE + 0x4000;
export const RSP_VPR = RSP_GPR + 0x80;
export const RSP_ACC_HI = RSP_VPR + 0x200;
export const RSP_ACC_MD = RSP_ACC_HI + 0x10;
export const RSP_ACC_LO = RSP_ACC_MD + 0x10;
/** 32-bit slots, in order: VCO low/high, VCC low/high, VCE (a bit per
 *  lane), DIV_IN, DIV_OUT, DIV_IN-loaded; then how compiled code left
 *  off (see jit/rsp.ts): exit PC, exit reason. */
export const RSP_FLAGS = RSP_ACC_LO + 0x10;
/** VRCP and VRSQ lookup ROMs, 512 halfwords each. */
export const RSP_RCP_ROM = SPMEM_BASE + 0x6000;
export const RSP_RSQ_ROM = RSP_RCP_ROM + 0x400;

/** CPU registers: 32 GPRs as 64-bit little-endian pairs (low half
 *  first), HI/LO likewise, COP0 as 32-bit words, FPRs as 64-bit. */
export const CPU_GPR = SPMEM_BASE + 0x5000;
export const CPU_HILO = CPU_GPR + 0x100;
export const CPU_COP0 = CPU_GPR + 0x180;
export const CPU_FPR = CPU_GPR + 0x200;
/** PCLK cycles left until the CPU must return to the event loop. Counts
 *  down as instructions execute; the current time is derived from it
 *  (N64Bus.cycles), so it is always exact, even mid-block. */
export const CPU_LEFT = CPU_GPR + 0x300;
/** Where compiled code goes on or stopped, and for an instruction in a
 *  delay slot what comes after it (see jit/cpu.ts). */
export const CPU_PC = CPU_GPR + 0x304;
export const CPU_NEXT_PC = CPU_GPR + 0x308;
/** FCR31, the FPU's control and status register. */
export const CPU_FCR31 = CPU_GPR + 0x30c;
/** Which half of each code table applies: 0, or 4096 if Status.FR is set. */
export const CPU_FR_HALF = CPU_GPR + 0x310;
/** 64-bit value on its way between compiled code and the bus. */
export const CPU_VALUE = CPU_GPR + 0x318;
/** The last calculation compiled code did, and its operands (jit/cpu-code.ts,
 *  "FPU"): the instruction, or 0 if FCR31 is up to date; then two singles,
 *  then two doubles. */
export const CPU_FPU_LAST = CPU_GPR + 0x320;
export const CPU_FPU_SINGLES = CPU_GPR + 0x328;
export const CPU_FPU_DOUBLES = CPU_GPR + 0x330;

// ---- RDP -------------------------------------------------------------------

/** Everything about the primitive being drawn: rdp/setup.ts has the map. */
export const RDP_SETUP = SPMEM_BASE + 0x7000;
/** Lookup tables (rdp/tables.ts). */
export const RDP_TABLES = SPMEM_BASE + 0x10000;

/** Rows of pixels on their way to the screen (jit/vi.ts). */
export const VI_ROWS = SPMEM_BASE + 0x20000;

/**
 * RDRAM chips store 9 bits per byte. The CPU never sees the ninth: it is
 * written as a copy of bit 0. The RDP, however, uses the two ninth bits
 * of each 16-bit pixel as data: the low bits of a pixel's coverage, or of
 * a depth value's slope.
 *
 * One byte here per 16-bit halfword of RDRAM, holding the DIFFERENCE from
 * what the CPU would have left there (bit 0, twice). So memory the RDP
 * never drew to is all zeros, CPU writes over fully covered pixels need
 * no bookkeeping, and
 *
 *   hidden bits = stored ^ (halfword & 1 ? 3 : 0)
 */
export const HIDDEN_BASE = SPMEM_BASE + 0x30000;
export const HIDDEN_SIZE = RDRAM_SIZE / 2;

/**
 * Address translation for compiled CPU code (jit/cpu.ts), one word per
 * 4KB page of the 32-bit address space, for loads and for stores: what to
 * add to a virtual address to get its offset in this memory, or 0 if the
 * page needs the long way round. Large, but nearly all of it is never
 * touched, and untouched pages take up no real memory.
 */
export const CPU_LOAD_MAP = HIDDEN_BASE + HIDDEN_SIZE;
export const CPU_STORE_MAP = CPU_LOAD_MAP + 0x400000;
/** Likewise per page: the offset of its code table, or 0. */
export const CPU_CODE_MAP = CPU_STORE_MAP + 0x400000;
/** Code tables: a word per instruction, for FR=0 and then for FR=1. */
export const CODE_TABLES = CPU_CODE_MAP + 0x400000;
export const CODE_TABLE_SIZE = 0x2000;
export const CODE_TABLE_COUNT = 512;

export const PAGES = (CODE_TABLES + CODE_TABLE_SIZE * CODE_TABLE_COUNT) >>> 16;

export class N64Memory {
  readonly memory: WebAssembly.Memory;
  readonly pages = PAGES;
  readonly u8: Uint8Array;
  readonly u16: Uint16Array;
  readonly u32: Uint32Array;
  readonly i32: Int32Array;

  /**
   * `shared`: make it a memory that two threads can have at the same time.
   * `buffer` is then a SharedArrayBuffer: posting it to another thread gives
   * that thread the same bytes, not a copy. That is how plugins on the page
   * read the RAM of a console that runs in a worker (src/web/remote-n64.ts).
   *
   * Browsers only pass such memory on if the page is "cross-origin isolated"
   * (src/web/isolation.ts). They got careful with it after Spectre in 2018:
   * a thread that does nothing but count up in shared memory is a clock
   * precise enough to spy on other sites through CPU caches.
   */
  constructor(readonly shared = false) {
    this.memory = new WebAssembly.Memory({ initial: PAGES, maximum: PAGES, shared });
    const b = this.memory.buffer;
    this.u8 = new Uint8Array(b);
    this.u16 = new Uint16Array(b);
    this.u32 = new Uint32Array(b);
    this.i32 = new Int32Array(b);
  }

  /** Copy big-endian bytes in from outside (cartridge ROM). DMA is
   *  nearly always word-aligned, so that case moves whole words. */
  copyIn(dst: number, src: DataView, srcOff: number, len: number): void {
    let i = 0;
    if (((dst | srcOff) & 3) === 0) {
      const { u32 } = this;
      for (; i + 4 <= len; i += 4) u32[(dst + i) >> 2] = src.getUint32(srcOff + i);
    }
    for (; i < len; i++) this.u8[(dst + i) ^ 3] = src.getUint8(srcOff + i);
  }
}
