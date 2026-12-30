/**
 * The host decides which console's save memory goes to storage. Movies start
 * from power-on with empty save memory, which must never replace the
 * player's. It also decides when plugins may look at the game. Everything
 * around the host (screen, sound, database) is faked.
 *
 * どの本体のセーブメモリを保存するかは、ホストが決める。ムービーは電源投入から
 * 始まり、そのときのセーブメモリは空なので、プレイヤーのセーブを上書きしてはい
 * けない。プラグインがいつゲームの状態を見てよいかも、ホストが決める。ホストの
 * まわりのもの（画面、音、データベース）はすべて偽物を使う。
 */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { makeRom } from "./gameboy_helpers";

const stored = new Map<string, Uint8Array>();
const states = new Map<string, Uint8Array>();
const settings = new Map<string, unknown>();

vi.mock("../src/web/storage", () => ({
  GBA_BIOS: "gbaBios",
  // Test cartridges carry a number in a byte that is never used.
  // テスト用のカートリッジには、使われることのないバイトに番号を入れてある。
  sha256Hex: async (rom: Uint8Array) => (rom[100] ? `hash${rom[100]}` : "hash"),
  Storage: {
    loadSetting: async (name: string) => settings.get(name),
    saveSetting: async (name: string, value: unknown) => void settings.set(name, value),
    loadBattery: async (hash: string) => stored.get(hash),
    saveBattery: async (hash: string, ram: Uint8Array) => void stored.set(hash, ram.slice()),
    loadState: async (hash: string, slot: number) => states.get(`${hash}:${slot}`),
    saveState: async (hash: string, slot: number, s: Uint8Array) => void states.set(`${hash}:${slot}`, s),
  },
}));
const sound = { running: false, gaps: 0 };
vi.mock("../src/web/audio", () => ({
  AudioPlayer: class {
    ready = false;
    get running(): boolean {
      return sound.running;
    }
    get gaps(): number {
      return sound.gaps;
    }
    bufferedSeconds = (): number => 0.06;
    push(): void {}
    async init(): Promise<void> {}
    flush(): void {}
  },
}));
const screen = { onPresent: () => {} };
vi.mock("../src/web/video", () => ({
  cropRows: () => 8,
  Video: class {
    filter = "off";
    lcdGap = 0;
    foreignSize = [0, 0];
    overscan = true;
    setOverscan(): void {}
    pictureBox = () => ({ left: 0, top: 0, width: 512, height: 448, crop: 8 });
    configure(): void {}
    createForeign = () => ({ remove() {} });
    showForeign(): void {}
    present(): void {
      screen.onPresent();
    }
    setFilter(filter: string): void {
      this.filter = filter;
    }
  },
}));

const { EmuHost } = await import("../src/web/emu-host");
const { Movie } = await import("../src/cores/shared/movie");
const { createPluginApi } = await import("../src/web/plugins/api");
const { N64Server } = await import("../src/web/n64-server");
const { RemoteGameCube } = await import("../src/web/gamecube/remote-gamecube");
type GameBoy = import("../src/cores/gameboy/gameboy").GameBoy;
type N64 = import("../src/cores/n64/n64").N64;
type Gba = import("../src/cores/gba/gba").Gba;

/** A cartridge with 8KB of battery RAM whose program is an endless loop.
 *  バッテリーバックアップ付き RAM が 8KB あり、プログラムは無限ループだけの
 *  カートリッジ。 */
function batteryRom(number = 0): Uint8Array {
  const rom = new Uint8Array(16 + 16384 + 8192);
  rom.set([0x4e, 0x45, 0x53, 0x1a, 1, 1, 0x02]);
  rom.set([0x4c, 0x00, 0x80], 16); // $8000: JMP $8000
  for (let v = 0x3ffa; v < 0x4000; v += 2) rom.set([0x00, 0x80], 16 + v);
  rom[100] = number;
  return rom;
}

let hide: () => void;
let refresh: (timeMs: number) => void;

