/**
 * The N64 console. Two chips do nearly everything:
 *
 *   VR4300   the CPU, a 64-bit MIPS at 93.75 MHz (cpu/, jit/cpu.ts). Runs
 *            the game's logic.
 *   RCP      everything else, at 62.5 MHz. In it are the RSP, a vector
 *            processor that turns 3D models into triangles and mixes sound
 *            (rsp.ts), the RDP, which draws the triangles (rdp/), and the
 *            interfaces to the outside: VI for the screen, AI for sound, PI
 *            for the cartridge, SI for the controllers (bus.ts, vi.ts).
 *
 * All of them share one RDRAM: a frame is the CPU writing a list of things to
 * draw, the RSP turning it into RDP commands, the RDP filling in pixels, and
 * the VI showing them, each reading what the one before left in memory.
 *
 * This file puts them together, does what the boot code would (hleBoot), and
 * runs them frame by frame.
 *
 * The rules are those of all cores: it is deterministic, a savestate contains
 * everything, and peek() has no side effects. A frame is one field of the Video
 * Interface, one pass of the beam over the screen, whether or not the game has
 * a new picture.
 *
 * N64 本体。ほとんどの仕事を 2 つのチップがこなす。
 *
 *   VR4300   CPU。93.75 MHz で動く 64 ビットの MIPS（cpu/、jit/cpu.ts）。
 *            ゲームのロジックを実行する。
 *   RCP      残りのすべて。62.5 MHz で動く。中には、3D モデルを三角形に変え、
 *            音をミックスするベクトルプロセッサの RSP（rsp.ts）、三角形を
 *            描く RDP（rdp/）、そして外部とのインターフェースがある。VI は
 *            画面、AI は音、PI はカートリッジ、SI はコントローラーを受け持つ
 *            （bus.ts、vi.ts）。
 *
 * どれも 1 つの RDRAM を共有している。1 フレームの流れは次のとおり。CPU が描く
 * ものの一覧を書き、RSP がそれを RDP のコマンドに変え、RDP がピクセルを塗り、VI
 * がそれを表示する。それぞれが、前の段階がメモリに残したものを読む。
 *
 * このファイルはこれらを組み合わせ、ブートコードの代わりをし（hleBoot）、1
 * フレームずつ動かす。
 *
 * 守る決まりはほかのコアと同じ。動作は決定的で、ステートセーブにはすべてが含
 * まれ、peek()には副作用がない。1 フレームはビデオインターフェースの 1
 * フィールド、つまり電子ビームが画面を 1 回走査する間のことで、ゲームが新しい絵
 * を用意したかどうかは関係ない。
 */

import { CheatEngine, type Cheat } from "../shared/cheats";
import type { Machine, Meters } from "../machine";
import {
  readEnvelope,
  StateReader,
  StateWriter,
  writeEnvelope,
} from "../shared/serialize";
import { CPU_HZ, N64Bus } from "./bus";
import { GameShark, parseN64Cheat } from "./cheats";
import { VR4300 } from "./cpu/cpu";
import { CpuJit } from "./jit/cpu";
import { chooseHardware, describeHardware, type Hardware, hardwareFor, type N64Choice } from "./library";
import { simdSupported } from "./jit/rsp";
import { ViJit } from "./jit/vi";
import { N64Memory, RDRAM_SIZE, SPMEM_BASE } from "./memory";
import { PAK_BYTES } from "./pif";
import { parseN64Rom, type N64Rom } from "./rom";
import { VI_ORIGIN, VI_STATUS, VI_WIDTH, VideoOutput } from "./vi";

/**
 * The buttons, in the bits where the PIF reports them: the first two bytes of a
 * controller's answer on the joybus (byte 0 in bits 15-8, byte 1 in bits 7-0).
 * So pif.ts can pass the word on to the game as it is.
 *
 * ボタンのビット配置。PIF が返すものと同じで、ジョイバスでのコントローラーの
 * 応答の最初の 2 バイトにあたる（バイト 0 がビット 15〜8、バイト 1 がビット 7〜
 * 0）。そのため pif.ts は、このワードをそのままゲームに渡せる。
 */
