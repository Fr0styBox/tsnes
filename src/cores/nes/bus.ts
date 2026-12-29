/**
 * The CPU bus. It also sets the pace for the whole machine: every access moves
 * the PPU and the APU forward.
 *
 * == Memory map ==
 *
 *   $0000-$07FF  2 KiB internal RAM
 *   $0800-$1FFF  the same RAM, mirrored three more times because some address
 *                lines aren't wired: $0 and $800 are the same byte
 *   $2000-$2007  PPU registers, mirrored every 8 bytes up to $3FFF
 *   $4000-$4017  APU + I/O (controllers at $4016/7, OAM DMA at $4014)
 *   $4018-$401F  disabled test-mode registers (open bus)
 *   $4020-$FFFF  the cartridge (its mapper decides)
 *
 * == Timing ==
 *
 * Every read()/write() is one CPU cycle. The NTSC master clock runs the PPU at
 * 3x the speed of the CPU. In hardware, the CPU's data transfer happens late in
 * its cycle, in the last 1.9 dots of it. So we step the PPU twice, start the
 * access, step once more and finish it. That split decides on which PPU dot a
 * register access lands, which the vbl/nmi timing test ROMs measure to the dot.
 * The APU (and its IRQ) ticks once per cycle, and the CPU samples its interrupt
 * lines at the end of every cycle, including cycles in which it is stalled by
 * DMA.
 *
 * == Open bus ==
 *
 * Nothing in a 6502 system drives the data bus on an unmapped read, so the
 * capacitance of the traces returns whatever byte was transferred last. We
 * track that byte (`openBus`). Unmapped regions return it, and registers that
 * only drive some of the bits ($4016, for example, leaves out the top ones) mix
 * it in. Some games rely on this ("LDA $4016" leaving $40 in the high bits).
 *
 * == DMA ==
 *
 * The 2A03 contains two DMA units sharing the RDY line: OAM DMA (a 256-byte
 * sprite copy triggered by $4014) and DMC DMA (fetches of single sample bytes).
 * These are the rules, per the NESDev "DMA" page and verified against
 * AccuracyCoin's DMA suite:
 *
 * - DMA can halt the CPU only on a read cycle; write cycles make it wait. The
 *   longest wait is 3 cycles, while an interrupt pushes PC and P.
 * - While halted, the 6502 core repeats its stalled read on every cycle in
 *   which no DMA transfer takes its place, with full side effects. A DMC DMA
 *   landing on LDA $2007 really does read $2007 three or four times
 *   (halt/dummy/alignment cycles) before the instruction's own read goes
 *   through. The same thing causes the glitch in which controller reads from
 *   $4016 are doubled.
 * - The bus alternates "get" (even cpuCycles, DMA reads) and "put" (odd, DMA
 *   writes) cycles. OAM DMA reads on gets and writes on puts; DMC DMA's fetch
 *   takes a get. When the two collide, DMC takes the get and OAM has to
 *   realign, which costs 2 more cycles.
 * - If the reason for a DMC DMA disappears before its halt cycle (sample
 *   disabled via $4015), it still halts for one cycle and then aborts. If the
 *   halt attempt was blocked by a write cycle, the aborted DMA never happens at
 *   all.
 *
 * CPU のバス。本体全体の歩調もここで決まる。アクセスのたびに、PPU と APU を
 * 進める。
 *
 * == メモリマップ ==
 *
 *   $0000〜$07FF  2 KiB の内蔵 RAM
 *   $0800〜$1FFF  同じ RAM のミラーが、さらに 3 回続く。一部のアドレス線が
 *                 つながっていないため、$0 と $800 は同じバイトになる
 *   $2000〜$2007  PPU レジスタ。$3FFF まで 8 バイトごとにミラーされる
 *   $4000〜$4017  APU と I/O（コントローラーは $4016/7、OAM DMA は $4014）
 *   $4018〜$401F  無効になっているテストモード用レジスタ（オープンバス）
 *   $4020〜$FFFF  カートリッジ（中身はマッパーが決める）
 *
 * == タイミング ==
 *
 * read()と write()は、どちらも 1 回が CPU の 1 サイクル。NTSC の
 * マスタークロックでは、PPU は CPU の 3 倍の速さで動く。実機の CPU がデータを
 * 転送するのは、サイクルの後ろの方、最後の 1.9 ドットの間。そこで、PPU を 2
 * ドット進めてからアクセスを始め、もう 1 ドット進めてから終える。この分け方で、
 * レジスタへのアクセスが PPU のどのドットに当たるかが決まる。vbl/nmi の
 * タイミングを調べるテスト ROM は、これをドット単位で測っている。APU（とその
 * IRQ）は 1 サイクルに 1 回進む。CPU は、DMA で止められているサイクルも含めて、
 * 毎サイクルの終わりに割り込み線を調べる。
 *
 * == オープンバス ==
 *
 * 6502 のシステムでは、何も割り当てられていないアドレスを読むと、データバスに値
 * を出すものがない。そのため、配線の静電容量に残っている、最後に転送された
 * バイトが返ってくる。ここではそのバイトを `openBus` に記録している。割り当ての
 * ない領域を読むと、この値が返る。一部のビットしか出力しないレジスタ（たとえば
 * $4016 は上位ビットを出力しない）では、足りないビットをこの値で補う。これに
 * 依存しているゲームもある（"LDA $4016"で上位ビットに $40 が残る）。
 *
 * == DMA ==
 *
 * 2A03 には、RDY 線を共有する 2 つの DMA ユニットがある。OAM DMA（$4014 への
 * 書き込みで始まる、スプライト 256 バイトのコピー）と、DMC DMA（サンプルを 1
 * バイトずつ読み込む）。規則は次のとおり。NESDev の"DMA"のページに基づき、
 * AccuracyCoin の DMA のテストで確かめてある。
 *
 * - DMA が CPU を止められるのは、読み込みサイクルだけ。書き込みサイクルの間は待
 *   たされる。最も長いのは、割り込みが PC と P をスタックに積む 3 サイクル。
 * - 停止中の 6502 コアは、DMA の転送が入らないサイクルのたびに、止められた
 *   読み込みを繰り返す。副作用もそのまま起きる。LDA $2007 に DMC DMA が当たる
 *   と、命令の本来の読み込みが通るまでに、$2007 は実際に 3〜4 回読まれる
 *   （停止、ダミー、位置合わせのサイクル）。$4016 のコントローラーの読み出しが
 *   二重になる不具合も、これが原因。
 * - バスでは、「get」サイクル（cpuCycles が偶数、DMA の読み込み）と「put」
 *   サイクル（奇数、DMA の書き込み）が交互に来る。OAM DMA は get で読み、put で
 *   書く。DMC DMA の読み込みは get を 1 つ使う。両方がぶつかると DMC が get を
 *   取り、OAM DMA は位置合わせをやり直すので、2 サイクル余分にかかる。
 * - 停止サイクルより前に DMC DMA の理由がなくなった場合（$4015 でサンプルが無効
 *   にされたとき）も、1 サイクルだけ CPU を止めてから中止する。止めようとした
 *   ときに書き込みサイクルに妨げられると、中止になるはずの DMA はまったく起き
 *   ない。
 */

