/**
 * The plugin manager: what a plugin gets when it is switched on, what is left of
 * it when it is switched off, and when its hooks are called. The page is faked,
 * with just enough DOM for the panels.
 *
 * プラグインマネージャーのテスト。プラグインを有効にしたときに何が渡されるか、
 * 無効にしたときに何が残るか、フックがいつ呼ばれるかを調べる。ページは偽物で、
 * パネルに必要なだけの DOM を備えている。
 */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Plugin, PluginApi } from "../plugins/tsnes";

const saved = new Map<string, { enabled: boolean; source: string; bundled?: string }>();
vi.mock("../src/web/storage", () => ({
  Storage: {
    loadPlugins: async () => [...saved].map(([name, record]) => ({ name, ...record })),
    savePlugin: async ({ name, ...record }: { name: string; enabled: boolean; source: string }) =>
      void saved.set(name, record),
    deletePlugin: async (name: string) => void saved.delete(name),
  },
}));

const { PluginManager } = await import("../src/web/plugins/manager");

class FakeElement {
  children: (FakeElement | string)[] = [];
  parent: FakeElement | null = null;
  style: Record<string, string> = {};
  className = "";
  checked = false;
  private readonly listeners = new Map<string, (() => void)[]>();

  constructor(readonly tag: string) {}