export const N64Button = {
  A: 0x8000,
  B: 0x4000,
  Z: 0x2000,
  Start: 0x1000,
  Up: 0x0800,
  Down: 0x0400,
  Left: 0x0200,
  Right: 0x0100,
  L: 0x0020,
  R: 0x0010,
  CUp: 0x0008,
  CDown: 0x0004,
  CLeft: 0x0002,
  CRight: 0x0001,
  /** Not on the controller, but on the GameShark (cheats.ts). It has this
   *  otherwise unused bit so that movies contain it, too.
   *  コントローラーではなく、GameShark にあるボタン（cheats.ts）。ほかでは使
   *  われないこのビットに割り当て、ムービーにも記録されるようにしている。 */
  GameShark: 0x0040,
} as const;

/**
 * The state of a controller in one number, analog stick included. Input and
 * movies, which all cores share, store one number per pad and frame, so they
 * need nothing special for the N64:
 *
 *   bits  0-15  buttons (N64Button, joybus order)
 *   bits 16-23  stick X, signed byte (right positive, ±~84 usable)
 *   bits 24-31  stick Y, signed byte (up positive)
 *
 * The number is kept unsigned (>>> 0): bit 31 is the sign of stick Y, and
 * movies are text files, where a negative number would cause trouble.
 *
 * コントローラーの状態を、スティックも含めて 1 つの数にまとめる。入力とムービー
 * の処理は全コア共通で、パッドごと、フレームごとに数を 1 つ保存する。この形にす
 * れば、N64 のための特別な処理は要らない。
 *
 *   ビット  0〜15  ボタン（N64Button、ジョイバスでの並び順）
 *   ビット 16〜23  スティック X、符号付きバイト（右が正、使える範囲は約 ±84）
 *   ビット 24〜31  スティック Y、符号付きバイト（上が正）
 *
 * 数は符号なしで持つ（>>> 0）。ビット 31 はスティック Y の符号で、ムービーは
 * テキストファイルなので、負の数になると都合が悪い。
 */
export function packPad(buttons: number, stickX: number, stickY: number): number {
  return ((buttons & 0xffff) | ((stickX & 0xff) << 16) | ((stickY & 0xff) << 24)) >>> 0;
}

export function padStickX(word: number): number {
  return ((word >>> 16) & 0xff) << 24 >> 24; // sign-extend / 符号拡張
}

export function padStickY(word: number): number {
  return ((word >>> 24) & 0xff) << 24 >> 24;
}

/** Layout version of N64 savestates ("64" and a counter), checked on load. It
 *  is separate from STATE_VERSION so that N64 changes don't invalidate NES and
 *  SNES states. Raise it after any change to what the N64 components serialize.
 *  N64 のステートセーブの形式の版（"64"とカウンタ）。読み込むときに確認する。
 *  STATE_VERSION と分けてあるので、N64 側を変えても NES と SNES のステートは
 *  無効にならない。N64 の各部品が保存する内容を変えたら、必ずこの数を上げる。 */
const N64_STATE_FORMAT = 0x36340006;

export class N64 implements Machine {
  readonly system = "n64" as const;
  readonly cheats = new CheatEngine();

  readonly rom: N64Rom;
  /** RDRAM and all processor state, shared with compiled code.
   *  RDRAM とプロセッサのすべての状態。コンパイル済みのコードと共有する。 */
  readonly mem: N64Memory;
  readonly bus: N64Bus;
  readonly cpu: VR4300;
  /** What is on the cartridge and in the controllers, and what library.ts
   *  has for this game.
   *  カートリッジに載っているものと、コントローラーに挿さっているもの。そして、
   *  このゲームについて library.ts に書かれている構成。 */
  readonly hardware: Hardware;
  readonly soldWith: Hardware;
  /** Four controllers, all of them plugged in.
   *  4 つのコントローラー。すべて接続されている。 */
  readonly pads = new Uint32Array(4);

  private readonly gameShark = new GameShark(
    (address) => this.peek(address),
    (address, value) => this.pokeRam(address, value),
  );

  private frame = 0;
  private readonly video: VideoOutput;

  private sampleRate = 48000;
  private resamplePos = 0;

