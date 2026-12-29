/**
 * Memory cards and the clock (src/cores/gamecube/hw/{exi,card,settings}.ts),
 * spoken to in the way Nintendo's library does it, and the files on a card
 * (card-files.ts). That games accept all of this was tried with Melee, here
 * and in Dolphin, each with cards that the other had written.
 *
 * ゲームキューブのメモリーカードと時計
 * （src/cores/gamecube/hw/{exi,card,settings}.ts）を、任天堂のライブラリと同じ
 * 手順で操作するテスト。カード上のファイル（card-files.ts）も調べる。実際の
 * ゲームがこれを受け付けることは、「大乱闘スマッシュブラザーズ DX」（Melee）で
 * 確かめた。このエミュレーターと Dolphin のそれぞれで、相手側が書き込んだカード
 * を使って試している。
 */

import { describe, expect, it } from "vitest";
import { cardId, files, isCard, isGci, newCard, putFile, takeFile } from "../src/cores/gamecube/card-files";
import { Disc } from "../src/cores/gamecube/disc";
import { GameCube } from "../src/cores/gamecube/gamecube";
import { SECTOR } from "../src/cores/gamecube/hw/card";
import { CLOCK } from "../src/cores/gamecube/hw/machine";
import { fileName, withImport } from "../src/web/gamecube/card-import";

const ID = Uint8Array.from({ length: 12 }, (_, i) => 200 + 7 * i); // wraps around / 255 を超えると折り返す
const TIME = 800_000_000; // seconds since 2000 / 2000 年からの秒数
const SMALL = 0x80000; // bytes: the smallest card there is, with 59 blocks
                       // バイト数。最小のカードで、59 ブロックある
const blank = (): Uint8Array => newCard(SMALL, ID, TIME);

/** A save with a recognizable pattern. / 見分けのつくパターンを入れたセーブデータ。 */
function gci(name: string, blocks: number, seed: number): Uint8Array {
  const out = new Uint8Array(64 + blocks * SECTOR);
  out.set([..."TEST01"].map((c) => c.charCodeAt(0)));
  out.set([...name].map((c) => c.charCodeAt(0)), 8);
  new DataView(out.buffer).setUint32(0x28, TIME);
  new DataView(out.buffer).setUint16(0x38, blocks);
  for (let i = 64; i < out.length; i++) out[i] = seed + i * 7 + (i >> 8);
  return out;
}
/** Without the number of the first block, which depends on the card.
 *  先頭ブロックの番号を除いた中身。この番号はカードによって変わる。 */
const content = (file: Uint8Array): number[] => [...file.slice(0, 0x36), ...file.slice(0x38)];

/** The beginning of a disc with nothing on it. / 何も入っていないディスクの先頭部分。 */
const HEAD = new Uint8Array(0x1000);
new DataView(HEAD.buffer).setUint32(0x1c, 0xc2339f3d);
const LOOP = 0x80004000;

/** Does what a program does that talks to a channel's device: it uses the
 *  channel's registers (hw/exi.ts), which reg() and set() count from 0 on.
 *  プログラムがチャンネルの先にある機器とやり取りするときと同じことをする。使う
 *  のはチャンネルのレジスタ（hw/exi.ts）で、reg()と set()では 0 から数える。 */
class Line {
  readonly gc = new GameCube(new Disc((at, n) => HEAD.slice(at, at + n)));
  private readonly base: number;
  constructor(channel: number, private readonly device: number) {
    this.base = 0xcc006800 + 20 * channel;
    // The processor has nothing to do meanwhile.
    // その間、プロセッサにはすることがない。
    this.gc.mem.writePhysical(LOOP & 0x1ffffff, 0x48000000); // b .
    this.gc.cpu.pc = LOOP;
    this.gc.cpu.idleJumps = new Set([LOOP]);
  }
  reg(i: number): number {
    return this.gc.read(this.base + 4 * i, 4) >>> 0;
  }
  set(i: number, v: number): void {
    this.gc.write(this.base + 4 * i, 4, v);
  }
  /** Select it, or nobody; interrupts of the device are allowed.
   *  機器を選択する。false なら何も選択しない。機器からの割り込みは許可して
   *  おく。 */
  select(on: boolean): void {
    this.set(0, (on ? 0x80 << this.device : 0) | 0x40 | 1);
  }
  /** Send bytes, one at a time. / 1 バイトずつ送る。 */
  put(...bytes: number[]): void {
    for (const b of bytes) {
      this.set(4, b << 24);
      this.set(3, 1 | (1 << 2));
    }
  }
  /** Read up to 4 bytes. / 4 バイトまで読む。 */
  get(count: number): number {
    this.set(3, 1 | ((count - 1) << 4));
    return this.reg(4) >>> (32 - 8 * count);
  }
  /** Start to send or read many bytes, from RAM or into it.
   *  多数のバイトの転送を始める。RAM から送るか、RAM へ読み込む。 */
  dma(write: boolean, at: number, count: number): void {
    this.set(1, at);
    this.set(2, count);
    this.set(3, 3 | (write ? 1 << 2 : 0));
  }
  /** A command from beginning to end. / コマンドを 1 つ、最初から最後まで送る。 */
  say(...bytes: number[]): void {
    this.select(true);
    this.put(...bytes);
    this.select(false);
  }
  /** The same, for a command that is answered with `count` bytes.
   *  同じく、`count` バイトの応答があるコマンド。 */
  ask(count: number, ...bytes: number[]): number {
    this.select(true);
    this.put(...bytes);
    const v = this.get(count);
    this.select(false);
    return v;
  }
  /** Has the device raised its interrupt? Takes it back.
   *  機器が割り込みを要求したか。確認したら取り下げる。 */
  asked(): boolean {
    const on = (this.reg(0) & 2) !== 0;
    this.set(0, this.reg(0) | 2);
    return on;
  }
}
/** The parts of an address, as the library sends them.
 *  アドレスを分割したもの。ライブラリが送るときの形。 */
