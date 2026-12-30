/**
 * Tests of the plugin API, for everything that works without a DOM, with a real
 * Nes. What plugins build their logic on is tested here, because it must not
 * change. (For the panel and the hooks, see plugin-manager.spec.ts.)
 *
 * プラグイン API のテスト。DOM なしで動くものをすべて、本物の Nes を使って
 * 確かめる。ここで調べるのは、プラグインのロジックが頼りにしている部分で、変わ
 * ってはならない。（パネルとフックについては plugin-manager.spec.ts を参照。）
 */

import { describe, expect, it } from "vitest";
import type { StateHandle } from "../plugins/tsnes";
import { Button } from "../src/cores/nes/controller";
import { MovieSession } from "../src/cores/shared/movie";
import type { Nes } from "../src/cores/nes/nes";
import {
  createPluginApi,
  InputOverrides,
  type PluginHostBridge,
} from "../src/web/plugins/api";
import { haveRom, loadNes } from "./helpers";

const ROM = "nes-test-roms/instr_test-v5/rom_singles/01-basics.nes";

function makeBridge(nes: Nes) {
  const session = new MovieSession();
  const bridge: PluginHostBridge = {
    getMachine: () => nes,
    romName: () => "test.nes",
    romHash: () => "cafebabe",
    isPaused: () => false,
    pause() {},
    resume() {},
    frameAdvance() {},
    setSpeed() {},
    reset() {},
    movieSession: () => session,
    tasRecord() {},
    tasStop() {},
    tasPlayFm2() {},
    tasExportFm2: () => "",
    overrides: new InputOverrides(),
    picture: () => null,
  };
  return { bridge, session };
}

describe.skipIf(!haveRom(ROM))("plugin API", () => {
  it("mem: reads are live, writes only land in RAM and PRG-RAM", () => {
    const nes = loadNes(ROM);
    const { bridge } = makeBridge(nes);
    const api = createPluginApi(bridge, "t", null, []);

    nes.bus.ram[0x10] = 0xab;
    nes.bus.ram[0x11] = 0xcd;
    expect(api.mem.read(0x0010)).toBe(0xab);
    expect(api.mem.read16(0x0010)).toBe(0xcdab);
    expect([...api.mem.readRange(0x0010, 2)]).toEqual([0xab, 0xcd]);

    api.mem.write(0x0020, 0x42);
    expect(nes.bus.ram[0x20]).toBe(0x42);
    api.mem.write(0x6000, 0x99);
    expect(nes.mapper.prgRam[0]).toBe(0x99);

    nes.bus.ram.set([0x78, 0x56, 0x34, 0xf2], 0x30);
    expect(api.mem.read32(0x0030)).toBe(0xf2345678); // not negative / 負の数にはならない

    // Register space must be untouchable (a tracker can't strobe pads).
    // レジスタの領域には書き込めてはならない（トラッカーがコントローラーの
    // ストローブに触れてはいけない）。
    api.mem.write(0x4016, 1);
    api.mem.write(0x2000, 0xff);
    expect(api.mem.read(0x0020)).toBe(0x42); // and nothing broke / 何も壊れていない
  });

  it("mem: numbers of several bytes are read as the console's CPU does", () => {
    const { bridge } = makeBridge(loadNes(ROM));
    const bytes = [0xf2, 0x34, 0x56, 0x78];
    let machine: object | null = null;
    const api = createPluginApi({ ...bridge, getMachine: () => machine as Nes | null }, "t", null, []);
    expect([api.system(), api.mem.read16(0), api.mem.read32(0)]).toEqual([null, 0, 0]);
    for (const system of ["nes", "snes", "n64", "gamecube", "gameboy", "gba"] as const) {
      machine = { system, peek: (addr: number) => bytes[addr] };
      expect(api.system()).toBe(system);
      const big = system === "n64" || system === "gamecube";
      expect(api.mem.read16(0)).toBe(big ? 0xf234 : 0x34f2);
      expect(api.mem.read32(0)).toBe(big ? 0xf2345678 : 0x785634f2);
    }
  });

  it("input: setNext is a one-shot override", () => {
    const o = new InputOverrides();
    expect(o.consume(0, 0x05)).toBe(0x05); // no override: live passes / 上書きなし。実際の入力を通す
    o.setNext(0, Button.Right | Button.A);
    expect(o.consume(0, 0x05)).toBe(Button.Right | Button.A);
    expect(o.consume(0, 0x05)).toBe(0x05); // consumed: back to live / 使い終わったので実際の入力に戻る
    o.setNext(1, 0xff);
    expect(o.consume(0, 0)).toBe(0); // per-player isolation / プレイヤーごとに独立
    expect(o.consume(1, 0)).toBe(0xff);
    // N64 words use all 32 bits (stick Y's sign is bit 31).
    // N64 のワードは 32 ビットをすべて使う（スティックの Y の符号がビット
    // 31）。
    o.setNext(0, 0xac548000);
    expect(o.consume(0, 0)).toBe(0xac548000);
  });

  it("cheats: api adds/toggles through to the console engine", () => {
    const nes = loadNes(ROM);
    const { bridge } = makeBridge(nes);
    const api = createPluginApi(bridge, "t", null, []);

    const i = api.cheats.add("GOSSIP");
    expect(nes.cheats.cheats[i].address).toBe(0xd1dd);
    expect(api.cheats.list()[i].label).toContain("GOSSIP");
    api.cheats.toggle(i, false);
    expect(nes.cheats.cheats[i].enabled).toBe(false);
    api.cheats.removeAt(i);
    expect(api.cheats.list().length).toBe(0);
  });

  it("state: handles rewind the movie session (re-record on load)", () => {
    const nes = loadNes(ROM);
    const { bridge, session } = makeBridge(nes);
    const api = createPluginApi(bridge, "t", null, []);

    session.startRecording({ romFilename: "test" });
    for (let f = 0; f < 30; f++) {
      session.record([f & 0xff, 0]);
      nes.runFrame();
    }
    const handle = api.state.save();
    expect(handle.movieFrame).toBe(30);

    for (let f = 30; f < 50; f++) {
      session.record([f & 0xff, 0]);
      nes.runFrame();
    }
    expect(session.movie.length).toBe(50);

    api.state.load(handle);
    expect(session.frameIndex).toBe(30);
    expect(session.movie.length).toBe(30); // future truncated / 以降の入力は切り捨てられる
    expect(session.movie.meta.rerecordCount).toBe(1);

    // And the machine state actually rewound: re-running produces the
    // same snapshot bytes.
    // 本体の状態も本当に戻っている。もう一度保存すると、同じバイト列になる。
    const again = api.state.save();
    const bytes = (h: StateHandle): Buffer => Buffer.from(h.data as Uint8Array);
    expect(bytes(again).equals(bytes(handle))).toBe(true);
  });

  it("storage degrades gracefully without localStorage", () => {
    const nes = loadNes(ROM);
    const { bridge } = makeBridge(nes);
    const api = createPluginApi(bridge, "t", null, []);
    expect(api.storage.get("nope")).toBeUndefined();
    expect(() => api.storage.set("k", { a: 1 })).not.toThrow();
  });

  it("ui access throws in headless contexts", () => {
    const nes = loadNes(ROM);
    const { bridge } = makeBridge(nes);
    const api = createPluginApi(bridge, "t", null, []);
    expect(() => api.ui).toThrow();
  });
});