import type { Apu } from "./apu/apu";
import type { Mapper, Clock } from "./cart/mapper";
import type { Controller } from "./controller";
import type { Cpu } from "./cpu/cpu";
import type { Ppu } from "./ppu/ppu";
import type { StateReader, StateWriter, Serializable } from "../shared/serialize";

export class Bus implements Serializable {
  readonly ram = new Uint8Array(0x800);
  /** The external data bus: what the traces hold between transfers. Every read
   *  and write drives it, DMA fetches included, except for $4015 reads (the APU
   *  status never leaves the 2A03).
   *  外部データバス。転送の合間に配線に残っている値。DMA の読み込みも含めて、
   *  すべての読み書きで値が変わる。例外は $4015 の読み出し（APU のステータスは
   *  2A03 の外に出ない）。 */
  openBus = 0;
  /** The 6502 core's internal data bus: updated by every cycle that the CPU
   *  drives, including $4015 reads, but not by DMA transfers. Bit 5 of a $4015
   *  read leaks from here (AccuracyCoin "Internal Data Bus").
   *  6502 コアの内部データバス。$4015 の読み出しも含めて、CPU が動かすサイクル
   *  のたびに更新される。DMA の転送では変わらない。$4015 を読んだときのビット 5
   *  は、ここから漏れてくる（AccuracyCoin の"Internal Data Bus"）。 */
  internalBus = 0;
  /** Bit 0 of the last $4016 write. The controllers don't see this
   *   line directly: they sample it at the end of every get cycle, so a
   *   one-cycle strobe pulse that exists only during a put cycle never
   *   strobes anything (AccuracyCoin "Controller Strobing" 3/4).
   *  最後に $4016 に書かれた値のビット 0。コントローラーはこの線を直接見ている
   *  わけではなく、get サイクルの終わりごとに値を取り込む。そのため、put
   *  サイクルの間にしか存在しない 1 サイクルのストローブパルスには反応しない
   *  （AccuracyCoin の"Controller Strobing"の 3 と 4）。 */
  private strobeLine = 0;