const parts = (at: number): number[] => [(at >> 17) & 0x7f, (at >> 9) & 0xff, (at >> 7) & 3, at & 0x7f];

describe("memory card", () => {
  function withCard(slot: 0 | 1 = 0): { line: Line; card: Uint8Array } {
    const line = new Line(slot, 0);
    const card = blank();
    line.gc.exi.insert(slot, card);
    return { line, card };
  }

  it("is there, or isn't", () => {
    for (const slot of [0, 1] as const) {
      const { line } = withCard(slot);
      expect(line.reg(0) & 0x1000).toBe(0x1000);
      expect(new Line(1 - slot, 0).reg(0) & 0x1000).toBe(0);
      expect(line.ask(4, 0, 0)).toBe(4); // megabits / メガビット
      expect(line.ask(1, 0x83, 0)).toBe(0x41); // ready, unlocked / 準備完了、ロックなし
    }
    expect(new Line(0, 0).ask(4, 0, 0)).toBe(0xffffffff);
  });

  it("is read, erased and programmed, and says when it's done", () => {
    const { line, card } = withCard(1);
    const { gc } = line;
    const at = 0x24000 + 0x380;
    const page = Uint8Array.from({ length: 128 }, (_, i) => 3 * i + 1);
    gc.mem.store(0x5000, page);
    line.say(0x81, 1);

    /** Until the work is done, it's busy; then it says so once.
     *  作業が終わるまではビジー。終わると、それを 1 回だけ知らせる。 */
    const finish = (): void => {
      expect(line.ask(1, 0x83, 0)).toBe(0xc0);
      expect(line.asked()).toBe(false);
      gc.run(CLOCK / 200);
      expect(line.asked()).toBe(true);
      expect(line.asked()).toBe(false);
      expect(line.ask(1, 0x83, 0)).toBe(0x41);
    };
    const program = (): void => {
      line.select(true);
      line.put(0xf2, ...parts(at));
      line.dma(true, 0x5000, 128);
      gc.run(CLOCK / 1000);
      line.select(false);
      finish();
    };
    program();
    expect([...card.subarray(at, at + 128)]).toEqual([...page]);
    // Without erasing, bits only go from 1 to 0.
    // 消去しないと、ビットは 1 から 0 にしか変わらない。
    gc.mem.store(0x5000, new Uint8Array(128).fill(0x0f));
    program();
    expect([...card.subarray(at, at + 128)]).toEqual([...page].map((b) => b & 0x0f));

    // Read it back like the library, 512 bytes at a time.
    // ライブラリと同じように、512 バイトずつ読み戻す。
    line.select(true);
    line.put(0x52, ...parts(at & -512), 0, 0, 0, 0);
    line.dma(false, 0x6000, 512);
    expect(line.reg(3) & 1).toBe(1); // it's under way / 転送中
    gc.run(CLOCK / 100);
    expect(line.reg(3) & 1).toBe(0);
    line.select(false);
    expect([...gc.mem.load(0x6000, 512)]).toEqual([...card.subarray(at & -512, (at & -512) + 512)]);

    card.fill(0x55, 0x22000, 0x28000);
    const { changes } = gc.exi.cards[1]!;
    line.say(0xf1, ...parts(0x24000).slice(0, 2));
    finish();
    expect(gc.exi.cards[1]!.changes).toBe(changes + 1);
    expect(card.subarray(0x24000, 0x26000).every((b) => b === 0xff)).toBe(true);
    expect(card[0x23fff] === 0x55 && card[0x26000] === 0x55).toBe(true);
  });

  it("two cards and the clock don't disturb each other", () => {
    const a = new Line(0, 0);
    const { gc } = a;
    const cards = [blank(), blank()] as const;
    gc.exi.insert(0, cards[0]);
    gc.exi.insert(1, cards[1]);
    const send = (slot: number, reg: number, v: number): void => gc.write(0xcc006800 + 20 * slot + 4 * reg, 4, v);
    gc.mem.store(0x5000, new Uint8Array(128).fill(1));
    gc.mem.store(0x5080, new Uint8Array(128).fill(2));
    for (const slot of [0, 1]) {
      send(slot, 0, 0x80 | (slot ? 0 : 0x40)); // one is much slower / 片方はずっと遅い
      for (const b of [0xf2, ...parts(0x10000)]) {
        send(slot, 4, b << 24);
        send(slot, 3, 5);
      }
      send(slot, 1, 0x5000 + 128 * slot);
      send(slot, 2, 128);
      send(slot, 3, 7);
    }
    const busy = (slot: number): boolean => (gc.read(0xcc006800 + 20 * slot + 12, 4) & 1) !== 0;
    expect([busy(0), busy(1)]).toEqual([true, true]);
    gc.run(CLOCK / 2000);
    expect([busy(0), busy(1)]).toEqual([false, true]);
    gc.run(CLOCK / 500);
    expect([busy(0), busy(1)]).toEqual([false, false]);
    send(0, 0, 0x100); // from the card to the clock, without a pause
                       // カードから時計へ、間を置かずに切り替える
    send(1, 0, 0);
    expect(cards.map((c) => c[0x10000])).toEqual([1, 2]);
  });
});

