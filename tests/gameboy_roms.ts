/**
 * The Game Boy test ROMs: how each suite is run, on which console, and what
 * counts as passed. Used by the spec (gameboy-roms.spec.ts).
 *
 * The names of many ROMs end with the chips they are meant for. This core is a
 * DMG-CPU C and a CPU CGB E, so ROMs for others are left out.
 *
 * ゲームボーイのテスト ROM。各テスト集をどう動かし、どの本体で試し、何をもって
 * 合格とするか。gameboy-roms.spec.ts などが使う。
 *
 * 多くの ROM は、名前の最後に、対象のチップが書いてある。このコアは DMG-CPU C
 * と CPU CGB E なので、ほかのチップ用の ROM は除く。
 */

import { GameBoyButton } from "../src/cores/gameboy/joypad";
import type { Model } from "../src/cores/gameboy/model";
import { comparePicture, havePicture, loadGameBoy, readRom, romsIn, runForMemory, runToBreakpoint } from "./gameboy_helpers";
import type { GameBoy } from "../src/cores/gameboy/gameboy";

export interface RomTest {
  name: string;
  /** Returns "" if it has passed, otherwise what is wrong.
   *  通れば""、通らなければ何が違うかを返す。 */
  run: () => string;
}

const BOTH: Model[] = ["gameboy", "color"];

const baseName = (rom: string): string => rom.slice(rom.lastIndexOf("/") + 1).replace(/\.gbc?$/, "");

/** A test for each ROM and console. The name says both.
 *  ROM と本体の組み合わせごとに 1 つのテスト。両方が名前に入る。 */
function tests(folder: string, roms: string[], models: (rom: string) => Model[], run: (rom: string, model: Model) => string): RomTest[] {
  return roms.flatMap((rom) =>
    models(rom).map((model) => ({ name: `${rom.slice(folder.length + 1)}, ${model}`, run: () => run(rom, model) })),
  );
}

function runFrames(gb: GameBoy, frames: number): GameBoy {
  for (let i = 0; i < frames; i++) gb.runFrame();
  return gb;
}

/** Run for some pictures, then look at the screen.
 *  何フレームか動かしてから、画面を見る。 */
function picture(rom: string, model: Model, frames: number, reference: string): string {
  // These two pictures weren't taken with the colours that the Color uses.
  // この 2 枚の画像は、カラーが使う色で作られていない。
  const anyColors = /^(mbc3-tester-cgb|scxly-cgb)\.png$/.test(reference.slice(reference.lastIndexOf("/") + 1));
  return comparePicture(runFrames(loadGameBoy(rom, model), frames), reference, anyColors);
}

// ---------------------------------------------------------------------------

/** Mooneye test suite, by Joonas Javanainen: timing of everything, and the
 *  MBCs. In file names, G is the DMG and C the Color.
 *  Joonas Javanainen による Mooneye test suite。あらゆるもののタイミングと、MBC
 *  を調べる。ファイル名の G は DMG、C はカラー。 */
export function mooneye(folder: string): RomTest[] {
  const models = (rom: string): Model[] => {
    const chips = /-([A-Za-z0-9]+)$/.exec(baseName(rom))?.[1];
    if (chips === undefined) return rom.includes("/misc/") ? ["color"] : BOTH;
    if (/^dmg(ABC.*)?$/.test(chips)) return ["gameboy"];
    if (chips === "cgb" || chips === "cgbABCDE") return ["color"];
    if (/^(dmg0|mgb|sgb2?|cgb0|agb|ags)$/.test(chips)) return [];
    if (/^[GSCA]+$/.test(chips)) return BOTH.filter((m) => chips.includes(m === "color" ? "C" : "G"));
    return BOTH;
  };
  const roms = romsIn(folder).filter((rom) => !/manual-only|utils|madness|logic-analysis/.test(rom));
  return tests(folder, roms, models, (rom, model) => runToBreakpoint(loadGameBoy(rom, model), 20));
}

/** SameSuite, by Lior Halphon: mostly the Color's sound.
 *  Lior Halphon による SameSuite。主にカラーの音声を調べる。 */
export function sameSuite(): RomTest[] {
  const folder = "same-suite";
  const roms = romsIn(folder).filter((rom) => {
    if (rom.includes("/sgb/")) return false;
    const chips = /-(cgb)?([0A-E]+)$/.exec(baseName(rom));
    return !chips || (chips[1] !== undefined && chips[2].includes("E"));
  });
  return tests(folder, roms, () => ["color"], (rom, model) => runToBreakpoint(loadGameBoy(rom, model), 20));
}

/** AGE, by Christoph Sprenger: PPU, HALT and speed switch, to the clock. "ncm"
 *  is a Color with an old game.
 *  Christoph Sprenger による AGE。PPU、HALT、速度の切り替えを 1 クロック単位で
 *  調べる。"ncm"は、カラーで古いゲームを動かす場合。 */