  /** Page queued by a $4014 write; consumed at the next CPU read cycle.
   *  $4014 への書き込みで予約されたページ。次の CPU の読み込みサイクルで使
   *  われる。 */
  private pendingOamDma = -1;

  /** True if the most recent CPU read was preceded by DMA stall cycles. This is
   *  the low RDY signal that the corruption of the SH* stores depends on.
   *  直前の CPU の読み込みの前に、DMA による停止サイクルがあった場合に true。
   *  SH*命令が書き込む値の乱れは、この「RDY が Low」の信号で決まる。 */
  lastReadStalled = false;

  /** Cycle number of the last serial read per pad, for the "contiguous
   *  reads clock the shift register once" merge (the joypad /OE line
   *  never rises between back-to-back reads, so the 4021 sees one clock).
   *  最後にシリアル読み出しをしたサイクルの番号。パッドごとに持つ。連続する
   *  読み出しで、シフトレジスタのクロックを 1 回にまとめるために使う（続けて
   *  読む間はパッドの/OE 線が High に戻らないので、4021 にはクロックが 1 回に
   *  見える）。 */
  private lastPadRead = [-2, -2];
  private lastPadBit = [0, 0];
  /** Times the game has read a controller, for Nes.meters().
   *  ゲームがコントローラーを読んだ回数。Nes.meters()で使う。 */
  padReads = 0;

  private cpu!: Cpu;

  constructor(
    private clock: Clock,
    private ppu: Ppu,
    private apu: Apu,
    private mapper: Mapper,
    private controllers: readonly [Controller, Controller],
  ) {}

  /** Break the construction cycle: the CPU needs the Bus and vice versa.
   *  生成時の循環を断ち切る。CPU には Bus が必要で、Bus にも CPU が必要なため。 */
  attachCpu(cpu: Cpu): void {
    this.cpu = cpu;
  }

  // ==========================================================================
  // A single CPU cycle
  // CPU の 1 サイクル
  // ==========================================================================

  /** First 2 of 3 PPU dots + the APU cycle, before the data transfer.
   *  データ転送の前。3 つある PPU のドットのうち最初の 2 つと、APU の 1
   *  サイクル。 */
  private tickPre(): void {
    this.clock.cpuCycles++;
    this.apu.cycleParityOdd = (this.clock.cpuCycles & 1) !== 0;
    this.ppu.step();
    this.ppu.step();
    this.apu.step();
  }