  /** The last frame showed an image that fast mode hadn't drawn, so
   *  `framebuffer` still has the picture from before.
   *  直前のフレームで表示するはずだった画像を、高速モードが描いていなかった。
   *  `framebuffer` には前の絵が残っている。 */
  pictureSkipped = false;
  /** For meters(): pictures that the game has finished, and those of them that
   *  fast mode left out.
   *  meters()用。ゲームが完成させた画像の数と、そのうち高速モードが省いた数。 */
  private pictures = 0;
  private leftOut = 0;
  /** Where in memory the image was that the VI showed last.
   *  VI が最後に表示したイメージの、メモリ上の位置。 */
  private shownAt = 0;

  /** `shared`: let other threads see the memory (memory.ts). `choice`: what
   *  should be different from the console the game expects.
   *  `shared`: ほかのスレッドからもメモリが見えるようにする（memory.ts）。
   *  `choice`: ゲームが想定する本体から変えたいところ。 */
  constructor(romBytes: Uint8Array, shared = false, choice: N64Choice = {}) {
    this.rom = parseN64Rom(romBytes);
    this.soldWith = hardwareFor(this.rom);
    this.hardware = chooseHardware(this.soldWith, choice);
    this.mem = new N64Memory(shared);
    this.bus = new N64Bus(this.mem, this.rom, this.hardware);
    this.cpu = new VR4300(this.bus, this.mem);
    // RCP interrupts go through MI to the CPU's IP2 line. The joybus reads the
    // pad words that the host has set last.
    // RCP の割り込みは、MI を通って CPU の IP2 線に届く。ジョイバスは、ホストが
    // 最後に設定したパッドのワードを読む。
    this.bus.onIrqChange = (pending) => this.cpu.setIrq(2, pending);
    this.bus.onTimer = () => this.cpu.timerFired();
    this.bus.readPad = (ch) => (this.pads[ch & 3] & ~N64Button.GameShark) >>> 0;
    this.video = new VideoOutput(this.mem);
    if (simdSupported()) this.video.jit = new ViJit(this.mem);
    // Generated code uses SIMD only for graphics and sound, but where there
    // is no SIMD, WebAssembly is too old for the rest as well.
    // 生成されたコードが SIMD を使うのは映像と音だけ。ただし、SIMD のない環境の
    // WebAssembly は古く、ほかの部分にも足りないものがある。
    if (simdSupported()) {
      this.cpu.jit = new CpuJit(this.cpu, this.bus, this.mem);
      this.cpu.jit.times = this.bus.times;
    }
    this.hleBoot();
  }

  // The VI decides the size of the picture while the game runs, so the host has
  // to check it after every frame (see Machine).
  // 映像のサイズはゲームの実行中に VI が決める。そのため、ホストは毎フレーム
  // 確認する必要がある（Machine を参照）。
  get screenWidth(): number {
    return this.video.width;
  }

  get screenHeight(): number {
    return this.video.height;
  }

  readonly displayAspect = 4 / 3;

  get framebuffer(): Uint32Array {
    return this.video.pixels;
  }

