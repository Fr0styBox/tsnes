/**
 * The SNES sound module: the SPC700 CPU, 64 KiB of RAM of its own, the S-DSP,
 * three timers and a 64-byte boot ROM (IPL). It is a complete second computer
 * inside the console.
 *
 * == Talking to it ==
 *
 * The S-CPU sees only four bytes, $2140-$2143 ("CPUIO"). They are dual-ported
 * mailboxes, connected to $F4-$F7 on the SPC700's side. Every game starts the
 * module the same way: the IPL ROM writes $AA/$BB to ports 0/1 ("ready"), the
 * S-CPU answers with a transfer request, and then the music driver is uploaded
 * byte by byte, with an index that both sides use to confirm each byte. Our
 * integration test runs this protocol, because it needs the CPU core, the RAM
 * map and the ports to work together.
 *
 * == Clocks ==
 *
 * The module has its own crystal: 24.576 MHz, divided by 24 to give 1.024 MHz
 * for the SPC700. The DSP puts out one stereo sample every 32 SPC cycles (32
 * kHz). On real hardware all this runs asynchronously to the S-CPU. We run it
 * at the nominal ratio to the master clock, which is deterministic and common
 * practice in emulators. The bus calls catchUp() whenever the S-CPU touches the
 * ports and on every scanline, so the steps stay small.
 *
 * SNES（スーパーファミコン）のサウンドモジュール。CPU の SPC700、専用の 64 KiB
 * の RAM、S-DSP、3 つのタイマー、64 バイトのブート ROM（IPL）からなり、ゲーム機
 * の中にあるもう 1 台の独立したコンピュータといえる。
 *
 * == 通信のしかた ==
 *
 * S-CPU から見えるのは $2140-$2143 の 4 バイト（"CPUIO"）だけ。これは両側から
 * 読み書きできるポートで、SPC700 側では $F4-$F7 につながっている。起動の手順は
 * どのゲームも同じ。IPL ROM がポート 0/1 に $AA/$BB を書いて準備完了を知らせる
 * と、S-CPU が転送要求を返す。続いて音楽ドライバを 1 バイトずつ転送し、番号を
 * 使ってお互いに受け渡しを確認する。統合テストではこの手順を実際に動かす。CPU
 * コア、RAM の配置、ポートがそろって正しくないと成功しないからである。
 *
 * == クロック ==
 *
 * このモジュールには専用の水晶発振器がある。24.576 MHz を 24 分周した 1.024 MHz
 * で SPC700 が動き、DSP は 32 SPC サイクルごとにステレオの 1 サンプルを出力する
 * （32 kHz）。実機では S-CPU と同期せずに動いている。ここではマスタークロック
 * に対して公称どおりの比率で動かす。これなら動作が決定的になり、エミュレーター
 * では一般的なやり方でもある。バスは、S-CPU がポートにアクセスするたび、また
 * 走査線ごとに catchUp()を呼ぶので、一度に進む量は小さい。
 */

import type { StateReader, StateWriter } from "../../shared/serialize";
import { SDsp } from "./dsp";
import { Spc700, type BusSpc700 } from "./spc700";

/**
 * The IPL boot ROM, byte for byte (taken from snes9x/bsnes; every emulator
 * includes it). It clears the zero page, signals $AA $BB, then runs the upload
 * protocol with which games install their sound driver.
 *
 * IPL ブート ROM の内容そのもの（snes9x/bsnes から書き写したもので、どの
 * エミュレーターにも入っている）。ゼロページをクリアし、$AA $BB で合図した
 * あと、ゲームがサウンドドライバを送り込むための転送手順を実行する。
 */
// prettier-ignore
const IPL_ROM = new Uint8Array([
  0xcd, 0xef, 0xbd, 0xe8, 0x00, 0xc6, 0x1d, 0xd0,
  0xfc, 0x8f, 0xaa, 0xf4, 0x8f, 0xbb, 0xf5, 0x78,
  0xcc, 0xf4, 0xd0, 0xfb, 0x2f, 0x19, 0xeb, 0xf4,
  0xd0, 0xfc, 0x7e, 0xf4, 0xd0, 0x0b, 0xe4, 0xf5,
  0xcb, 0xf4, 0xd7, 0x00, 0xfc, 0xd0, 0xf3, 0xab,
  0x01, 0x10, 0xef, 0x7e, 0xf4, 0x10, 0xeb, 0xba,
  0xf6, 0xda, 0x00, 0xba, 0xf4, 0xc4, 0xf4, 0xdd,
  0x5d, 0xd0, 0xdb, 0x1f, 0x00, 0x00, 0xc0, 0xff,
]);

const SPC_HZ = 1024000;
const MASTER_HZ = 21477272;

export class SnesApu implements BusSpc700 {
  readonly ram = new Uint8Array(0x10000);
  readonly spc: Spc700;
  readonly dsp: SDsp;