  /** The cycle ends (after its third PPU dot, which happens during the
   *  access): the CPU samples its interrupt lines.
   *  サイクルの終わり（3 つ目の PPU のドットの後。このドットはアクセスの途中で
   *  進む）。CPU が割り込み線を調べる。 */
  private tickPost(): void {
    // Controllers sample the strobe line at each get→put transition, which is
    // the end of every get (even) cycle. A one-cycle strobe pulse that exists
    // only during a put cycle strobes nothing ("Controller Strobing" 3/4).
    // コントローラーは、get から put に変わるたびに、つまり get（偶数）サイクル
    // の終わりごとに、ストローブ線の値を取り込む。put サイクルの間にしか存在
    // しない 1 サイクルのストローブパルスには反応しない（"Controller Strobing"
    // の 3 と 4）。
    if ((this.clock.cpuCycles & 1) === 0) {
      const on = (this.strobeLine & 1) !== 0;
      this.controllers[0].setStrobe(on);
      this.controllers[1].setStrobe(on);
    }
    this.cpu.pollInterrupts(
      this.ppu.nmiLine(),
      this.apu.irqAsserted() || this.mapper.irqAsserted(),
    );
  }

  read(addr: number): number {
    // DMA units may only halt the CPU on a read cycle. If one wants the bus
    // now, the CPU spends the stall cycles repeating this same read until the
    // DMA lets go. Then it performs the read once more, and that result is the
    // one it uses.
    // DMA ユニットが CPU を止められるのは、読み込みサイクルだけ。今バスを使い
    // たい DMA があれば、CPU はそれが終わるまで、停止サイクルのたびにこの同じ
    // 読み込みを繰り返す。その後もう一度読み、その結果を使う。
    this.lastReadStalled = false;
    if (this.pendingOamDma >= 0 || this.apu.dmc.dmaEngages()) {
      this.dmaStalls(addr);
      this.lastReadStalled = true;
    }
    this.tickPre();
    const v = this.transferRead(addr);
    this.driveOpenBusFromRead(addr, v);
    this.internalBus = v;
    this.tickPost();
    return v;
  }

  write(addr: number, value: number): void {
    // Write cycles ignore RDY, so a DMC halt that is due waits. But a DMC DMA
    // that would abort anyway (the reason for it is gone) never happens if a
    // write cycle blocked its halt attempt: even the 1-cycle DMA is left out.
    // 書き込みサイクルは RDY を無視するので、来るはずの DMC の停止は待たさ
    // れる。ただし、どのみち中止になる DMC DMA（理由がなくなったもの）は、停止
    // しようとしたときに書き込みサイクルに妨げられると、まったく起きない。1
    // サイクルだけの DMA にもならない。
    this.apu.dmc.dmaBlockedByWrite();
    this.tickPre();
    this.transferWrite(addr, value);
    this.openBus = value; // writes always drive the bus, even to $4015
                          // 書き込みでは、$4015 でも必ずバスに値が出る
    this.internalBus = value;
    this.tickPost();
  }

  // ==========================================================================
  // DMA engine
  // DMA の処理
  // ==========================================================================

  /** The stalled CPU repeats its read during a halt or alignment cycle. The CPU
   *  drives this cycle in full, so the internal bus changes too.
   *  止められた CPU が、停止または位置合わせのサイクルで読み込みを繰り返す。CPU
   *  が動かす普通の 1 サイクルなので、内部バスも変わる。 */
  private dmaRead(addr: number): number {
    this.tickPre();
    const v = this.transferRead(addr);
    this.driveOpenBusFromRead(addr, v);
    this.internalBus = v;
    this.tickPost();
    return v;
  }

  private dmaWrite(addr: number, value: number): void {
    this.tickPre();
    this.transferWrite(addr, value);
    this.openBus = value;
    this.tickPost();
  }