  /**
   * Switching on, without the boot code (HLE, "high-level emulation": do
   * what a program does instead of running it).
   *
   * On the console it has three stages. IPL1 and 2 are inside the PIF. They
   * wake the hardware up and load IPL3, the first 4KB of the cartridge. Then
   * they compute a checksum over it, which has to be the one that the
   * cartridge's security chip, the CIC, says; that is the lock that kept
   * unlicensed games out. IPL3 sizes the memory, copies the first megabyte
   * of the game into it, and jumps there.
   *
   * There are a few kinds of CIC, each with an IPL3 of its own, and what they
   * leave behind differs a little (rom.ts). Registers after IPL3: see n64brew,
   * "PIF-NUS".
   *
   * 電源を入れたときの処理を、ブートコードなしで済ませる（HLE: high-level
   * emulation。プログラムを動かす代わりに、その働きを直接まねる）。
   *
   * 実機の起動は 3 段階に分かれている。IPL1 と IPL2 は PIF の中にある。
   * ハードウェアを使える状態にし、カートリッジの先頭 4 KB にある IPL3 を
   * 読み込む。続いてそのチェックサムを計算する。これは、カートリッジの
   * セキュリティチップである CIC が返す値と一致しなければならない。ライセンスの
   * ないゲームは、この照合によって締め出されていた。IPL3 はメモリの容量を調べ、
   * ゲームの先頭 1 メガバイトをそこにコピーして、実行を移す。
   *
   * CIC には数種類あり、それぞれに専用の IPL3 がある。後に残す状態は少しずつ
   * 違う（rom.ts）。IPL3 が終わったときのレジスタについては、n64brew の
   * "PIF-NUS"を参照。
   */
  private hleBoot(warm = false): void {
    this.cpu.powerOn();
    this.bus.reset();
    const { cic, tv } = this.rom;
    // Two kinds of CIC want the header to give a wrong entry point.
    // 2 種類の CIC は、ヘッダのエントリポイントが実際とずれていることを前提にし
    // ている。
    const entry = (this.rom.entryPC - cic.displacement) >>> 0;
    // IPL3 itself runs from SP DMEM, and some code looks at it there. So the
    // header and the boot code have to be in it.
    // IPL3 自身は SP DMEM で動き、その内容を読むコードもある。そのため、ヘッダ
    // とブートコードをそこに置いておく。
    const { data } = this.rom;
    const rom = new DataView(data.buffer, data.byteOffset, data.byteLength);
    this.mem.copyIn(SPMEM_BASE, rom, 0, 0x1000);
    const entryPhys = entry & 0x1fffffff;
    const n = Math.min(0x100000, this.rom.data.length - 0x1000);
    this.mem.copyIn(entryPhys, rom, 0x1000, n);
    const is6105 = cic.name === "6105";
    if (is6105) this.leftovers6105(rom);
    // IPL3 leaves what it found out in low RDRAM, where libultra keeps it as
    // global variables. Games depend on them: every osPiStartDma adds osRomBase
    // to the cartridge address, so with a zero there each DMA reads open bus
    // and the game jumps into zeroed memory (SM64 does).
    // IPL3 は、調べた結果を RDRAM の低いアドレスに残す。libultra はそこを
    // グローバル変数として使う。ゲームはこの値に頼っている。osPiStartDma は
    // 毎回、カートリッジのアドレスに osRomBase を足す。これが 0 だと、どの DMA
    // もオープンバスを読むことになり、ゲームは 0 で埋まったメモリにジャンプして
    // しまう（SM64 がそうなる）。
    const global = (addr: number, v: number) => this.bus.write32(addr, v);
    global(0x300, tv.type); //          osTvType: 0 PAL, 1 NTSC, 2 MPAL
    global(0x304, 0); //                osRomType: 0 cart, 1 64DD
    global(0x308, 0xb0000000); //       osRomBase: PI dom1, uncached / PI ドメイン 1、キャッシュなし
    global(0x30c, warm ? 1 : 0); //     osResetType: 0 cold, 1 NMI / 0 は電源投入、1 は NMI
    global(0x310, is6105 ? 6105 : cic.seed); // osCicId
    global(0x314, 0); //                osVersion
    global(0x318, RDRAM_SIZE); //       osMemSize
    const c = this.cpu;
    // The general-purpose registers after IPL3, as far as games are known to
    // use them:
    // IPL3 が終わったときの汎用レジスタ。ゲームが使うことが知られているもの。
    const set = (r: number, hi: number, lo: number) => {
      c.gpr[2 * r] = lo;
      c.gpr[2 * r + 1] = hi;
    };
    set(11, -1, 0xa4000040 | 0); // t3: where IPL3 runs from, in DMEM / t3: DMEM 内の、IPL3 が動く場所
    set(19, 0, 0); //               s3: osRomType
    set(20, 0, tv.type); //         s4: TV type / s4: テレビの方式
    set(21, 0, warm ? 1 : 0); //    s5: reset type / s5: リセットの種類
    set(22, 0, cic.seed); //        s6: what the CIC said / s6: CIC が返した値
    set(23, 0, 0); //               s7: osVersion
    set(29, -1, 0xa4001ff0 | 0); // sp: boot stack in DMEM / sp: DMEM 内のブート用スタック
    // Status: CU0|CU1|FR (0x34000000), as IPL3 leaves it.
    // Status: CU0|CU1|FR（0x34000000）。IPL3 が残す値。
    c.cop0[12] = 0x34000000;
    // Cause.CE reads as 3 after the real boot code has run. krom's COP0Cause
    // test checks that.
    // 実際のブートコードが動いた後は、Cause.CE を読むと 3 になる。krom の
    // COP0Cause テストがこれを調べる。
    c.cop0[13] = 0x30000000;
    c.cop1.fr = true;
    c.pc = entry;
    c.nextPc = (c.pc + 4) >>> 0;
    c.jit?.revalidate();
    this.gameShark.run(this.cheats.cheats, false, true);
  }

