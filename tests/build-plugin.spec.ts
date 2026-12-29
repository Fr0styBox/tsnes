/**
 * Compiling a plugin with `npm run build-plugin`, and the file with the types,
 * which people may copy into a project of their own.
 *
 * `npm run build-plugin` によるプラグインのコンパイルと、型のファイルのテスト。
 * 型のファイルは、自分のプロジェクトにコピーして使う人もいる。
 */

import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import type { ButtonName, Plugin, PluginApi } from "../plugins/tsnes";
import { GcButton } from "../src/cores/gamecube/pad";
import { N64Button } from "../src/cores/n64/n64";
import { Button } from "../src/cores/nes/controller";
import { SnesButton } from "../src/cores/snes/snes";

const folder = mkdtempSync(join(tmpdir(), "tsnes-plugin-"));
afterAll(() => rmSync(folder, { recursive: true }));

function compile(plugin: string): Promise<{ failed: boolean; output: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ["node_modules/vite-node/vite-node.mjs", "scripts/build-plugin.ts", "--", plugin, folder],
      (error, stdout, stderr) => resolve({ failed: error !== null, output: stdout + stderr }),
    );
  });
}

/** Run a compiled plugin's `setup` with as little of an API as it needs.
 *  コンパイルしたプラグインの `setup` を、最低限の API だけを渡して実行する。 */
async function run(file: string, api: object): Promise<ReturnType<Plugin["setup"]>> {
  const text = readFileSync(join(folder, file), "utf8");
  const { default: plugin } = (await import(
    /* @vite-ignore */ `data:text/javascript,${encodeURIComponent(text)}`
  )) as { default: Plugin };
  return plugin.setup(api as PluginApi);
}

it("compiles a plugin that comes with the page", async () => {
  const { failed, output } = await compile("plugins/input-bot.ts");
  expect(output).toContain("wrote ");
  expect(failed).toBe(false);

  let click = (): void => {};
  const pressed: number[] = [];
  const hooks = await run("input-bot.js", {
    frame: () => 0,
    input: { BUTTON: Button, setNext: (_: number, buttons: number) => pressed.push(buttons) },
    tas: { mode: () => "idle" },
    ui: {
      panel: { append() {} },
      log() {},
      el: () => ({ addEventListener: (_: string, f: () => void) => (click = f) }),
    },
  });
  hooks!.onFrame!();
  click();
  hooks!.onFrame!();
  expect(pressed).toEqual([Button.Right | Button.A]);
});

it("puts a plugin from somewhere else, and what it imports, into one file", async () => {
  // The types have to work without the rest of this repository.
  // 型のファイルは、このリポジトリのほかの部分がなくても使えなければならない。
  copyFileSync("plugins/tsnes.ts", join(folder, "tsnes.ts"));
  writeFileSync(join(folder, "lives.ts"), "export const LIVES: number = 0x075a;\n");
  writeFileSync(join(folder, "mine.ts"), `
    import { LIVES } from "./lives";
    import type { Plugin } from "./tsnes";
    export default {
      name: "Mine",
      setup: (api) => ({ onFrame: () => api.mem.write(LIVES, 9) }),
    } satisfies Plugin;
  `);
  expect(await compile(join(folder, "mine.ts"))).toMatchObject({ failed: false });
  const written: number[][] = [];
  const hooks = await run("mine.js", { mem: { write: (...a: number[]) => written.push(a) } });
  hooks!.onFrame!();
  expect(written).toEqual([[0x075a, 9]]);
});

it("refuses a plugin with a mistake, and says where it is", async () => {
  copyFileSync("plugins/tsnes.ts", join(folder, "tsnes.ts"));
  writeFileSync(join(folder, "wrong.ts"), `
    import type { Plugin } from "./tsnes";
    export default {
      name: "Wrong",
      setup: (api) => ({ onFrame: () => api.input.setNext(0, api.input.BUTTON.Rihgt) }),
    } satisfies Plugin;
  `);
  const { failed, output } = await compile(join(folder, "wrong.ts"));
  expect(failed).toBe(true);
  expect(output).toContain("'Rihgt' does not exist");
  expect(output).toContain("wrong.ts");
  expect(existsSync(join(folder, "wrong.js"))).toBe(false);
});

it("has a name for every button of every console", () => {
  // tsc complains if a name is missing here, or if there is one too many.
  // 名前が足りないときも、余分なときも、tsc がエラーにする。
  const names: Record<ButtonName, true> = {
    A: true, B: true, X: true, Y: true, Z: true, L: true, R: true, Start: true, Select: true,
    Up: true, Down: true, Left: true, Right: true,
    CUp: true, CDown: true, CLeft: true, CRight: true, GameShark: true,
  };
  const buttons = [Button, SnesButton, N64Button, GcButton].flatMap((table) => Object.keys(table));
  expect(new Set(buttons)).toEqual(new Set(Object.keys(names)));
});