  /**
   * The time during which RDY is low: runs every halted cycle until all engaged
   * DMA units are done. The type of cycle decides what happens (see the
   * header):
   *
   * - "get" = even cpuCycles: DMC fetch (priority) or OAM read;
   * - "put" = odd: OAM write (if it holds a latched byte);
   * - anything else: the CPU repeats its stalled read. This is the halt, dummy
   *   or alignment cycle, side effects included.
   *
   * The caller performs the CPU's real read after we return.
   *
   * RDY が Low の間の処理。動き出した DMA ユニットがすべて終わるまで、停止中の
   * サイクルを 1 つずつ進める。何をするかはサイクルの種類で決まる（ファイル冒頭
   * を参照）。
   *
   * - 「get」= cpuCycles が偶数: DMC の読み込み（優先）か、OAM DMA の読み込み。
   * - 「put」= 奇数: OAM DMA の書き込み（ラッチに読み込み済みのバイトがある
   *   とき）。
   * - それ以外: 止められた CPU が読み込みを繰り返す。停止、ダミー、位置合わせの
   *   サイクルがこれに当たり、副作用も起きる。
   *
   * CPU の本来の読み込みは、ここから戻った後で呼び出し元がする。
   */
  private dmaStalls(stalledAddr: number): void {
    const dmc = this.apu.dmc;
    let oamActive = false;
    let oamHalted = false;
    let oamPage = 0;
    let oamIndex = 0;
    let oamLatch = 0;
    let oamHasLatch = false;
    if (this.pendingOamDma >= 0) {
      oamActive = true;
      oamPage = this.pendingOamDma << 8;
      this.pendingOamDma = -1;
    }
    let dmcEngaged = dmc.dmaEngages();
    let dmcHaltSeen = false;
    let dmcDummySeen = false;

    for (;;) {
      // A DMC reload scheduled mid-OAM-DMA engages on its due cycle.
      // OAM DMA の途中に予定された DMC の補充は、予定のサイクルになると始まる。
      if (!dmcEngaged && dmc.dmaEngages()) {
        dmcEngaged = true;
        dmcHaltSeen = false;
        dmcDummySeen = false;
      }
      if (!oamActive && !dmcEngaged) return;

      const nextIsGet = ((this.clock.cpuCycles + 1) & 1) === 0;

      if (dmcEngaged && dmcHaltSeen && dmcDummySeen && nextIsGet) {
        // DMC sample fetch. It takes the get slot from OAM DMA if both want it
        // (OAM then spends the following put realigning).
        // DMC のサンプルの読み込み。OAM DMA も同じ get を使いたいときは、DMC が
        // 取る（OAM DMA は次の put を位置合わせに使う）。
        const v = this.dmaFetchRead(dmc.fetchAddress(), stalledAddr);
        dmc.completeFetch(v);
        dmc.dmaFinished();
        dmcEngaged = false;
        continue;
      }
      if (oamActive && oamHalted && nextIsGet && !oamHasLatch) {
        oamLatch = this.dmaFetchRead(oamPage | oamIndex, stalledAddr);
        oamHasLatch = true;
      } else if (oamActive && oamHalted && !nextIsGet && oamHasLatch) {
        this.dmaWrite(0x2004, oamLatch);
        oamHasLatch = false;
        if (++oamIndex === 256) oamActive = false;
      } else {
        // Halt or alignment cycle: the stalled CPU read re-executes.
        // 停止または位置合わせのサイクル。止められた CPU の読み込みを繰り返す。
        this.dmaRead(stalledAddr);
        oamHalted = true;
      }

      if (dmcEngaged) {
        // The DMC's halt and dummy cycles only have to be counted. They overlap
        // with whatever the bus was doing (OAM traffic or CPU re-reads).
        // DMC の停止サイクルとダミーサイクルは、数えるだけでよい。そのときの
        // バスの動作（OAM の転送や CPU の読み直し）と同時に過ぎていく。
        if (!dmcHaltSeen) {
          dmcHaltSeen = true;
          // Explicit abort: the fetch's reason vanished ($4015 disable)
          // between scheduling and the halt. One stall cycle, then out.
          // 明示的な中止。予定されてから停止するまでの間に、読み込む理由がなく
          // なった（$4015 で無効にされた）場合。1 サイクル止めただけで終わる。
          if (dmc.dmaAborts()) {
            dmc.dmaFinished();
            dmcEngaged = false;
          }
        } else if (!dmcDummySeen) {
          dmcDummySeen = true;
        }
      }
    }
  }