  get textContent(): string {
    return this.children.map((c) => (typeof c === "string" ? c : c.textContent)).join("");
  }
  set textContent(text: string) {
    this.children = [text];
  }
  append(...added: (FakeElement | string)[]): void {
    for (const child of added) {
      if (typeof child !== "string") child.parent = this;
      this.children.push(child);
    }
  }
  appendChild(child: FakeElement): void {
    this.append(child);
  }
  replaceChildren(...added: (FakeElement | string)[]): void {
    this.children = [];
    this.append(...added);
  }
  replaceWith(other: FakeElement): void {
    if (!this.parent) return;
    this.parent.children[this.parent.children.indexOf(this)] = other;
    other.parent = this.parent;
    this.parent = null;
  }
  remove(): void {
    this.parent?.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = null;
  }
  addEventListener(type: string, listener: () => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  /** Like in a browser, it goes on to the elements around this one.
   *  ブラウザと同じように、外側の要素にも伝わる。 */
  fire(type: string): void {
    for (const listener of this.listeners.get(type) ?? []) listener();
    this.parent?.fire(type);
  }

  // For canvases. / canvas 用。
  getContext = (): object => ({ canvas: this, setTransform: (...m: number[]) => (this.transform = m) });
  transform: number[] = [];
  width = 0;
  height = 0;
  getBoundingClientRect = (): object => ({ left: 100, top: 50 });
}

let paused = false;
const picture = { left: 110, top: 80, width: 512, height: 448, columns: 256, rows: 240, crop: 8 };

function makeManager(running = true) {
  const machine = running ? { system: "nes", frameCount: () => 0 } : null;
  const bridge = { getMachine: () => machine, isPaused: () => paused, picture: () => machine && picture };
  const manager = new PluginManager(bridge as never);
  const column = new FakeElement("div");
  const overlay = new FakeElement("div");
  manager.attachColumn(column as never);
  manager.attachOverlay(overlay as never);
  return { manager, column, overlay };
}

beforeEach(() => {
  saved.clear();
  paused = false;
  vi.stubGlobal("document", { createElement: (tag: string) => new FakeElement(tag) });
  vi.stubGlobal("devicePixelRatio", 2);
  vi.stubGlobal("ResizeObserver", class {
    observe(): void {}
  });
  vi.spyOn(console, "error").mockImplementation(() => {}); // failing plugins are logged / エラーになったプラグインは記録される
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Counts frames in its panel. / パネルの中でフレームを数える。 */
const counter: Plugin = {
  name: "Counter",
  setup({ ui }) {
    let frames = 0;
    const text = ui.el("span", {}, "0");
    ui.panel.append(text);
    return { onFrame: () => void (text.textContent = String(++frames)) };
  },
};

it("starts over when switched off and on, with one panel", async () => {
  const { manager } = makeManager();
  const p = await manager.add(counter);
  manager.dispatchFrame();
  manager.dispatchFrame();
  expect(p.body.textContent).toBe("2");
  await manager.setEnabled(p, false);
  manager.dispatchFrame();
  expect(p.body.textContent).toBe("");
  expect(saved.get("Counter")!.enabled).toBe(false);
  await manager.setEnabled(p, true);
  expect(p.body.textContent).toBe("0");
  manager.dispatchFrame();
  expect(p.body.textContent).toBe("1");
});

it.each(["input-bot", "memory-watch", "smb-tracker"])("%s has the same panel each time", async (name) => {
  const { manager } = makeManager(false);
  await manager.loadBundled(name);
  const [p] = manager.plugins;
  expect(p.error).toBeNull();
  const before = p.body.textContent;
  expect(before).not.toBe("");
  await manager.setEnabled(p, false);
  await manager.setEnabled(p, true);
  expect(p.body.textContent).toBe(before);
});

it("offers every plugin in the folder, without the file with the types", () => {
  const { names } = makeManager().manager.bundled;
  expect(names).toEqual(expect.arrayContaining(["alttp-tracker", "input-bot", "memory-watch", "smb-tracker"]));
  expect(names).not.toContain("tsnes");
});

it("undoes what a plugin did if it is switched off during setup", async () => {
  const { manager } = makeManager();
  let finish = (): void => {};
  const calls: string[] = [];
  const adding = manager.add({
    name: "Slow",
    async setup(api) {
      api.onCleanup(() => calls.push("first cleanup"));
      await new Promise<void>((resolve) => (finish = resolve));
      api.onCleanup(() => calls.push("second cleanup"));
      return { onRomLoad: () => calls.push("rom"), onFrame: () => calls.push("frame") };
    },
  });
  const [p] = manager.plugins;
  manager.dispatchFrame();
  await manager.setEnabled(p, false);
  expect(calls).toEqual(["first cleanup"]);
  finish();
  await adding;
  manager.dispatchFrame();
  expect(calls).toEqual(["first cleanup", "second cleanup"]);
  expect(p.enabled).toBe(false);
});

it("names a hook that doesn't exist", async () => {
  const { manager } = makeManager();
  const setup = (() => ({ onFrame() {}, onRomload() {} })) as Plugin["setup"];
  const p = await manager.add({ name: "Typo", setup });
  expect(p.error).toBe('there is no hook "onRomload"');
  expect(p.enabled).toBe(false);
});

it("disables only the plugin that throws, and keeps its panel", async () => {
  const { manager } = makeManager();
  const cleaned = vi.fn();
  const bad = await manager.add({
    name: "Bad",
    setup(api) {
      api.onCleanup(cleaned);
      api.ui.panel.append("almost");
      return {
        onFrame() {
          throw new Error("oops");
        },
      };
    },
  });
  const good = await manager.add(counter);
  manager.dispatchFrame();
  manager.dispatchFrame();
  expect([bad.enabled, bad.error, bad.body.textContent]).toEqual([false, "oops", "almost"]);
  expect(cleaned).toHaveBeenCalledTimes(1);
  expect(good.body.textContent).toBe("2");
});

it("onRomLoad comes after setup, if there is a game", async () => {
  for (const running of [true, false]) {
    const calls: string[] = [];
    await makeManager(running).manager.add({
      name: "Order",
      async setup() {
        await null;
        calls.push("setup");
        return { onRomLoad: () => void calls.push("rom") };
      },
    });
    expect(calls).toEqual(running ? ["setup", "rom"] : ["setup"]);
  }
});

it("onDraw gets the game's pixels as its unit, on a canvas over the picture", async () => {
  const { manager, overlay } = makeManager();
  const onDraw = vi.fn();
  const p = await manager.add({ name: "Boxes", setup: () => ({ onDraw }) });
  expect(overlay.children).toHaveLength(0);
  manager.dispatchDraw();
  manager.dispatchDraw();
  expect(overlay.children).toHaveLength(1);
  const canvas = overlay.children[0] as FakeElement;
  expect(canvas.style).toEqual({ left: "10px", top: "30px", width: "512px", height: "448px" });
  expect([canvas.width, canvas.height]).toEqual([1024, 896]);
  // Row 8 is the first that can be seen. / 見える最初の行は 8 行目。
  expect(canvas.transform).toEqual([4, 0, 0, 4, 0, -32]);
  expect(onDraw).toHaveBeenLastCalledWith(expect.objectContaining({ canvas }), 256, 240);
  await manager.setEnabled(p, false);
  expect(overlay.children).toHaveLength(0);
});

it("a click in the panel draws again, but only while the game is paused", async () => {
  const { manager } = makeManager();
  const drawn: boolean[] = [];
  let show = false;
  let button!: FakeElement;
  await manager.add({
    name: "Switch",
    setup({ ui }) {
      const made = ui.el("button");
      made.addEventListener("click", () => (show = !show));
      ui.panel.append(made);
      button = made as unknown as FakeElement;
      return { onDraw: () => void drawn.push(show) };
    },
  });
  button.fire("click");
  expect(drawn).toEqual([]);
  paused = true;
  button.fire("click");
  button.fire("click");
  expect(drawn).toEqual([false, true]);
});

it("replaces a plugin that was edited, and leaves the others alone", async () => {
  const { manager } = makeManager();
  const files: Record<string, Plugin> = { counter, other: { ...counter, name: "Other" } };
  const list = () => ({ names: Object.keys(files), load: async (name: string) => files[name] });
  manager.bundled = list();
  await manager.loadBundled("counter");
  await manager.loadBundled("other");
  manager.dispatchFrame();
  files.counter = { name: "Counter", setup: ({ ui }) => void ui.panel.append("new") };
  await (manager as unknown as { reload(changed: object): Promise<void> }).reload(list());
  expect(manager.plugins.map((p) => p.body.textContent)).toEqual(["new", "1"]);
});

it("opens plugins of the first version, also from last time", async () => {
  // Node can't import Blob URLs. / Node は Blob URL を import できない。
  vi.stubGlobal("Blob", class {
    constructor(readonly parts: string[]) {}
  });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  vi.spyOn(URL, "createObjectURL").mockImplementation(
    (blob) => `data:text/javascript,${encodeURIComponent((blob as unknown as { parts: string[] }).parts[0])}`,
  );
  const source = `export default {
    name: "Old",
    frames: 0,
    onLoad(api) { this.text = api.ui.el("div", {}, "ready"); api.ui.panel.appendChild(this.text); },
    onFrame(api) { this.text.textContent = api.system() + ++this.frames; },
    onUnload() { this.text.textContent = "bye"; },
  };`;
  const first = makeManager().manager;
  await first.loadFromSource(source, "old.js");
  expect(saved.get("Old")).toMatchObject({ enabled: true, source });
  const { manager } = makeManager();
  await manager.restore();
  const [p] = manager.plugins;
  expect(p.body.textContent).toBe("ready");
  manager.dispatchFrame();
  const { body } = p;
  expect(body.textContent).toMatch(/^nes\d+$/);
  await manager.setEnabled(p, false);
  expect(body.textContent).toBe("bye");
  await expect(manager.loadFromSource("export const x = 1", "x.js")).rejects.toThrow(/export default/);
});

it("passes missing texts over, as JavaScript plugins may have them", async () => {
  const { manager } = makeManager();
  const setup = ({ ui }: PluginApi): void => void ui.panel.append(ui.el("div", undefined, "a", undefined as never, "b"));
  expect((await manager.add({ name: "Texts", setup })).body.textContent).toBe("ab");
});