  /**
   * The 6105's boot code hides a second lock. Copiers got around the first by
   * putting a 6102 and its boot code on their cartridges, so some games look
   * for traces that only this boot code leaves.
   *
   * While the CPU loads the game, the RSP runs a small program, which the
   * boot code has unscrambled with what the PIF left in IMEM. When the game
   * is there, it has its DMA write 24 blocks of 8 bytes to the middle of
   * RDRAM, 0xff0 bytes apart. They are pieces of the boot code itself.
   *
   * Banjo-Tooie reads two of them, at 0x2fb1f4 and 0x2fe1c0, and doesn't
   * complain if they are wrong. It calculates with them. Their bits, mixed,
   * become some of the flags that tell the game how far the player has got:
   * wrong ones, and the camera of the title screen never starts to move. And
   * 0xe955ccdd minus the first, taken as a float, is what it multiplies the
   * analog stick with: 0.0125, that is 1/80, or else nonsense.
   *
   * (Found by running the boot code of such a cartridge in this emulator and
   * comparing memory. Everything here comes from the player's own ROM.)
   *
   * 6105 のブートコードには、2 つ目のロックが隠されている。コピー品は、
   * カートリッジに 6102 とそのブートコードを載せて 1 つ目のロックをすり抜けた。
   * そこで一部のゲームは、このブートコードだけが残す痕跡を探す。
   *
   * CPU がゲームを読み込んでいる間、RSP は小さなプログラムを動かしている。
   * スクランブルされていたものを、PIF が IMEM に残した値を使ってブートコードが
   * 元に戻したものだ。ゲームの読み込みが終わると、このプログラムは DMA を使い、
   * 8 バイトのブロック 24 個を RDRAM の中ほどに 0xff0 バイト間隔で書き込む。
   * 中身はブートコード自身の断片になっている。
   *
   * 「バンジョーとカズーイの大冒険 2」は、そのうち 0x2fb1f4 と 0x2fe1c0 の 2 つ
   * を読む。値が違っていても、エラーは出さない。計算に使うだけだ。2 つの値の
   * ビットを混ぜたものが、ゲームの進み具合を示すフラグの一部になる。値が違う
   * と、タイトル画面のカメラがいつまでも動き出さない。また、0xe955ccdd から 1
   * つ目の値を引いて float と見なした数が、スティックの値に掛ける係数になる。正
   * しければ 0.0125、つまり 1/80 で、そうでなければでたらめな数になる。
   *
   * （この種類のカートリッジのブートコードをこのエミュレーターで実行し、メモリ
   * を比べて突き止めた。ここで使うデータは、すべてプレイヤー自身の ROM から
   * 取っている。）
   */
  private leftovers6105(rom: DataView): void {
    const { mem, bus } = this;
    // Its second half runs from RDRAM, because it wipes SP memory. The game
    // puts its exception vectors over most of that, but not all.
    // ブートコードの後半は、SP のメモリを消去するので、RDRAM で動く。RDRAM 上の
    // その領域は、後で大部分がゲームの例外ベクタで上書きされるが、残る部分も
    // ある。
    mem.copyIn(0x4, rom, 0x554, 0x888 - 0x554);
    bus.write32(0x3f0, RDRAM_SIZE); // how the first half tells the second / 前半が後半に渡す情報
    for (let i = 0; i < 24; i++) mem.copyIn(0x2fb1f0 + i * 0xff0, rom, 0x738 + i * 8, 8);
    // Wiped, with an address that was at hand.
    // 消去する。使われる値は、そのとき手元にあったアドレス。
    mem.u32.fill(0xa4002000, SPMEM_BASE >> 2, (SPMEM_BASE + 0x2000) >> 2);
    bus.rsp.imemDirty = true;
    // The RSP took this to know when the game was loaded, and kept it.
    // RSP はゲームの読み込みが終わったことを知るためにこれを取得し、そのまま
    // 持ち続ける。
    bus.rsp.semaphore = 1;
  }