  /**
   * A DMA-driven read. The DMA unit owns the bus, so the value only reaches the
   * external data bus, never the internal one of the 6502 core.
   *
   * Register activation: the 6502 core still outputs the address of its stalled
   * read on its pins, and the register decoder of the 2A03 combines the core's
   * A15-A5 with the DMA address's A4-A0. So a DMA read while the CPU is halted
   * on $4000-$401F activates register $4000|(dma & $1F), side effects included.
   * On the data bus the register only drives the bits it owns (D0-D4 for the
   * pads); the rest come from whatever the DMA address decodes to (usually cart
   * ROM). $4015 is activated as well (its frame-IRQ-flag clear happens) but
   * never drives the external bus.
   *
   * DMA による読み込み。バスを使っているのは DMA ユニットなので、値は外部
   * データバスにだけ出て、6502 コアの内部データバスには届かない。
   *
   * レジスタの有効化: この間も 6502 コアは、止められた読み込みのアドレスをピン
   * に出し続けている。2A03 のレジスタのデコーダは、コアの A15〜A5 と DMA
   * アドレスの A4〜A0 を組み合わせて使う。そのため、CPU が $4000〜$401F で止
   * まっているときに DMA が読み込むと、レジスタ $4000|(dma & $1F)が有効になり、
   * 副作用も起きる。データバスに対して、レジスタは自分の持つビットしか出力
   * しない（パッドなら D0〜D4）。残りのビットは、DMA アドレスが指す先（普通は
   * カートリッジの ROM）から来る。$4015 も有効になるが（フレーム IRQ フラグは
   * 消える）、外部バスには何も出力しない。
   */
  private dmaFetchRead(dmaAddr: number, coreAddr: number): number {
    this.tickPre();
    let v: number;
    let external = -1; // set when the external bus carries another value
                       // 外部バスに別の値が出るときに設定する
    if ((coreAddr & 0xffe0) === 0x4000) {
      const reg = 0x4000 | (dmaAddr & 0x1f);
      // Whatever the DMA address itself decodes to supplies the bits
      // the activated register doesn't drive.
      // 有効になったレジスタが出力しないビットは、DMA アドレス自体が指す先の値
      // で補う。
      let bg = this.openBus;
      if (dmaAddr < 0x2000) bg = this.ram[dmaAddr & 0x7ff];
      else if (dmaAddr >= 0x4020) {
        const cart = this.mapper.cpuRead(dmaAddr);
        if (cart >= 0) bg = cart;
      }
      if (reg === 0x4016 || reg === 0x4017) {
        // The pad is clocked either way, but internal RAM overrides it
        // completely, while a byte driven by the cart only supplies the bits
        // the pad doesn't (APU Register Activation test 7 and the DMC
        // bus-conflict test cover the two cases).
        // どちらの場合も、パッドにはクロックが入る。内蔵 RAM の値はパッドの出力
        // を完全に上書きするが、カートリッジから来たバイトは、パッドが出力
        // しないビットを補うだけ（この 2 つの場合は、APU Register Activation の
        // テスト 7 と DMC のバス衝突のテストで確かめられる）。
        const pad = this.readPad(reg & 1);
        v = dmaAddr < 0x2000 ? bg : (bg & 0xe0) | (pad & 0x1f);
      } else if (reg === 0x4015) {
        // The status byte reaches the DMA over a data path inside the 2A03, so
        // OAM gets the real value, with bit 5 from the external byte. The
        // external bus never sees it: that carries what the DMA address itself
        // decodes to ("DMC DMA Bus Conflicts" test 2).
        // ステータスのバイトは、2A03 内部の経路で DMA に届く。OAM には本来の値
        // が入り、ビット 5 だけは外部のバイトから来る。外部バスにはこの値は出
        // ず、DMA アドレス自体が指す先の値が出る（"DMC DMA Bus Conflicts"の
        // テスト 2）。
        v = (this.apu.readStatus() & ~0x20) | (bg & 0x20);
        external = bg;
      } else {
        v = bg; // write-only registers don't drive reads / 書き込み専用レジスタは、読んでも何も出力しない
      }
    } else if ((dmaAddr & 0xffe0) === 0x4000) {
      // The DMA address alone can't activate an APU/IO register: the decoder
      // needs the core's A15-A5 in range. Nothing drives the bus.
      // DMA アドレスだけでは、APU や I/O のレジスタは有効にならない。デコーダに
      // は、コアの A15〜A5 も範囲内であることが必要。そのため、バスには何も出力
      // されない。
      v = this.openBus;
    } else {
      this.openBus = v = this.transferRead(dmaAddr);
      this.tickPost();
      return v;
    }
    this.ppu.step();
    this.openBus = external < 0 ? v : external;
    this.tickPost();
    return v;
  }