beforeEach(() => {
  vi.useFakeTimers();
  stored.clear();
  states.clear();
  settings.clear();
  const document = { hidden: false, addEventListener: (_: string, f: () => void) => (hide = f) };
  vi.stubGlobal("document", document);
  vi.stubGlobal("location", { search: "" });
  vi.stubGlobal("requestAnimationFrame", (f: typeof refresh) => ((refresh = f), 1));
  sound.running = false;
  screen.onPresent = () => {};
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function playing(): Promise<InstanceType<typeof EmuHost>> {
  const input = { setSystem() {}, poll: () => 0, pollMore: () => 0, pollGamepads() {} };
  const host = new EmuHost({} as HTMLCanvasElement, input as never);
  await host.loadRom(batteryRom(), "game.nes");
  return host;
}
const first = (): number | undefined => stored.get("hash")?.[0];

it("stores what the game saves, every few seconds", async () => {
  stored.set("hash", new Uint8Array(8192).fill(7));
  const host = await playing();
  expect(host.machine!.batteryRam()![0]).toBe(7);
  host.machine!.batteryRam()![0] = 8;
  await vi.advanceTimersByTimeAsync(6000);
  expect(first()).toBe(8);
});

it.each(["recording", "playing"])("%s a movie leaves the stored save alone", async (mode) => {
  stored.set("hash", new Uint8Array(8192).fill(7));
  const host = await playing();
  host.rememberSession = true; // the phone's automatic snapshot / スマートフォンでの自動スナップショット
  host.machine!.batteryRam()![0] = 9; // saved in the game just before / 直前にゲームがセーブした内容
  if (mode === "recording") host.startRecording();
  else host.playMovie(new Movie());
  expect(host.machine!.batteryRam()![0]).toBe(0);
  await vi.advanceTimersByTimeAsync(6000);
  expect(first()).toBe(9); // that one still counts / これはまだ有効
  expect(host.savesKept).toBe(false);

  // Nor afterwards: the console still started without the player's save.
  // ムービーのあとも同じ。本体は、プレイヤーのセーブがない状態で始まったままに
  // なっている。
  host.stopMovie();
  await vi.advanceTimersByTimeAsync(6000);
  (document as unknown as { hidden: boolean }).hidden = true;
  hide();
  await vi.advanceTimersByTimeAsync(100);
  host.startRecording(); // a second movie in a row / 続けて 2 本目のムービー
  await vi.advanceTimersByTimeAsync(6000);
  expect(first()).toBe(9);
  expect(states.has("hash:0")).toBe(false); // continuing from it would bring the empty save back
                                            // ここから再開すると、空のセーブが戻ってしまう

  await host.loadRom(batteryRom(), "game.nes");
  expect(host.savesKept).toBe(true);
  expect(host.machine!.batteryRam()![0]).toBe(9);
});

it("opening another game doesn't lose what was just saved", async () => {
  const host = await playing();
  host.machine!.batteryRam()![0] = 5;
  const opening = host.loadRom(batteryRom(2), "other.nes");
  host.machine!.batteryRam()![1] = 6; // the old game runs until the new one is ready
                                      // 新しいゲームの準備ができるまで、前のゲームは動き続ける
  await opening;
  expect(host.machine!.batteryRam()![0]).toBe(0);
  await vi.advanceTimersByTimeAsync(100);
  expect([...stored.get("hash")!.slice(0, 2)]).toEqual([5, 6]);
});

it("reopening the same game finds what was just saved", async () => {
  const host = await playing();
  host.machine!.batteryRam()![0] = 5;
  await host.loadRom(batteryRom(), "game.nes");
  expect(host.machine!.batteryRam()![0]).toBe(5);
});

it("a file that isn't a ROM changes nothing", async () => {
  const host = await playing();
  host.machine!.batteryRam()![0] = 5;
  await expect(host.loadRom(new Uint8Array(100), "x.txt")).rejects.toThrow();
  expect(host.romName).toBe("game.nes");
  expect(host.machine!.batteryRam()![0]).toBe(5);
});

it("counts sound gaps while playing, across pauses, and says for how long", async () => {
  const host = await playing();
  sound.running = true;
  const play = (seconds: number): void => {
    for (let t = 0; t < seconds * 50; t++) {
      vi.advanceTimersByTime(20);
      refresh(performance.now());
    }
  };
  play(0.5);
  sound.gaps++; // right at the start: heard like any other / 開始直後でも、普通に聞こえる音切れ
  play(2.5);
  host.togglePause();
  expect([host.soundGaps, Math.round(host.soundSeconds)]).toEqual([1, 3]);
  vi.advanceTimersByTime(60_000);
  host.togglePause();
  play(0.4);
  sound.gaps++;
  host.togglePause(); // before the once-a-second update / 1 秒ごとの更新より前
  expect(host.soundGaps).toBe(2);
  expect(host.soundSeconds).toBeCloseTo(3.4);

  host.togglePause();
  host.setSpeed(3); // fast-forward cuts sound up anyway / 早送りではどのみち音が途切れる
  sound.gaps += 10;
  play(2);
  host.setSpeed(1);
  (document as unknown as { hidden: boolean }).hidden = true;
  hide();
  sound.gaps++; // the page is hidden, and nothing runs / ページは隠れていて、何も動いていない
  vi.advanceTimersByTime(60_000);
  (document as unknown as { hidden: boolean }).hidden = false;
  (host.audio as unknown as { resume: () => void }).resume = () => {};
  hide();
  play(1.2);
  host.togglePause();
  expect(host.soundGaps).toBe(2);
  expect(host.soundSeconds).toBeCloseTo(4.6);

  await host.loadRom(batteryRom(), "game.nes");
  expect([host.soundGaps, host.soundSeconds]).toEqual([0, 0]);
});

it("waits while its speed is measured, and then goes on by itself", async () => {
  const host = await playing();
  sound.running = true;
  const tick = (): void => {
    vi.advanceTimersByTime(20);
    refresh(performance.now());
  };
  const frames = (): number => host.machine!.frameCount();
  tick();
  host.togglePause(); // the phone's menu / スマートフォンのメニュー
  const before = frames();
  const seconds = host.soundSeconds;
  const measuring = host.measureSpeed();
  host.togglePause(); // closed again before the result is there / 結果が出る前に閉じる
  expect([host.state, host.measuring]).toEqual(["running", true]);
  for (let i = 0; i < 5; i++) tick();
  sound.gaps++; // silence that isn't the game's fault / ゲームのせいではない無音
  expect(frames()).toBe(before);
  await vi.runOnlyPendingTimersAsync();
  while (host.measuring) await vi.advanceTimersByTimeAsync(20);
  await measuring;
  expect(host.speedReport).toContain("ms/frame");
  expect(host.soundSeconds).toBe(seconds);
  tick();
  expect(frames()).toBeGreaterThan(before);
  host.togglePause();
  expect(host.soundGaps).toBe(0);
});

it("opening another game doesn't wait for the measurement", async () => {
  const host = await playing();
  const measuring = host.measureSpeed();
  await host.loadRom(batteryRom(2), "other.nes");
  expect([host.measuring, host.speedReport]).toEqual([false, ""]);
  const before = host.machine!.frameCount();
  for (let i = 0; i < 3; i++) {
    vi.advanceTimersByTime(20);
    refresh(performance.now());
  }
  expect(host.machine!.frameCount()).toBeGreaterThan(before);
  for (let i = 0; i < 100; i++) await vi.advanceTimersByTimeAsync(20);
  await measuring;
  expect(host.speedReport).toBe(""); // those figures were the old game's / その数値は前のゲームのもの
});

/** An N64 game that does nothing, with this code in its header.
 *  何もしない N64 のゲーム。ヘッダにこのコードを入れる。 */
async function n64Playing(code: string, threads = false): Promise<{ host: InstanceType<typeof EmuHost>; console64: () => N64 }> {
  if (!threads) vi.stubGlobal("location", { search: "?threads=off" }); // there are no workers here / ここにはワーカーがない
  const rom = new Uint8Array(0x2000);
  rom.set([0x80, 0x37, 0x12, 0x40, 0, 0, 0, 0, 0x80, 0x00, 0x04, 0x00]);
  rom.set([...code].map((c) => c.charCodeAt(0)), 0x3b);
  const input = { setSystem() {}, poll: () => 0, pollMore: () => 0, pollGamepads() {} };
  const host = new EmuHost({} as HTMLCanvasElement, input as never);
  await host.loadRom(rom, "game.z64");
  return { host, console64: () => host.machine as N64 };
}

it("N64: save memory that the player chose has a place of its own", async () => {
  const { host, console64 } = await n64Playing("N??E"); // not on the list / リストにない
  expect(console64().hardware.save).toBe("eeprom4k");
  console64().batteryRam()![0] = 1;
  await host.setHardware({ save: "sram" });
  expect(console64().batteryRam()).toHaveLength(0x8000);
  console64().batteryRam()![0] = 2;
  await vi.advanceTimersByTimeAsync(6000);
  expect([stored.get("hash")!.length, stored.get("hash")![0]]).toEqual([512, 1]);
  expect([stored.get("hash:sram")!.length, stored.get("hash:sram")![0]]).toEqual([0x8000, 2]);
  await host.setHardware({ paks: ["rumble", null, null, null] }); // the usual memory again
                                                                  // また普段のメモリに戻る
  expect(console64().batteryRam()![0]).toBe(1);
  expect(console64().hardware.paks[0]).toBe("rumble");
  await host.setHardware({ save: "sram" });
  expect(console64().batteryRam()![0]).toBe(2);
});

it("N64: a game that only saves to a Controller Pak is stored once it does", async () => {
  const { console64 } = await n64Playing("N8ME");
  await vi.advanceTimersByTimeAsync(6000);
  expect(stored.size).toBe(0);
  console64().loadBattery(new Uint8Array(4 * 0x8000).fill(3)); // as if the game had
                                                               // ゲームがセーブしたことにする
  await vi.advanceTimersByTimeAsync(6000);
  expect(stored.get("hash")).toHaveLength(4 * 0x8000);
  expect(first()).toBe(3);
});

it("N64: movies are played with the hardware they were recorded with", async () => {
  const { host, console64 } = await n64Playing("N??E");
  await host.setHardware({ paks: ["rumble", null, null, null] });
  host.startRecording();
  const { hardware } = host.movieSession.movie.meta;
  expect(hardware).toBe("save=eeprom4k paks=rumble,rumble,rumble,rumble");
  host.stopMovie();

  const movie = new Movie();
  movie.meta.hardware = "save=flash paks=none,controller,none,none";
  host.playMovie(movie);
  expect(console64().hardware).toEqual({ save: "flash", paks: ["none", "controller", "none", "none"] });
  await host.setHardware({ save: "sram" }); // not in the middle of a movie / ムービーの途中では変わらない
  expect(console64().hardware.save).toBe("flash");
  await vi.advanceTimersByTimeAsync(6000);
  expect([...stored.keys()]).toEqual(["hash"]); // from before the movie / ムービーの前のもの
  host.playMovie(new Movie()); // an old one, which doesn't say / 古いムービーで、ハードウェアの情報がない
  expect(console64().hardware.save).toBe("eeprom4k");
});

/** A Game Boy game that does nothing. Without `clock`, an old one with a save;
 *  with it, one that has a clock, too.
 *  何もしないゲームボーイのゲーム。`clock` がなければセーブのある古いゲーム、
 *  あれば時計も付いたゲーム。 */
async function gameBoyPlaying(clock = false): Promise<{ host: InstanceType<typeof EmuHost>; console: () => GameBoy }> {
  const input = { setSystem() {}, poll: () => 0, pollGamepads() {} };
  const host = new EmuHost({} as HTMLCanvasElement, input as never);
  await host.loadRom(makeRom({ type: clock ? 0x10 : 0x03, ramSize: 2 }), "game.gb");
  return { host, console: () => host.machine as GameBoy };
}

it("Game Boy: runs on the console that the player chose, with the same save", async () => {
  const { host, console } = await gameBoyPlaying();
  expect(console().model).toBe("gameboy");
  console().pokeRam(0xa000, 5);
  await host.setHardware({ model: "color" });
  expect(console().model).toBe("color");
  expect(console().batteryRam()![0]).toBe(5);
  expect(settings.get("hardware:hash")).toEqual({ model: "color" });
  await host.setHardware({});
  expect(console().model).toBe("gameboy");
});

it("Game Boy: other shades don't restart the game, and are remembered", async () => {
  const { host, console } = await gameBoyPlaying();
  const green = console().lcdGap;
  const before = console();
  before.runFrame();
  host.togglePause();
  host.setShades("grey");
  expect(console()).toBe(before);
  expect(console().lcdGap).toBe(0xffffffff);
  // Also the picture that is there: a trademark sign, black on white.
  // 今出ている画像も変わる。白地に黒の、商標の記号。
  expect([...new Set(console().framebuffer)]).toEqual([0xffffffff, 0xff000000]);
  await host.loadRom(makeRom({ type: 0x03, ramSize: 2 }), "game.gb");
  expect(console().lcdGap).toBe(0xffffffff);
  expect(green).not.toBe(0xffffffff);
});

it("Game Boy: movies say which console they are for", async () => {
  const { host, console } = await gameBoyPlaying();
  host.setShades("grey");
  host.startRecording();
  expect(host.movieSession.movie.meta.hardware).toBe("model=gameboy");
  host.stopMovie();
  const movie = new Movie();
  movie.meta.hardware = "model=color";
  host.playMovie(movie);
  expect(console().model).toBe("color");
  host.playMovie(new Movie()); // one that doesn't say / どの本体か書かれていないもの
  expect(console().model).toBe("gameboy");
  expect(console().lcdGap).toBe(0xffffffff); // the looks are the player's
                                             // 見た目はプレイヤーの設定
});

it("Game Boy: the clock in a cartridge goes on during a pause, but not in a movie", async () => {
  const { host, console } = await gameBoyPlaying(true);
  const seconds = (): number => {
    const { bus } = console();
    for (const [address, value] of [[0x0000, 0x0a], [0x6000, 0], [0x6000, 1], [0x4000, 8]]) bus.write(address, value);
    const s = bus.read(0xa000);
    bus.write(0x4000, 9);
    return s + 60 * bus.read(0xa000);
  };
  host.togglePause();
  await vi.advanceTimersByTimeAsync(100_000);
  expect(seconds()).toBe(100);

  await host.saveStateSlot(1);
  await vi.advanceTimersByTimeAsync(20_000);
  await host.loadStateSlot(1); // it knows what time it was then / そのときの時刻も入っている
  expect(seconds()).toBe(120);

  await vi.advanceTimersByTimeAsync(3_000);
  await host.loadRom(makeRom({ type: 0x10, ramSize: 2 }), "game.gb"); // off and on again
                                                                      // 電源を入れ直す
  expect(seconds()).toBe(123);

  host.startRecording();
  await vi.advanceTimersByTimeAsync(50_000);
  expect(seconds()).toBe(0);
});

it("remembers one picture filter for TV sets and one for handhelds", async () => {
  const { host } = await gameBoyPlaying();
  expect(host.screen).toBe("lcd");
  host.setFilter("lcd");
  await host.loadRom(batteryRom(2), "other.nes");
  expect([host.screen, host.video.filter]).toEqual(["tv", "off"]);
  host.setFilter("crt");
  await host.loadRom(makeRom(), "game.gb");
  expect(host.video.filter).toBe("lcd");
  expect(settings.get("prefs")).toMatchObject({ filter: "crt", lcdFilter: "lcd" });
  await host.loadRom(new Uint8Array(0x400), "game.gba");
  expect([host.screen, host.video.filter]).toEqual(["lcd", "lcd"]);
});

/** A Game Boy Advance game that does nothing, with these parts of the library.
 *  何もしないゲームボーイアドバンスのゲーム。ライブラリのこの部分が入っている。 */
async function gbaPlaying(...names: string[]): Promise<{ host: InstanceType<typeof EmuHost>; gba: () => Gba }> {
  const rom = new Uint8Array(0x400);
  rom.set([0xfe, 0xff, 0xff, 0xea]); // b .
  names.forEach((name, i) => rom.set(new TextEncoder().encode(name), 0x200 + 32 * i));
  const input = { setSystem() {}, poll: () => 0, pollMore: () => 0, pollGamepads() {} };
  const host = new EmuHost({} as HTMLCanvasElement, input as never);
  await host.loadRom(rom, "game.gba");
  return { host, gba: () => host.machine as Gba };
}

it("GBA: save memory that the player chose has a place of its own", async () => {
  const { host, gba } = await gbaPlaying("SRAM_V113");
  gba().batteryRam()![0] = 1;
  await host.setHardware({ saveType: "eeprom" });
  expect(gba().batteryRam()).toHaveLength(0x2000);
  gba().batteryRam()![0] = 2;
  await vi.advanceTimersByTimeAsync(6000);
  expect([first(), stored.get("hash:eeprom")![0]]).toEqual([1, 2]);
  await host.setHardware({});
  expect([gba().hardware.saveType, gba().batteryRam()![0]]).toEqual(["sram", 1]);
});

it("GBA: the clock follows the one on the wall, but a movie's begins in 2000", async () => {
  const wall = () => {
    const now = new Date();
    return (Date.UTC(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours(), now.getMinutes(), now.getSeconds())
      - Date.UTC(2000, 0, 1)) / 1000;
  };
  const { host, gba } = await gbaPlaying("SIIRTC_V001", "FLASH1M_V103");
  expect(Math.abs(gba().cart.rtc!.now - wall())).toBeLessThan(3);
  await host.saveStateSlot(1);
  host.togglePause();
  await vi.advanceTimersByTimeAsync(3_600_000); // an hour's break / 1 時間の休憩
  expect(Math.abs(gba().cart.rtc!.now - wall())).toBeLessThan(8); // it is told every five seconds / 5 秒ごとに伝わる
  await host.loadStateSlot(1);
  expect(Math.abs(gba().cart.rtc!.now - wall())).toBeLessThan(3);

  host.startRecording();
  await vi.advanceTimersByTimeAsync(6000);
  expect(gba().cart.rtc!.now).toBeLessThan(10);
  host.stopMovie();
});

it("tells a Game Boy cartridge how late it is in UTC, and a Game Boy Advance's in local time", async () => {
  const zone = vi.spyOn(Date.prototype, "getTimezoneOffset").mockReturnValue(-9 * 60); // Japan / 日本
  try {
    const { console } = await gameBoyPlaying(true);
    const saved = console().batteryRam()!;
    const stamp = Number(new DataView(saved.buffer, saved.byteOffset + saved.length - 8).getBigUint64(0, true));
    expect(Math.abs(stamp - Date.now() / 1000)).toBeLessThan(3);

    const { gba } = await gbaPlaying("SIIRTC_V001", "FLASH1M_V103");
    const since2000 = (Date.now() - Date.UTC(2000, 0, 1)) / 1000;
    expect(Math.abs(gba().cart.rtc!.now - since2000 - 9 * 3600)).toBeLessThan(3);
  } finally {
    zone.mockRestore();
  }
});

it("GBA: Nintendo's BIOS is kept for all games, and movies say which one they need", async () => {
  const { host, gba } = await gbaPlaying("SRAM_V113");
  await host.setGbaBios(new Uint8Array(0x4000)); // the right size, but not the right sum / 大きさは正しいが、合計が違う
  expect([host.notice, gba().hardware.bios]).toEqual(["this is not the BIOS of a Game Boy Advance", "own"]);
  const bios = new Uint8Array(0x4000);
  bios.set([0xfe, 0xff, 0xff, 0xea]); // b .
  new DataView(bios.buffer).setUint32(4, (0xbaae187f - 0xeafffffe) >>> 0, true);
  gba().batteryRam()![0] = 7;
  await host.setGbaBios(bios);
  expect([gba().hardware.bios, gba().batteryRam()![0], host.gbaBios]).toEqual(["original", 7, bios]);
  host.startRecording();
  const { movie } = host.movieSession;
  expect(movie.meta.hardware).toBe("saves=sram bios=original");
  host.stopMovie();
  const ours = new Movie();
  ours.meta.hardware = "saves=sram bios=own";
  host.playMovie(ours);
  expect(gba().hardware.bios).toBe("own");
  host.stopMovie();

  await host.setGbaBios(null);
  expect([gba().hardware.bios, settings.get("gbaBios")]).toEqual(["own", null]);
  host.playMovie(movie);
  expect(host.movieSession.mode).toBe("idle");
  expect(host.notice).toContain("needs Nintendo's BIOS");
});

/** What the host tells plugins and shows, in order.
 *  ホストがプラグインに伝えることと、表示するものを、順番どおりに記録する。 */
function listen(host: InstanceType<typeof EmuHost>): string[] {
  const events: string[] = [];
  host.pluginsActive = () => true;
  host.onPluginFrame = () => events.push("frame");
  host.onPluginStateLoad = () => events.push("state");
  host.onPluginDraw = () => events.push("draw");
  screen.onPresent = () => events.push("picture");
  return events;
}

it("plugins draw on each picture, and hear of the states that the player loads", async () => {
  const host = await playing();
  const events = listen(host);
  host.togglePause();
  await host.saveStateSlot(1);
  events.length = 0;
  host.frameAdvance();
  expect(events).toEqual(["frame", "picture", "draw"]);

  events.length = 0;
  await host.loadStateSlot(1);
  expect(events).toEqual(["state", "picture", "draw"]);
  events.length = 0;
  await host.loadStateSlot(2); // empty / 空
  expect(events).toEqual([]);

  const api = createPluginApi(host.pluginBridge(), "t", null, []);
  api.state.load(api.state.save()); // its own / プラグイン自身のもの
  expect(events).toEqual([]);

  // Bookmarks in a movie are states, too. / ムービーのブックマークもステート。
  host.startRecording();
  await host.saveStateSlot(1);
  events.length = 0;
  await host.loadStateSlot(1);
  expect(events).toEqual(["state", "picture", "draw"]);
});

/** Workers that live in this thread. Returns what they are told.
 *  このスレッドの中で動くワーカー。受け取ったメッセージの一覧を返す。 */
function fakeWorkers(): { type: string; meters?: boolean }[] {
  const told: { type: string; meters?: boolean }[] = [];
  vi.stubGlobal("crossOriginIsolated", false);
  vi.stubGlobal("Worker", class {
    onmessage: (e: { data: unknown }) => void = () => {};
    private queue = Promise.resolve();
    private readonly server = new N64Server((reply, transfer) => {
      const data = structuredClone(reply, { transfer: transfer as ArrayBuffer[] });
      this.queue = this.queue.then(() => this.onmessage({ data }));
    });
    postMessage(message: Parameters<typeof this.server.handle>[0], transfer: ArrayBuffer[]): void {
      told.push(message);
      const data = structuredClone(message, { transfer });
      this.queue = this.queue.then(async () => void (await this.server.handle(data)));
    }
    terminate(): void {}
  });
  return told;
}

it("a console in a worker: plugins are only told while it stands still", async () => {
  fakeWorkers();
  const { host } = await n64Playing("N??E", true);
  const remote = host.machine as unknown as { inFlight: number };
  expect(remote.inFlight).toBe(0); // it is one in a worker / ワーカーで動くほうになっている
  await host.saveStateSlot(1);

  const events = listen(host);
  const busy: number[] = [];
  for (const hook of ["onPluginFrame", "onPluginStateLoad", "onPluginDraw"] as const) {
    const tell = host[hook];
    host[hook] = () => {
      busy.push(remote.inFlight);
      tell();
    };
  }
  const tick = async (): Promise<void> => {
    vi.advanceTimersByTime(20);
    refresh(performance.now());
    await vi.advanceTimersByTimeAsync(0);
  };
  for (let i = 0; i < 5; i++) await tick();
  const told = (): string[] => events.filter((e) => e !== "picture");
  expect(told().slice(0, 4)).toEqual(["frame", "draw", "frame", "draw"]);

  // The game goes on while the state is on its way. / 読み込みの間もゲームは進む。
  events.length = 0;
  const loading = host.loadStateSlot(1);
  for (let i = 0; i < 5; i++) await tick();
  await loading;
  expect(told().filter((e) => e === "state")).toHaveLength(1);
  expect(["frame", "picture"]).toContain(events[events.indexOf("state") + 1]);

  host.togglePause();
  for (let i = 0; i < 3; i++) await tick();
  events.length = 0;
  await host.loadStateSlot(1);
  await vi.advanceTimersByTimeAsync(0);
  expect(told()).toEqual(["state", "draw"]);
  expect(busy.every((n) => n === 0)).toBe(true);
});

it("the performance monitor is remembered, and follows the game", async () => {
  const host = await playing();
  expect(host.monitor.mode).toBe("off");
  host.setMonitor("full");
  await vi.advanceTimersByTimeAsync(0);
  const next = await playing(); // the page is opened again / ページを開き直した
  expect(next.monitor.mode).toBe("full");
  for (let i = 0; i < 130; i++) {
    vi.advanceTimersByTime(20);
    refresh(performance.now());
  }
  expect(next.monitor.summary).toMatch(/^60 fps/);
  const lines = (): string[] => next.monitor.lines.map(({ label }) => label);
  expect(lines()).toEqual(["game", "lag frames", "console", "drawing", "sound"]);
  await next.loadRom(batteryRom(2), "other.nes");
  expect(lines()).toEqual([]);
});

it("GameCube: starts with the filter for TV sets, even right after a handheld", async () => {
  const { host } = await gameBoyPlaying();
  host.setFilter("lcd");
  await host.loadRom(batteryRom(), "game.nes");
  host.setFilter("crt");
  await host.loadRom(makeRom({ type: 0x03, ramSize: 2 }), "game.gb");
  expect(host.video.filter).toBe("lcd");
  // What it is told before it takes the Game Boy's place is all that matters here.
  // ここで調べるのは、ゲームボーイと入れ替わる前に何が伝えられるかだけ。
  const start = vi.spyOn(RemoteGameCube, "start").mockRejectedValue(new Error("no workers here"));
  await expect(host.loadDisc("disc" as never, {} as never)).rejects.toThrow("no workers here");
  expect(start.mock.calls[0][2]).toMatchObject({ filter: "crt", antialias: false });
  start.mockRestore();
});

it("a console in a worker is only measured if everything is to be shown", async () => {
  const told = fakeWorkers();
  const { host } = await n64Playing("N??E", true);
  const asked = async (): Promise<Set<boolean | undefined>> => {
    told.length = 0;
    for (let i = 0; i < 5; i++) {
      vi.advanceTimersByTime(20);
      refresh(performance.now());
      await vi.advanceTimersByTimeAsync(0);
    }
    return new Set(told.filter(({ type }) => type === "run").map(({ meters }) => meters));
  };
  expect(await asked()).toEqual(new Set([false]));
  host.setMonitor("small");
  expect(await asked()).toEqual(new Set([false]));
  host.setMonitor("full");
  expect(await asked()).toEqual(new Set([true]));
  expect(host.machine!.meters()).toHaveProperty("rsp");
});

it("shows the inputs of whoever plays: the player, or a movie", async () => {
  const words = [0, 0];
  const input = { setSystem() {}, poll: (player: number) => words[player], pollMore: () => 0, pollGamepads() {} };
  const host = new EmuHost({} as HTMLCanvasElement, input as never);
  await host.loadRom(batteryRom(), "game.nes");
  expect(host.shownInputs).toBeNull(); // off by default / 初期設定ではオフ
  host.showInputs(true);
  expect(settings.get("prefs")).toMatchObject({ inputs: true });

  words[0] = 0x81;
  host.frameAdvance();
  expect(host.shownInputs).toMatchObject({ system: "nes", players: [0], pads: [{ word: 0x81 }, { word: 0 }] });
  words[1] = 0x10;
  host.frameAdvance();
  words[1] = 0;
  host.frameAdvance();
  expect(host.shownInputs!.players).toEqual([0, 1]); // stays, once it's there / 一度出たら、そのまま残る

  // A movie says from the start who takes part. What the player holds doesn't count.
  // ムービーでは、誰が参加するかが最初からわかる。プレイヤーが押しているものは関係ない。
  const movie = new Movie();
  for (let f = 0; f < 5; f++) movie.setFrame(f, [0x02, 0]);
  host.playMovie(movie);
  expect(host.shownInputs!.players).toEqual([0]);
  host.frameAdvance();
  expect(host.shownInputs!.pads[0].word).toBe(0x02);

  const again = new EmuHost({} as HTMLCanvasElement, input as never);
  await vi.advanceTimersByTimeAsync(0);
  expect(again.inputsShown).toBe(true);
});

it("a movie also decides the second number of each controller, the GameCube's C stick", async () => {
  const input = { setSystem() {}, poll: () => 0, pollMore: () => 0x7777, pollGamepads() {} };
  const host = new EmuHost({} as HTMLCanvasElement, input as never);
  await host.loadRom(batteryRom(), "game.nes");
  host.showInputs(true);
  host.frameAdvance();
  expect(host.shownInputs!.pads[0]).toEqual({ word: 0, more: 0x7777 });

  const movie = new Movie();
  movie.setFrame(0, [0x02, 0], 0, [0x1234, 0]);
  host.playMovie(movie);
  const pressed = vi.spyOn(host.machine!, "setButtons");
  host.frameAdvance();
  expect(pressed).toHaveBeenCalledWith(0, 0x02, 0x1234);
  expect(host.shownInputs!.pads[0]).toEqual({ word: 0x02, more: 0x1234 });
});

it("makes a video of the last movie, but not of another game's", async () => {
  const jobs: Record<string, unknown>[] = [];
  let answer: (reply: unknown) => void = () => {};
  let stopped = 0;
  vi.stubGlobal("Worker", class {
    set onmessage(f: (e: { data: unknown }) => void) {
      answer = (data) => f({ data });
    }
    postMessage(job: Record<string, unknown>): void {
      jobs.push(job);
    }
    terminate(): void {
      stopped++;
    }
  });
  const host = await playing();
  expect(host.canExportVideo).toBe(false);
  host.exportVideo();
  expect(jobs).toEqual([]);

  host.startRecording();
  for (let i = 0; i < 3; i++) host.frameAdvance();
  host.stopMovie();
  expect(host.canExportVideo).toBe(true); // also after the end / 終わった後も同じ
  host.exporter.scale = 2;
  host.exportVideo();
  expect(jobs[0]).toMatchObject({ romName: "game.nes", width: 512, height: 448, filter: "off", showInputs: false, extraSeconds: 10 });
  expect((jobs[0].movie as { pads: number[][] }).pads[0]).toEqual([0, 0, 0]);

  answer({ type: "progress", done: 0.5 });
  expect(host.exporter.progress).toBe(0.5);
  answer({ type: "failed", message: "no reason" });
  expect([host.exporter.progress, stopped]).toEqual([null, 1]);
  expect(host.notice).toContain("no reason");

  await host.loadRom(batteryRom(1), "other.nes");
  expect(host.canExportVideo).toBe(false);
});