  /**
   * Fast mode: allow leaving out up to this many pictures in a row, 0 for
   * none. The game runs at the same speed and sounds the same, but moves
   * less smoothly. Not exact, so never use it for a movie.
   *
   * 高速モード。描かずに済ませてよい絵の数を、連続で最大いくつまでと指定する。0
   * なら省かない。ゲームの速さも音も変わらないが、動きの滑らかさは落ちる。正確
   * ではないので、ムービーには決して使わないこと。
   */
  skipPictures(max: number): void {
    this.bus.rdp.maySkip = max;
  }

  frameCount(): number {
    return this.frame;
  }

  /** Fields per second: 60 or 50, not exactly, and up to the game.
   *  1 秒あたりのフィールド数。60 か 50 だが、ぴったりではなく、ゲームの設定で
   *  決まる。 */
  nominalFps(): number {
    return CPU_HZ / this.bus.cyclesPerFrame;
  }

  runFrame(): void {
    this.frame++;
    this.cpu.jit?.beginFrame();
    this.bus.runField(this.cpu);
    this.scanout();
    const { cheats } = this.cheats;
    if (cheats.length === 0) return;
    const { pads } = this;
    const button = ((pads[0] | pads[1] | pads[2] | pads[3]) & N64Button.GameShark) !== 0;
    this.gameShark.run(cheats, button, false);
  }

  /** Present the frame that just ended. Doing it in one go ignores
   *  registers changed while the beam moves, which games rarely do.
   *  終わったばかりのフレームを映像にする。一度にまとめて処理するので、電子
   *  ビームの走査中に変えられたレジスタは反映されない。ただし、そうするゲームは
   *  ほとんどない。 */
  private scanout(): void {
    this.pictureSkipped = this.bus.rdp.shownIsUndrawn();
    this.countPicture();
    if (this.pictureSkipped) return;
    const { times } = this.bus;
    const start = times.now();
    this.video.scan(this.bus.vi, this.bus.field);
    times.video += times.now() - start;
  }

  /**
   * How many pictures per second does the game make? The console shows 60, but
   * hardly any game has a new one that often: Ocarina of Time makes 20. A game
   * draws the next picture somewhere else in memory and then points the VI
   * there, so a new address means a new picture.
   *
   * With interlacing, the address goes back and forth by one line, since each
   * field shows every other line of the same picture. That doesn't count. Games
   * that always draw into the image being shown can't be counted this way.
   *
   * ゲームが毎秒何枚の画像を作っているかを数える。本体は毎秒 60 回表示するが、毎
   * 回新しい画像を用意するゲームはほとんどない。「時のオカリナ」では毎秒 20 枚。
   * ゲームは、次の画像をメモリの別の場所に描いてから、VI の表示先をそこに切り替え
   * る。そのため、アドレスが変われば新しい画像ということになる。
   *
   * インターレースでは、フィールドごとに同じ画像を 1 ラインおきに表示するので、
   * アドレスが 1 ライン分だけ行き来する。これは数えない。表示中のイメージにいつも
   * 直接描くゲームは、この方法では数えられない。
   */
  private countPicture(): void {
    const { vi } = this.bus;
    const origin = vi[VI_ORIGIN] & 0xffffff;
    const line = (vi[VI_WIDTH] & 0xfff) * ((vi[VI_STATUS] & 3) === 3 ? 4 : 2);
    if (Math.abs(origin - this.shownAt) <= 2 * line) return;
    this.shownAt = origin;
    this.pictures++;
    if (this.pictureSkipped) this.leftOut++;
  }