  /**
   * Reads drive the data bus with the value transferred. $4015 is the
   * exception: the APU status register is internal to the 2A03 and never drives
   * the external bus (AccuracyCoin "Open Bus" error 7).
   *
   * 読み込みでは、転送された値がデータバスに出る。例外は $4015 で、APU の
   * ステータスレジスタは 2A03 の内部にあり、外部バスには何も出力しない
   * （AccuracyCoin の"Open Bus"のエラー 7）。
   */
  private driveOpenBusFromRead(addr: number, v: number): void {
    if (addr === 0x4015) return;
    this.openBus = v;
  }

  // ==========================================================================
  // Address decoding: what is connected where, and where in the cycle it
  // answers
  // アドレスのデコード: どこに何がつながっていて、サイクルのどこで応答するか
  // ==========================================================================

  /**
   * One serial read of a pad. The joypad's output enable line (/OE) doesn't
   * rise between reads on adjacent CPU cycles, so the 4021 sees a single clock,
   * and the second read returns the same bit without shifting. The repeated
   * $4016 reads of a CPU that is halted by DMA therefore count as one. If a DMC
   * fetch comes between them, the next read clocks the pad again, and the game
   * loses a bit: this is the known controller glitch of the DMC.
   *
   * パッドのシリアル読み出し 1 回分。隣り合う CPU サイクルで続けて読むと、
   * パッドの出力許可線（/OE）は High に戻らない。4021 にはクロックが 1 回にしか
   * 見えず、2 回目の読み出しでもシフトせずに同じビットが返る。そのため、DMA で
   * 止まった CPU が $4016 を繰り返し読んでも、1 回に数えられる。間に DMC の
   * 読み込みが入ると、次の読み出しでパッドにもう一度クロックが入り、ゲームは 1
   * ビットを読み落とす。DMC でコントローラーを読み間違える、よく知られた不具合
   * がこれ。
   */
  private readPad(port: number): number {
    this.padReads++;
    const contiguous = this.clock.cpuCycles === this.lastPadRead[port] + 1;
    this.lastPadRead[port] = this.clock.cpuCycles;
    if (!contiguous) this.lastPadBit[port] = this.controllers[port].read();
    return this.lastPadBit[port];
  }

  /**
   * The access itself plus the cycle's last PPU dot. PPU registers are on the
   * bus for that dot, and the CPU takes the value at its end. Only the VBL flag
   * is different: $2002 samples it at the start.
   *
   * アクセスそのものと、そのサイクルの最後の PPU のドット。PPU レジスタはこの
   * ドットの間バスに出ていて、CPU はその終わりに値を取る。VBL フラグだけは別
   * で、$2002 はドットの始まりに値を取り込む。
   */
  private transferRead(addr: number): number {
    if (addr >= 0x2000 && addr < 0x4000) {
      const reg = addr & 7;
      if (reg === 2) this.ppu.beginStatusRead();
      this.ppu.step();
      return this.ppu.readRegister(reg);
    }
    const v = this.rawRead(addr);
    this.ppu.step();
    return v;
  }

  private transferWrite(addr: number, value: number): void {
    if (addr >= 0x2000 && addr < 0x4000) {
      this.ppu.step();
      this.ppu.writeRegister(addr & 7, value);
    } else {
      this.rawWrite(addr, value);
      this.ppu.step();
    }
  }

