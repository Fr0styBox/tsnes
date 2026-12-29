/**
 * The host decides which console's save memory goes to storage. Movies start
 * from power-on with empty save memory, which must never replace the
 * player's. Everything around the host (screen, sound, database) is faked.
 */

import { afterEach, beforeEach, expect, it, vi } from "vitest";

const stored = new Map<string, Uint8Array>();
const states = new Map<string, Uint8Array>();

vi.mock("../src/web/storage", () => ({
  // Test cartridges carry a number in a byte that is never used.
  sha256Hex: async (rom: Uint8Array) => (rom[100] ? `hash${rom[100]}` : "hash"),
  Storage: {
    loadSetting: async () => undefined,
    saveSetting: async () => {},
    loadBattery: async (hash: string) => stored.get(hash),
    saveBattery: async (hash: string, ram: Uint8Array) => void stored.set(hash, ram.slice()),
    loadState: async (hash: string, slot: number) => states.get(`${hash}:${slot}`),
    saveState: async (hash: string, slot: number, s: Uint8Array) => void states.set(`${hash}:${slot}`, s),
  },
}));
vi.mock("../src/web/audio", () => ({
  AudioPlayer: class {
    ready = false;
    running = false;
    async init(): Promise<void> {}
    flush(): void {}
  },
}));
vi.mock("../src/web/video", () => ({
  Video: class {
    configure(): void {}
    present(): void {}
  },
}));

const { EmuHost } = await import("../src/web/emu-host");
const { Movie } = await import("../src/cores/shared/movie");

/** A cartridge with 8KB of battery RAM whose program is an endless loop. */
function batteryRom(number = 0): Uint8Array {
  const rom = new Uint8Array(16 + 16384 + 8192);
  rom.set([0x4e, 0x45, 0x53, 0x1a, 1, 1, 0x02]);
  rom.set([0x4c, 0x00, 0x80], 16); // $8000: JMP $8000
  for (let v = 0x3ffa; v < 0x4000; v += 2) rom.set([0x00, 0x80], 16 + v);
  rom[100] = number;
  return rom;
}

let hide: () => void;

beforeEach(() => {
  vi.useFakeTimers();
  stored.clear();
  states.clear();
  const document = { hidden: false, addEventListener: (_: string, f: () => void) => (hide = f) };
  vi.stubGlobal("document", document);
  vi.stubGlobal("location", { search: "" });
  vi.stubGlobal("requestAnimationFrame", () => 1);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function playing(): Promise<InstanceType<typeof EmuHost>> {
  const input = { setSystem() {}, poll: () => 0, pollGamepads() {} };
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
  host.rememberSession = true; // the phone's automatic snapshot
  host.machine!.batteryRam()![0] = 9; // saved in the game just before
  if (mode === "recording") host.startRecording();
  else host.playMovie(new Movie());
  expect(host.machine!.batteryRam()![0]).toBe(0);
  await vi.advanceTimersByTimeAsync(6000);
  expect(first()).toBe(9); // that one still counts
  expect(host.savesKept).toBe(false);

  // Nor afterwards: the console still started without the player's save.
  host.stopMovie();
  await vi.advanceTimersByTimeAsync(6000);
  (document as unknown as { hidden: boolean }).hidden = true;
  hide();
  await vi.advanceTimersByTimeAsync(100);
  host.startRecording(); // a second movie in a row
  await vi.advanceTimersByTimeAsync(6000);
  expect(first()).toBe(9);
  expect(states.has("hash:0")).toBe(false); // continuing from it would bring the empty save back

  await host.loadRom(batteryRom(), "game.nes");
  expect(host.savesKept).toBe(true);
  expect(host.machine!.batteryRam()![0]).toBe(9);
});

it("opening another game doesn't lose what was just saved", async () => {
  const host = await playing();
  host.machine!.batteryRam()![0] = 5;
  const opening = host.loadRom(batteryRom(2), "other.nes");
  host.machine!.batteryRam()![1] = 6; // the old game runs until the new one is ready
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