  set stopwatch(clock: (() => number) | null) {
    this.bus.times.clock = clock;
  }

  meters(): Meters {
    const { rsp, rdp, video, compiled, compiling, longest } = this.bus.times;
    return { pictures: this.pictures, leftOut: this.leftOut, rsp, rdp, video, compiled, compiling, longest };
  }

  /** The reset button. On the console, an NMI starts the boot code again; here
   *  hleBoot() does its work. RDRAM keeps its contents, as it does on the
   *  console.
   *  リセットボタン。実機では NMI がブートコードをもう一度動かす。ここでは
   *  hleBoot()が代わりをする。RDRAM の内容は、実機と同じく残る。 */
  reset(): void {
    this.hleBoot(true);
  }

  setButtons(player: number, buttons: number): void {
    this.pads[player & 3] = buttons >>> 0;
  }

  getButtons(player: number): number {
    return this.pads[player & 3];
  }

  buttonTable(): Readonly<Record<string, number>> {
    return N64Button;
  }

  /**
   * Side-effect-free read of RAM, SP memory and the ROM. KSEG0/KSEG1 virtual
   * addresses are accepted and stripped (plugins type 0x8011A5D9 straight
   * from a GameShark list); anything below 0x80000000 is treated as physical.
   * Hardware registers read as 0 here, as for some of them, reading is an
   * order: it takes the RSP's semaphore, for example.
   *
   * RAM、SP のメモリ、ROM を副作用なしで読む。KSEG0 と KSEG1 の仮想アドレスも
   * 受け付け、上位ビットを取り除く（プラグインでは、GameShark のコード表にある
   * 0x8011A5D9 のようなアドレスをそのまま使える）。0x80000000 より小さい値は
   * 物理アドレスとして扱う。ハードウェアのレジスタは、ここでは 0 になる。読む
   * こと自体が命令になっているものがあるためで、たとえば RSP のセマフォは読むと
   * 取得される。
   */
  peek(addr: number): number {
    let phys = addr >>> 0;
    if (phys >= 0x80000000 && phys < 0xc0000000) phys &= 0x1fffffff;
    if (phys < RDRAM_SIZE) return this.mem.u8[phys ^ 3];
    if (phys >= 0x04000000 && phys < 0x04002000) return this.mem.u8[(SPMEM_BASE + (phys & 0x1fff)) ^ 3];
    return phys >= 0x10000000 ? (this.rom.data[phys - 0x10000000] ?? 0) : 0;
  }

  /** Writes by plugins and cheats. They only reach RDRAM.
   *  プラグインとチートによる書き込み。届くのは RDRAM だけ。 */
  pokeRam(addr: number, value: number): void {
    let phys = addr >>> 0;
    if (phys >= 0x80000000 && phys < 0xc0000000) phys &= 0x1fffffff;
    if (phys < RDRAM_SIZE) this.bus.write8(phys, value);
  }

  gfxView(): null {
    return null;
  }

  setSampleRate(hz: number): void {
    this.sampleRate = hz;
  }

  readonly stereo = true;

  /**
   * The sound since the last call, at the host's sample rate: left, right,
   * left, right. Games choose their own rate, commonly 22 to 44 kHz, so
   * samples are interpolated.
   *
   * 前回の呼び出しから後の音を、ホストのサンプリング周波数で返す。並びは左、
   * 右、左、右。ゲームは自分でサンプリング周波数を選び、普通は 22〜44 kHz
   * なので、サンプルの間を補間する。
   */
  drainSamples(out: Float32Array): number {
    const { ai } = this.bus;
    ai.silence(this.bus.cycles);
    const { samples } = ai;
    const last = (ai.count >> 1) - 1;
    if (last < 1) return 0;
    const step = ai.hz / this.sampleRate;
    let n = 0;
    let pos = this.resamplePos;
    for (; pos < last && n + 1 < out.length; pos += step) {
      const i = Math.floor(pos);
      const f = pos - i;
      out[n++] = samples[2 * i] + (samples[2 * i + 2] - samples[2 * i]) * f;
      out[n++] = samples[2 * i + 1] + (samples[2 * i + 3] - samples[2 * i + 1]) * f;
    }
    this.resamplePos = Math.max(0, pos - last);
    // Keep the last pair, to interpolate from it to the next one.
    // 最後の 1 組を残しておく。次の組との間を補間するため。
    samples[0] = samples[2 * last];
    samples[1] = samples[2 * last + 1];
    ai.count = 2;
    return n;
  }