export function age(): RomTest[] {
  const folder = "age-test-roms";
  const roms = romsIn(folder);
  const registers = roms.filter((rom) => !/m3-bg/.test(rom));
  const pictures = roms.filter((rom) => /m3-bg/.test(rom));
  const models = (rom: string): Model[] => {
    const name = baseName(rom);
    return BOTH.filter((m) => (m === "gameboy" ? /-dmg\w*C/.test(name) : /-(cgb|ncm)\w*E/.test(name)));
  };
  const shot = (rom: string, model: Model): string | undefined =>
    (model === "gameboy" ? ["dmgC"] : ["cgbBCE", "ncmBCE", "ncmE"])
      .map((chips) => rom.replace(/\.gb$/, `-${chips}.png`)).find(havePicture);
  return [
    ...tests(folder, registers, models, (rom, model) => runToBreakpoint(loadGameBoy(rom, model), 20)),
    ...tests(folder, pictures, (rom) => BOTH.filter((m) => shot(rom, m)), (rom, model) => {
      const gb = loadGameBoy(rom, model);
      runToBreakpoint(gb);
      return comparePicture(gb, shot(rom, model)!);
    }),
  ];
}

/** Mealybug Tearoom, by Matt Currie: change a register while a line is being
 *  drawn. The pictures were taken of real consoles. (There are none of a CGB
 *  E, so its predecessor D has to do.)
 *  Matt Currie による Mealybug Tearoom。ラインを描いている途中でレジスタを
 *  変える。画像は実機の結果。（CGB E の画像はないので、1 つ前の D で代用
 *  する。） */
export function mealybug(): RomTest[] {
  const folder = "mealybug-tearoom-tests";
  const shot = (rom: string, model: Model): string =>
    rom.replace(/\.gb$/, model === "gameboy" ? "_dmg_blob.png" : "_cgb_d.png");
  const roms = romsIn(folder);
  return [
    ...tests(folder, roms, (rom) => BOTH.filter((m) => havePicture(shot(rom, m))), (rom, model) => {
      const gb = loadGameBoy(rom, model);
      runToBreakpoint(gb);
      return comparePicture(gb, shot(rom, model));
    }),
    ...tests(folder, roms.filter((rom) => /hdma/.test(rom)), () => ["color"], (rom, model) =>
      runToBreakpoint(loadGameBoy(rom, model))),
  ];
}

/** GBMicrotest, by Austin Appleby: one tiny question to each ROM, asked of a
 *  DMG.
 *  Austin Appleby による GBMicrotest。1 つの ROM が、DMG について小さな疑問を 1
 *  つずつ調べる。 */
export function gbMicrotest(): RomTest[] {
  const folder = "gbmicrotest";
  const roms = romsIn(folder).filter((rom) => {
    // Some only draw something to look at, or are unfinished. They never
    // execute LDH ($82),A to report a result.
    // 何かを描いて見せるだけのものや、未完成のものもある。それらは、結果を報告
    // する LDH ($82),A を実行しない。
    const code = readRom(rom);
    return code.some((byte, i) => byte === 0xe0 && code[i + 1] === 0x82);
  });
  return tests(folder, roms, () => ["gameboy"], (rom, model) =>
    runForMemory(loadGameBoy(rom, model), /is_if_set_during_ime0/.test(rom) ? 30 : 3));
}

/** Shay Green's ("blargg"). The first test ROMs for the Game Boy, and still
 *  the ones that everybody starts with.
 *  Shay Green（「blargg」）による ROM。ゲームボーイ用としては最初のテスト ROM
 *  で、今も誰もがここから始める。 */
export function blargg(): RomTest[] {
  const one = (name: string, rom: string, model: Model, seconds: number, reference: string): RomTest => ({
    name: `${name}, ${model}`,
    run: () => picture(`blargg/${rom}`, model, seconds * 60, `blargg/${reference}`),
  });
  const both = (name: string, rom: string, seconds: number): RomTest[] =>
    BOTH.map((m) => one(name, rom, m, seconds, rom.replace(/\.gb$/, "-dmg-cgb.png")));
  return [
    ...both("cpu_instrs", "cpu_instrs/cpu_instrs.gb", 56),
    ...both("instr_timing", "instr_timing/instr_timing.gb", 2),
    ...both("mem_timing", "mem_timing/mem_timing.gb", 4),
    ...both("mem_timing-2", "mem_timing-2/mem_timing.gb", 5),
    ...both("halt_bug", "halt_bug.gb", 3),
    one("interrupt_time", "interrupt_time/interrupt_time.gb", "gameboy", 3, "interrupt_time/interrupt_time-dmg.png"),
    one("interrupt_time", "interrupt_time/interrupt_time.gb", "color", 3, "interrupt_time/interrupt_time-cgb.png"),
    one("oam_bug", "oam_bug/oam_bug.gb", "gameboy", 22, "oam_bug/oam_bug-dmg.png"),
    one("oam_bug", "oam_bug/oam_bug.gb", "color", 22, "oam_bug/oam_bug-cgb.png"),
    one("dmg_sound", "dmg_sound/dmg_sound.gb", "gameboy", 37, "dmg_sound/dmg_sound-dmg.png"),
    one("cgb_sound", "cgb_sound/cgb_sound.gb", "color", 38, "cgb_sound/cgb_sound-cgb.png"),
  ];
}