  /**
   * Mailboxes: cpuToApu visible at SPC $F4-7, apuToCpu at $2140-3.
   *
   * Each port is two separate bytes, one per direction: a CPU never reads
   * back what it wrote, only what the other one sent.
   *
   * 通信用のポート。cpuToApu は SPC 側の $F4-7 から、apuToCpu は $2140-3 から
   * 見える。
   *
   * 各ポートは、方向ごとに 1 つずつ、合わせて 2 つの別々のバイトからなる。CPU
   * が自分で書いた値を読み返すことはなく、読めるのは相手が送った値だけ。
   */
  private cpuToApu = new Uint8Array(4);
  private apuToCpu = new Uint8Array(4);

  private iplEnabled = true;
  private dspAddr = 0;

  // Timers: stage counters ÷ targets → 4-bit outputs (read clears).
  // タイマー: 段カウンタ ÷ 目標値 → 4 ビットの出力（読むとクリアされる）。
  private timerEnabled = [false, false, false];
  private timerTarget = [0, 0, 0];
  private timerStage = [0, 0, 0];
  private timerOut = [0, 0, 0];
  private timerDivider = 0;

  /** SPC cycles executed and the master-clock exchange rate.
   *  実行した SPC サイクル数と、マスタークロックとの換算に使う値。 */
  private spcCycles = 0;
  private masterDebt = 0; // master-clock units not yet converted / まだ換算していないマスタークロックの分
  private dspDivider = 0;

  constructor() {
    this.spc = new Spc700(this);
    this.dsp = new SDsp(this.ram);
    this.reset();
  }

  reset(): void {
    this.iplEnabled = true;
    this.cpuToApu.fill(0);
    this.apuToCpu.fill(0);
    this.spc.pc = IPL_ROM[0x3e] | (IPL_ROM[0x3f] << 8); // $FFC0
    this.spc.stopped = false;
  }

  // ==========================================================================
  // Converting clocks: the S-bus reports master clocks, and here they become
  // SPC cycles.
  // クロックの換算: S-bus から渡されるマスタークロックを、SPC サイクルに直す。
  // ==========================================================================

  /** Run the SPC700 and DSP for as long as this many master clocks take.
   *  SPC700 と DSP を、指定されたマスタークロック数に当たる時間だけ実行する。 */
  catchUp(masterDelta: number): void {
    // Converting between clocks without fractions: instead of dividing, count
    // in units of 1 / (MASTER_HZ * SPC_HZ) seconds, where both periods are
    // whole numbers. No rounding means no drift, and replays stay exact.
    // 端数を出さずにクロックを換算する。割り算をする代わりに、1 / (MASTER_HZ *
    // SPC_HZ) 秒を単位にして数えると、どちらの周期も整数になる。丸めがないので
    // ずれず、再生も完全に一致する。
    this.masterDebt += masterDelta * SPC_HZ;
    // One SPC cycle costs MASTER_HZ debt-units.
    // 1 SPC サイクルは、この単位で MASTER_HZ 個分。
    while (this.masterDebt >= MASTER_HZ) {
      this.spc.step(); // bus methods below decrement the debt per cycle
                       // 下のバスのメソッドがサイクルごとに masterDebt を減らす
    }
  }

  /** One SPC cycle's housekeeping (timers + DSP), from the bus methods.
   *  1 SPC サイクルごとの処理（タイマーと DSP）。バスのメソッドから呼ばれる。 */
  private cycle(): void {
    this.masterDebt -= MASTER_HZ;
    this.spcCycles++;

    if (++this.dspDivider >= 32) {
      this.dspDivider = 0;
      this.dsp.sample();
    }

    // Timers 0/1 tick at 8 kHz (÷128), timer 2 at 64 kHz (÷16).
    // タイマー 0/1 は 8 kHz（÷128）、タイマー 2 は 64 kHz（÷16）で進む。
    this.timerDivider = (this.timerDivider + 1) & 127;
    if ((this.timerDivider & 15) === 0) {
      if (this.timerDivider === 0) {
        this.clockTimer(0);
        this.clockTimer(1);
      }
      this.clockTimer(2);
    }
  }

  private clockTimer(i: number): void {
    if (!this.timerEnabled[i]) return;
    this.timerStage[i]++;
    const target = this.timerTarget[i] === 0 ? 256 : this.timerTarget[i];
    if (this.timerStage[i] >= target) {
      this.timerStage[i] = 0;
      this.timerOut[i] = (this.timerOut[i] + 1) & 0x0f;
    }
  }

  // ==========================================================================
  // SPC700 bus (each access = 1 SPC cycle)
  // SPC700 のバス（アクセス 1 回 = 1 SPC サイクル）
  // ==========================================================================

  read(addr: number): number {
    this.cycle();
    addr &= 0xffff;
    // The boot ROM covers the last 64 bytes until the driver switches it off
    // ($F1 bit 7) to use the RAM there.
    // 最後の 64 バイトはブート ROM に隠れている。ドライバは、そこの RAM を使う
    // ためにブート ROM を切り離せる（$F1 のビット 7）。
    if (addr >= 0xffc0 && this.iplEnabled) return IPL_ROM[addr & 0x3f];
    if (addr >= 0x00f0 && addr <= 0x00ff) return this.ioRead(addr);
    return this.ram[addr];
  }

