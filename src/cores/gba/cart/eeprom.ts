/**
 * Saves in an EEPROM: 512 bytes or 8 KB, in a chip with only eight pins. The
 * Mario and Zelda games use it.
 *
 * It costs less than the others, because it needs hardly any wires. It listens
 * in the ROM's address range, above 0D000000, but is connected to a single data
 * line. So everything goes one bit at a time, in bit 0 of 16-bit units, with the
 * highest bit first. Data comes in blocks of 64 bits:
 *
 *   to read:     1 1, the block's number, 0
 *                then 68 bits can be fetched: 4 that mean nothing, and the 64
 *   to write:    1 0, the block's number, the 64 bits, 0
 *                then bit 0 reads 0 until the chip has finished
 *
 * The whole request has to be one sequence, or the chip thinks that it is over.
 * The CPU can't do that, because it also fetches instructions. So games prepare
 * the bits in RAM, one in each unit, and send them with DMA 3.
 *
 * A block's number has 6 bits in the small chip, and 14 in the large one, of
 * which only 10 are used. Nothing in the cartridge tells which one it is, but
 * the game knows, and we can count: the first request has either 9 or 17 bits.
 * So we collect a request until its sequence ends, and then look at how long it
 * was.
 *
 * EEPROM によるセーブ。512 バイトまたは 8 KB で、足が 8 本しかないチップ。
 * 『マリオ』や『ゼルダ』が使う。
 *
 * 配線がほとんどいらないので、ほかの方法より安い。ROM のアドレス範囲の
 * 0D000000 以降で応答するが、つながっているデータ線は 1 本だけ。そのため、
 * すべてを 1 ビットずつ、16 ビット単位のビット 0 に入れて、上位のビットから
 * 順にやり取りする。データは 64 ビットのブロック単位。
 *
 *   読む:  1 1、ブロックの番号、0
 *          そのあと 68 ビットを受け取れる。意味のない 4 ビットと、データの
 *          64 ビット
 *   書く:  1 0、ブロックの番号、データの 64 ビット、0
 *          そのあと、書き終わるまではビット 0 が 0 になる
 *
 * 1 つの要求は、全体が 1 つの連続アクセスでなければならない。途切れると、
 * チップはそこで終わりだと考える。CPU は命令も読み込むので、これができない。
 * そこでゲームは、RAM に 1 単位 1 ビットの形で用意しておき、DMA 3 で送る。
 *
 * ブロックの番号は、小さいチップでは 6 ビット、大きいチップでは 14 ビット（使う
 * のは 10 ビットだけ）。どちらのチップかは、カートリッジを見てもわからない。
 * しかしゲームは知っていて、こちらは数えられる。最初の要求は 9 ビットか 17
 * ビットになる。そこで、連続アクセスが終わるまでビットをため、終わったところで
 * 長さを調べる。
 */

import type { StateReader, StateWriter } from "../../shared/serialize";
import type { Timeline } from "../events";

export const EEPROM_SIZE = 0x2000;
export const SMALL_EEPROM = 0x200;

const BLOCK = 64;
/** The two bits at the beginning, and the one at the end.
 *  最初の 2 ビットと、最後の 1 ビット。 */
const FRAME = 3;
const LONGEST = FRAME + 14 + BLOCK;
/** The bits before the data. / データの前のビット。 */
const DUMMY = 4;

/** How long the chip is busy after a write, 6.5 ms. (From GBATEK.)
 *  書き込みにかかる時間。6.5 ミリ秒。（GBATEK による） */
const WRITE_TIME = 108_368;

const NOTHING = -1;

export class Eeprom {
  /** The request, bit by bit. / 要求。1 ビットずつ入れる。 */
  private readonly request = new Uint8Array(LONGEST);
  private length = 0;
  /** The bit of the memory that comes next, or NOTHING.
   *  次に読まれるメモリのビット。なければ NOTHING。 */
  private position = NOTHING;
  /** Bits left in the answer. / 答えの残りのビット数。 */
  private left = 0;
  /** When the last bit arrived. / 最後のビットが届いた時刻。 */
  private arrived = 0;
  private busyUntil = 0;

  constructor(
    private readonly data: Uint8Array,
    private readonly time: Timeline,
  ) {}

  /** `restart`: a new sequence begins. / `restart`: 新しい連続アクセスの始まり。 */
  write(bit: number, restart: boolean): void {
    if (restart) {
      this.execute();
      this.position = NOTHING;
    }
    if (this.length < LONGEST) this.request[this.length] = bit & 1;
    this.length++; // too long is wrong, too / 長すぎる場合も誤りになる
    this.arrived = this.time.now;
  }

  read(restart: boolean): number {
    if (restart) this.execute();
    if (this.position === NOTHING) return this.time.now < this.busyUntil ? 0 : 1;
    this.left--;
    if (this.left >= BLOCK) return 0;
    const bit = (this.data[this.position >>> 3] >>> (7 - (this.position & 7))) & 1;
    this.position++;
    if (this.left === 0) this.position = NOTHING;
    return bit;
  }

  /** The request is complete. / 要求がそろった。 */
  private execute(): void {
    const { request, length } = this;
    if (length === 0) return;
    this.length = 0;
    const writing = length > BLOCK;
    const addressBits = length - FRAME - (writing ? BLOCK : 0);
    if (addressBits !== 6 && addressBits !== 14) return;
    if (request[0] !== 1 || request[1] !== (writing ? 0 : 1)) return;

    let block = 0;
    for (let i = 0; i < addressBits; i++) block = (block << 1) | request[2 + i];
    const start = (block * BLOCK) & (EEPROM_SIZE * 8 - 1);
    if (!writing) {
      this.position = start;
      this.left = DUMMY + BLOCK;
      return;
    }
    for (let i = 0; i < BLOCK; i += 8) {
      let byte = 0;
      for (let j = 0; j < 8; j++) byte = (byte << 1) | request[2 + addressBits + i + j];
      this.data[(start + i) >>> 3] = byte;
    }
    this.busyUntil = this.arrived + WRITE_TIME;
  }

  saveState(w: StateWriter): void {
    w.bytes(this.request);
    w.u32(this.length);
    w.i32(this.position);
    w.u8(this.left);
    w.f64(this.arrived);
    w.f64(this.busyUntil);
  }

  loadState(r: StateReader): void {
    r.bytes(this.request);
    this.length = r.u32();
    this.position = r.i32();
    this.left = r.u8();
    this.arrived = r.f64();
    this.busyUntil = r.f64();
  }
}