  private rawRead(addr: number): number {
    if (addr < 0x2000) return this.ram[addr & 0x7ff];
    if (addr === 0x4016 || addr === 0x4017) {
      // Bits 4-0 come from the port (a lone pad drives only D0);
      // bits 7-5 stay open bus.
      // ビット 4〜0 はポートから来る（パッドだけなら、出力されるのは D0
      // のみ）。ビット 7〜5 はオープンバスのまま。
      const pad = this.readPad(addr & 1);
      return (this.openBus & 0xe0) | pad;
    }
    if (addr === 0x4015) {
      // Bit 5 leaks from the CPU's internal data bus (the status byte
      // never touches the external bus, so external open bus is wrong
      // here), the rest is APU status.
      // ビット 5 は、CPU の内部データバスから漏れてくる（ステータスのバイトは
      // 外部バスに出ないので、ここで外部のオープンバスを使うのは誤り）。残りの
      // ビットは APU のステータス。
      return this.apu.readStatus() | (this.internalBus & 0x20);
    }
    if (addr < 0x4020) return this.openBus; // write-only/disabled regs / 書き込み専用か、無効なレジスタ
    const v = this.mapper.cpuRead(addr);
    if (v < 0) return this.openBus;
    // A Game Genie sits between cart and CPU, so it has the last say on every
    // byte.
    // Game Genie はカートリッジと CPU の間に入る装置なので、どのバイトも最後に
    // 書き換えられる。
    return this.cheats ? this.cheats.filterRead(addr, v) : v;
  }

  /** Set by Nes. Optional: null means no overhead.
   *  Nes が設定する。なくてもよく、null なら余分な負荷はない。 */
  cheats: import("../shared/cheats").CheatEngine | null = null;

  private rawWrite(addr: number, value: number): void {
    if (addr < 0x2000) {
      this.ram[addr & 0x7ff] = value;
    } else if (addr === 0x4014) {
      this.pendingOamDma = value;
    } else if (addr === 0x4016) {
      // The strobe line is wired to both ports, but the pads only see it when
      // it's sampled at the end of a get cycle (tickPost).
      // ストローブ線は両方のポートにつながっている。ただし、パッドに見えるの
      // は、get サイクルの終わりに取り込まれたときだけ（tickPost）。
      this.strobeLine = value & 1;
    } else if (addr < 0x4018) {
      this.apu.write(addr, value);
    } else if (addr >= 0x4020) {
      this.mapper.cpuWrite(addr, value);
    }
  }

  /**
   * Side-effect-free read for tracers/debuggers: no ticks, no register side
   * effects, no open-bus update. For PPU/APU registers it returns what can be
   * known without touching them.
   *
   * トレーサーやデバッガーのための、副作用のない読み出し。時間は進まず、
   * レジスタの副作用もなく、オープンバスも変わらない。PPU と APU のレジスタ
   * については、触らずにわかる値を返す。
   */
  peek(addr: number): number {
    if (addr < 0x2000) return this.ram[addr & 0x7ff];
    if (addr < 0x4000) return this.openBus; // don't touch the live PPU registers
                                            // 動作中の PPU レジスタには触らない
    if (addr === 0x4016 || addr === 0x4017) {
      return (this.openBus & 0xe0) | this.controllers[addr & 1].peek();
    }
    if (addr === 0x4015) return this.apu.peekStatus() | (this.openBus & 0x20);
    if (addr < 0x4020) return this.openBus;
    const v = this.mapper.cpuRead(addr);
    return v < 0 ? this.openBus : v;
  }

  // ==========================================================================
  // Savestate
  // ステートセーブ
  // ==========================================================================

  saveState(w: StateWriter): void {
    w.bytes(this.ram);
    w.u8(this.openBus);
    w.u8(this.internalBus);
    w.u8(this.strobeLine);
    w.i32(this.pendingOamDma);
    w.f64(this.lastPadRead[0]);
    w.f64(this.lastPadRead[1]);
    w.u8(this.lastPadBit[0]);
    w.u8(this.lastPadBit[1]);
  }

  loadState(r: StateReader): void {
    r.bytes(this.ram);
    this.openBus = r.u8();
    this.internalBus = r.u8();
    this.strobeLine = r.u8();
    this.pendingOamDma = r.i32();
    this.lastPadRead[0] = r.f64();
    this.lastPadRead[1] = r.f64();
    this.lastPadBit[0] = r.u8();
    this.lastPadBit[1] = r.u8();
  }
}