  write(addr: number, value: number): void {
    this.cycle();
    addr &= 0xffff;
    // Writes land in RAM even under the IPL ROM and even for I/O regs.
    // IPL ROM の下でも、I/O レジスタでも、書き込んだ値は RAM にも入る。
    this.ram[addr] = value & 0xff;
    if (addr >= 0x00f0 && addr <= 0x00ff) this.ioWrite(addr, value & 0xff);
  }

  idle(): void {
    this.cycle();
  }

  private ioRead(addr: number): number {
    switch (addr) {
      case 0xf2: return this.dspAddr;
      case 0xf3: return this.dsp.read(this.dspAddr);
      case 0xf4: case 0xf5: case 0xf6: case 0xf7:
        return this.cpuToApu[addr - 0xf4];
      case 0xfd: case 0xfe: case 0xff: {
        const v = this.timerOut[addr - 0xfd];
        this.timerOut[addr - 0xfd] = 0; // reading clears / 読むとクリアされる
        return v;
      }
      default:
        return this.ram[addr];
    }
  }

  private ioWrite(addr: number, v: number): void {
    switch (addr) {
      case 0xf1: { // CONTROL
        for (let i = 0; i < 3; i++) {
          const on = (v & (1 << i)) !== 0;
          if (on && !this.timerEnabled[i]) {
            this.timerStage[i] = 0;
            this.timerOut[i] = 0;
          }
          this.timerEnabled[i] = on;
        }
        if (v & 0x10) this.cpuToApu[0] = this.cpuToApu[1] = 0;
        if (v & 0x20) this.cpuToApu[2] = this.cpuToApu[3] = 0;
        this.iplEnabled = (v & 0x80) !== 0;
        break;
      }
      case 0xf2: this.dspAddr = v; break;
      case 0xf3:
        // DSP registers mirror at $80+, but only $00-$7F are writable.
        // DSP のレジスタは $80 以降にミラーされるが、書き込めるのは $00-$7F
        // だけ。
        if (this.dspAddr < 0x80) this.dsp.write(this.dspAddr, v);
        break;
      case 0xf4: case 0xf5: case 0xf6: case 0xf7:
        this.apuToCpu[addr - 0xf4] = v;
        break;
      case 0xfa: case 0xfb: case 0xfc:
        this.timerTarget[addr - 0xfa] = v;
        break;
    }
  }

  // ==========================================================================
  // S-CPU side ($2140-$2143)
  // S-CPU 側（$2140-$2143）
  // ==========================================================================

  cpuPortRead(port: number): number {
    return this.apuToCpu[port & 3];
  }

  cpuPortWrite(port: number, v: number): void {
    this.cpuToApu[port & 3] = v & 0xff;
  }

  // ==========================================================================
  // Savestate
  // ステートセーブ
  // ==========================================================================

  saveState(w: StateWriter): void {
    w.bytes(this.ram);
    w.u16(this.spc.pc);
    w.u8(this.spc.a);
    w.u8(this.spc.x);
    w.u8(this.spc.y);
    w.u8(this.spc.sp);
    w.u8(this.spc.psw);
    w.bool(this.spc.stopped);
    w.bytes(this.cpuToApu);
    w.bytes(this.apuToCpu);
    w.bool(this.iplEnabled);
    w.u8(this.dspAddr);
    for (let i = 0; i < 3; i++) {
      w.bool(this.timerEnabled[i]);
      w.u16(this.timerTarget[i]);
      w.u16(this.timerStage[i]);
      w.u8(this.timerOut[i]);
    }
    w.u8(this.timerDivider);
    w.f64(this.spcCycles);
    w.f64(this.masterDebt);
    w.u8(this.dspDivider);
    this.dsp.saveState(w);
  }

  loadState(r: StateReader): void {
    r.bytes(this.ram);
    this.spc.pc = r.u16();
    this.spc.a = r.u8();
    this.spc.x = r.u8();
    this.spc.y = r.u8();
    this.spc.sp = r.u8();
    this.spc.psw = r.u8();
    this.spc.stopped = r.bool();
    r.bytes(this.cpuToApu);
    r.bytes(this.apuToCpu);
    this.iplEnabled = r.bool();
    this.dspAddr = r.u8();
    for (let i = 0; i < 3; i++) {
      this.timerEnabled[i] = r.bool();
      this.timerTarget[i] = r.u16();
      this.timerStage[i] = r.u16();
      this.timerOut[i] = r.u8();
    }
    this.timerDivider = r.u8();
    this.spcCycles = r.f64();
    this.masterDebt = r.f64();
    this.dspDivider = r.u8();
    this.dsp.loadState(r);
  }
}