/** Single ROMs by several authors. / いろいろな作者による、1 つずつの ROM。 */
export function others(): RomTest[] {
  const shots = (rom: string, frames: number, pictures: Partial<Record<Model, string>>): RomTest[] =>
    (Object.keys(pictures) as Model[]).map((model) => ({
      name: `${rom}, ${model}`,
      run: () => picture(rom, model, frames, `${rom.slice(0, rom.lastIndexOf("/"))}/${pictures[model]}`),
    }));
  /** rtc3test has a menu. / rtc3test にはメニューがある。 */
  const clock = (title: string, downs: number, seconds: number): RomTest[] =>
    BOTH.map((model) => ({
      name: `rtc3test/${title}, ${model}`,
      run: () => {
        const gb = runFrames(loadGameBoy("rtc3test/rtc3test.gb", model), 30);
        for (const button of [...Array<number>(downs).fill(GameBoyButton.Down), GameBoyButton.A]) {
          gb.setButtons(0, button);
          runFrames(gb, 4);
          gb.setButtons(0, 0);
          runFrames(gb, 4);
        }
        runFrames(gb, seconds * 60);
        return comparePicture(gb, `rtc3test/rtc3test-${title}-${model === "color" ? "cgb" : "dmg"}.png`);
      },
    }));
  const tellingLys: RomTest[] = BOTH.map((model) => ({
    name: `little-things-gb/tellinglys.gb, ${model}`,
    run: () => {
      const gb = runFrames(loadGameBoy("little-things-gb/tellinglys.gb", model), 30);
      // It wants to see that buttons arrive in different lines.
      // ボタンが別々のラインで届くかどうかも調べている。
      Object.values(GameBoyButton).forEach((button, i) => {
        for (let n = 0; n < 1000 + i * 1777; n++) gb.step();
        gb.setButtons(0, button);
        runFrames(gb, 10);
        gb.setButtons(0, 0);
        runFrames(gb, 20);
      });
      runFrames(gb, 300);
      return comparePicture(gb, `little-things-gb/tellinglys-${model === "color" ? "cgb" : "dmg"}.png`);
    },
  }));
  const same = (name: string): Partial<Record<Model, string>> => ({ gameboy: name, color: name });
  return [
    ...shots("dmg-acid2/dmg-acid2.gb", 60, { gameboy: "dmg-acid2-dmg.png", color: "dmg-acid2-cgb.png" }),
    ...shots("cgb-acid2/cgb-acid2.gbc", 60, { color: "cgb-acid2.png" }),
    ...shots("cgb-acid-hell/cgb-acid-hell.gbc", 60, { color: "cgb-acid-hell.png" }),
    ...shots("mbc3-tester/mbc3-tester.gb", 60, { gameboy: "mbc3-tester-dmg.png", color: "mbc3-tester-cgb.png" }),
    ...clock("basic-tests", 0, 13),
    ...clock("range-tests", 1, 8),
    ...clock("sub-second-writes", 2, 26),
    ...shots("bully/bully.gb", 60, { color: "bully.png" }),
    ...shots("little-things-gb/firstwhite.gb", 60, same("firstwhite-dmg-cgb.png")),
    ...tellingLys,
    ...shots("strikethrough/strikethrough.gb", 60, { gameboy: "strikethrough-dmg.png", color: "strikethrough-cgb.png" }),
    ...shots("scribbltests/lycscx/lycscx.gb", 10, same("lycscx-cgb-dmg.png")),
    ...shots("scribbltests/lycscy/lycscy.gb", 10, same("lycscy-cgb-dmg.png")),
    ...shots("scribbltests/palettely/palettely.gb", 10, { gameboy: "palettely-dmg.png", color: "palettely-cgb.png" }),
    ...shots("scribbltests/scxly/scxly.gb", 10, { gameboy: "scxly-dmg.png", color: "scxly-cgb.png" }),
    ...shots("scribbltests/statcount/statcount-auto.gb", 280, same("statcount_auto-cgb-dmg.png")),
    ...shots("turtle-tests/window_y_trigger/window_y_trigger.gb", 30, same("window_y_trigger.png")),
    ...shots("turtle-tests/window_y_trigger_wx_offscreen/window_y_trigger_wx_offscreen.gb", 30, same("window_y_trigger_wx_offscreen.png")),
  ];
}