describe("settings", () => {
  it("the clock runs, and memory remembers", () => {
    const line = new Line(0, 1);
    const { gc } = line;
    gc.exi.settings.time = TIME;
    expect(line.ask(4, 0x20, 0, 0, 0)).toBe(TIME);
    gc.run(CLOCK * 2.5);
    expect(line.ask(4, 0x20, 0, 0, 0)).toBe(TIME + 2);
    const command = (offset: number): number[] => {
      const v = 0x20000100 + (offset << 6);
      return [(v >>> 24) & 255, (v >> 16) & 255, (v >> 8) & 255, v & 255];
    };
    const { changes } = gc.exi.settings;
    const [first, ...rest] = command(0x10);
    line.say(first | 0x80, ...rest, 1, 2, 3);
    expect(line.ask(4, ...command(0x10))).toBe(0x0102032c); // the last one was there before
                                                            // 最後のバイトは前からあった値
    expect(gc.exi.settings.changes).toBe(changes + 3);
  });

  // SRAM has 12 bytes for each slot, from 0x14 on, and a checksum from 0x3a on.
  // SRAM には、スロットごとに 12 バイトの領域が 0x14 から、チェックサムが 0x3a
  // からある。
  it("knows which card is in which slot", () => {
    const { gc } = new Line(0, 1);
    gc.exi.insert(1, blank());
    const { sram } = gc.exi.settings;
    expect([...sram.subarray(0x20, 0x2c)]).toEqual([...ID]);
    expect((sram[0x3b] + ID.reduce((a, b) => a + b, 0)) & 255).toBe(255);
    expect([...sram.subarray(0x14, 0x20)]).toEqual(Array(12).fill(0));
    expect(sram[0x3a]).toBe(255);
  });
});