  get hardwareText(): string {
    return describeHardware(this.hardware);
  }

  /**
   * What must be kept when the console is switched off: the cartridge's save
   * memory, and once a game has used one, the four Controller Paks behind it.
   * (Not before, because most games don't, and because saves from before
   * there were paks here have to stay valid.)
   *
   * 本体の電源を切っても残さなければならないもの。カートリッジのセーブ用メモリ
   * と、ゲームが一度でもコントローラパックを使っていれば、その後ろに 4 個分の
   * コントローラパック。（使うまで含めないのは、ほとんどのゲームが使わないため
   * と、パックに対応する前のセーブデータを有効なままにするため。）
   */
  batteryRam(): Uint8Array | null {
    const { saves, pif } = this.bus;
    const n = pif.paksUsed ? saves.length : saves.length - 4 * PAK_BYTES;
    return n > 0 ? saves.subarray(0, n) : null;
  }

  loadBattery(saved: Uint8Array): void {
    const { saves, pif } = this.bus;
    const paks = saved.length === saves.length;
    if (!paks && saved.length !== saves.length - 4 * PAK_BYTES) return;
    saves.set(saved);
    pif.paksUsed = paks;
  }

  /** Has the game saved since the last call?
   *  前回の呼び出しから後に、ゲームがセーブしたか。 */
  hasSaved(): boolean {
    const { cart, pif } = this.bus;
    const saved = cart.dirty || pif.dirty;
    cart.dirty = pif.dirty = false;
    return saved;
  }

  /** Which controllers are shaking, a bit each.
   *  振動しているコントローラー。1 台につき 1 ビット。 */
  get rumble(): number {
    return this.bus.pif.rumble;
  }

  parseCheatInput(input: string, label?: string): Cheat {
    return parseN64Cheat(input, label);
  }

  statusText(): string {
    return `${this.rom.gameCode} v1.${this.rom.version} (${this.rom.byteOrder}) ${this.screenWidth}x${this.screenHeight}`;
  }

  saveState(): Uint8Array {
    const w = new StateWriter();
    writeEnvelope(w);
    w.u32(N64_STATE_FORMAT);
    const hardware = new TextEncoder().encode(this.hardwareText);
    w.u32(hardware.length);
    w.bytes(hardware);
    w.u32(this.frame);
    for (let i = 0; i < 4; i++) w.u32(this.pads[i]);
    w.bytes(this.mem.u8.subarray(0, RDRAM_SIZE));
    this.cpu.saveState(w);
    this.bus.saveState(w);
    this.cheats.saveState(w);
    return w.finish();
  }

  loadState(data: Uint8Array): void {
    const r = new StateReader(data);
    readEnvelope(r);
    if (r.u32() !== N64_STATE_FORMAT) {
      throw new Error("this N64 savestate was made by a different version of the emulator");
    }
    // Its size depends on the save memory, and the game has already looked at
    // what there is.
    // ステートの大きさはセーブ用メモリによって変わる。それに、ゲームは何が
    // 載っているかをすでに調べ終えている。
    const hardware = new Uint8Array(r.u32());
    r.bytes(hardware);
    const other = new TextDecoder().decode(hardware);
    if (other !== this.hardwareText) {
      throw new Error(`this savestate is from a console with other save hardware (${other})`);
    }
    this.frame = r.u32();
    for (let i = 0; i < 4; i++) this.pads[i] = r.u32();
    r.bytes(this.mem.u8.subarray(0, RDRAM_SIZE));
    this.cpu.loadState(r);
    this.bus.loadState(r);
    this.cheats.loadState(r);
    r.expectEnd();
    this.video.reset();
    this.scanout(); // make the picture again, from the loaded VI registers
                    // 読み込んだ VI レジスタから映像を作り直す
  }
}