describe("files on a card", () => {
  it("a new card is formatted and says who it is", () => {
    for (let bytes = SMALL; bytes <= 0x1000000; bytes *= 2) {
      const card = newCard(bytes, ID, TIME);
      expect(isCard(card)).toBe(true);
      expect(files(card)).toEqual([]);
      expect([...cardId(card)]).toEqual([...ID]);
    }
    expect(() => newCard(SMALL + SECTOR, ID, TIME)).toThrow();
    expect(isCard(new Uint8Array(SMALL).fill(0xff))).toBe(false);
  });

  it("files come back as they were put", () => {
    const card = blank();
    const [a, b] = [gci("first", 3, 1), gci("second", 20, 2)];
    expect(putFile(card, a)).toEqual({ index: 0, game: "TEST01", name: "first", blocks: 3, time: TIME });
    putFile(card, b);
    // The first one again, longer: its blocks aren't next to each other now.
    // 1 つ目をもう一度、前より長くして書く。使うブロックはもう連続していない。
    const c = gci("first", 9, 3);
    expect(putFile(card, c).index).toBe(0);
    expect(files(card).map((f) => f.name)).toEqual(["first", "second"]);
    expect(content(takeFile(card, 0))).toEqual(content(c));
    expect(content(takeFile(card, 1))).toEqual(content(b));
    expect(isGci(takeFile(card, 0)) && isCard(card)).toBe(true);
  });

  it("one that doesn't fit changes nothing", () => {
    const card = blank(); // has 59 blocks for files / ファイル用に 59 ブロックある
    putFile(card, gci("big", 50, 1));
    const before = card.slice();
    expect(() => putFile(card, gci("other", 10, 2))).toThrow(/space/);
    expect(card).toEqual(before);
    putFile(card, gci("other", 9, 2));
    putFile(card, gci("big", 50, 3)); // it may take the place of the old one / 古いファイルの場所を使ってよい
    expect(files(card).length).toBe(2);
  });

  it("the power may fail while a copy is written", () => {
    const card = blank();
    putFile(card, gci("save", 2, 1));
    for (const block of [1, 2]) {
      const damaged = card.slice();
      damaged.fill(0xff, block * SECTOR + 100, (block + 1) * SECTOR);
      expect(files(damaged).map((f) => f.name)).toEqual(["save"]);
    }
    const both = card.slice().fill(0x12, SECTOR, 3 * SECTOR);
    expect(isCard(both)).toBe(false);
    expect(() => files(both)).toThrow(/damaged/);
  });

  it("the newer copy counts, even when the numbers wrap around", () => {
    // Give a copy of the directory another number, and new checksums.
    // ディレクトリの一方のコピーに別の番号を付け、チェックサムも計算し直す。
    const number = (card: Uint8Array, copy: number, n: number): void => {
      const view = new DataView(card.buffer, (1 + copy) * SECTOR, SECTOR);
      view.setInt16(0x1ffa, n);
      let [sum, inverse] = [0, 0];
      for (let i = 0; i < 0x1ffc; i += 2) {
        sum += view.getUint16(i);
        inverse += 0xffff - view.getUint16(i);
      }
      view.setUint16(0x1ffc, (sum & 0xffff) === 0xffff ? 0 : sum);
      view.setUint16(0x1ffe, (inverse & 0xffff) === 0xffff ? 0 : inverse);
    };
    const before = blank();
    const card = before.slice();
    putFile(card, gci("save", 1, 1));
    // The first copy is without the file, the second with it.
    // 1 つ目のコピーにはファイルがなく、2 つ目にはある。
    card.set(before.subarray(SECTOR, 2 * SECTOR), SECTOR);
    for (const [first, second, count] of [[1, 2, 1], [2, 1, 0], [32767, -32768, 1], [-32768, 32767, 0], [-1, 0, 1]]) {
      number(card, 0, first);
      number(card, 1, second);
      expect(files(card).length, `${first}, ${second}`).toBe(count);
    }
  });

  it("other files aren't mistaken for cards or saves", () => {
    expect(isGci(new Uint8Array(64 + SECTOR).fill(0xff))).toBe(false);
    expect(isGci(gci("x", 2, 1).subarray(0, 64 + SECTOR))).toBe(false);
    expect(() => putFile(blank(), new Uint8Array(100))).toThrow();
  });
});

describe("importing", () => {
  const card = blank();
  putFile(card, gci("mine", 2, 1));

  it("adds a save, or replaces it, on a copy", () => {
    const before = card.slice();
    const added = withImport(card, gci("new", 3, 2), "TEST01");
    expect(files(added.card).map(fileName)).toEqual(["01-TEST-mine.gci", "01-TEST-new.gci"]);
    expect(added.text).toMatch(/"new" is added/);
    expect(withImport(card, gci("mine", 5, 2), "TEST01").text).toMatch(/takes the place/);
    expect(card).toEqual(before);
  });

  it("takes a whole card, and says what is lost", () => {
    const other = newCard(0x200000, ID, TIME);
    const { card: now, text } = withImport(card, other, "TEST01");
    expect(now).toBe(other);
    expect(text).toMatch(/0 saves of this game.*with 1 save\./);
  });

  it("refuses what is of no use", () => {
    expect(() => withImport(card, new Uint8Array(1000), "TEST01")).toThrow(/neither/);
    expect(() => withImport(card, gci("new", 3, 2), "GALE01")).toThrow(/another game \(TEST01\)/);
    expect(() => withImport(card, gci("new", 58, 2), "TEST01")).toThrow(/space/);
  });
});
