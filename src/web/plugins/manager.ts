/**
 * Plugin manager: loads plugins, owns the DOM of their panels, calls their
 * hooks, and makes sure that a faulty one can't stop the emulator.
 *
 * Loading: the plugins that come with the page are modules like any other (see
 * bundled.ts). One that the user opens arrives as JavaScript source text, from
 * the file picker or from IndexedDB on startup. We wrap it in a Blob URL and
 * `import()` it. That makes it a real ES module, too, so it can use exports,
 * top-level helpers, and even `import` other URLs.
 *
 * Switching on: each time, `setup` gets a new API object and an empty panel, and
 * returns new hooks. All of that is a `Run`. Switching off throws it away, so
 * nothing of it can leak into the next one.
 *
 * Errors: every call into a plugin is wrapped. If it throws, the error is shown
 * on the plugin's card and the plugin is disabled. The host's only contact with
 * plugins are the `dispatch` methods, which do nothing when none is enabled.
 *
 * プラグインマネージャー。プラグインを読み込み、パネルの DOM を管理し、フックを
 * 呼び出す。問題のあるプラグインがエミュレーターまで止めてしまわないようにも
 * する。
 *
 * 読み込み: ページに付属するプラグインは、ほかと同じ普通のモジュール（bundled.ts
 * を参照）。ユーザーが開いたものは、JavaScript のソースコードの文字列として届く
 * （ファイル選択、または起動時の IndexedDB から）。これを Blob URL に包んで
 * `import()` する。こちらも本物の ES モジュールになるので、export やトップレベル
 * の補助関数を使え、ほかの URL を `import` することさえできる。
 *
 * 有効化: そのたびに、`setup` は新しい API オブジェクトと空のパネルを受け取り、
 * 新しいフックを返す。これらをまとめたものが `Run`。無効にすると丸ごと捨てるの
 * で、次に有効にしたときに何かが残っていることはない。
 *
 * エラー: プラグインの呼び出しは、すべて例外を捕まえるように包んである。例外が
 * 起きたら、プラグインのカードにエラーを表示し、そのプラグインを無効にする。
 * ホストがプラグインと接するのは `dispatch` で始まるメソッドだけで、有効な
 * プラグインがなければ何もしない。
 */

import type { Plugin, PluginHooks, PluginUi } from "../../../plugins/tsnes";
import { Storage } from "../storage";
import { createPluginApi, type PluginHostBridge } from "./api";
import { type Bundled, bundled, onBundledChange } from "./bundled";
import { fromLegacy, type LegacyPlugin } from "./legacy";
import { Layer } from "./overlay";

/** What belongs to a plugin from being switched on until it is switched off.
 *  プラグインが有効になってから無効になるまでの間に属するもの。 */
interface Run {
  /** Empty until `setup` is done. / `setup` が終わるまでは空。 */
  hooks: PluginHooks;
  readonly cleanups: Array<() => void>;
  /** Made when it first draws over the game.
   *  ゲームの上に初めて描くときに作られる。 */
  layer: Layer | null;
}

/** A plugin with its state and the DOM elements of its card.
 *  プラグインと、その状態、カードの DOM 要素。 */
interface LoadedPlugin {
  readonly name: string;
  readonly plugin: Plugin;
  /** For one that the user opened: its text, to store it.
   *  ユーザーが開いたものの場合: 保存しておくためのソースコード。 */
  readonly source: string;
  /** For one that comes with the page: its file name.
   *  ページに付属するものの場合: ファイル名。 */
  readonly bundled?: string;
  /** Null while it is switched off. / 無効の間は null。 */
  run: Run | null;
  readonly enabled: boolean;
  error: string | null;
  readonly card: HTMLElement;
  body: HTMLElement;
  readonly errorEl: HTMLElement;
  readonly toggleEl: HTMLInputElement;
}

/** A misspelled hook would just never be called, and TypeScript only notices if
 *  there is no correct one beside it.
 *  フックの名前を間違えると、ただ呼ばれないだけになる。TypeScript が気づくのは、
 *  正しいものがほかに 1 つもないときだけ。 */
const HOOKS: Readonly<Record<keyof PluginHooks, true>> = {
  onRomLoad: true, onFrame: true, onStateLoad: true, onDraw: true,
};
function checkHooks(hooks: PluginHooks): PluginHooks {
  for (const name of Object.keys(hooks)) {
    if (!(name in HOOKS)) throw new Error(`there is no hook "${name}"`);
  }
  return hooks;
}

/** Turn source text into a plugin. / ソースコードの文字列をプラグインにする。 */
async function importSource(source: string): Promise<Plugin> {
  // A Blob URL gives the text an address that import() can load. It is only
  // needed until the import is done.
  // Blob URL を使うと、文字列に import()で読み込めるアドレスを付けられる。
  // import が終われば不要になる。
  const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
  try {
    const { default: found } = (await import(/* @vite-ignore */ url)) as {
      default?: Plugin | LegacyPlugin;
    };
    if (!found || typeof found !== "object") {
      throw new Error("plugin must `export default { name, setup }`");
    }
    return "setup" in found ? found : fromLegacy(found);
  } finally {
    URL.revokeObjectURL(url);
  }
}

export class PluginManager {
  readonly plugins: LoadedPlugin[] = [];
  /** The plugins that come with the page. / ページに付属するプラグイン。 */
  bundled: Bundled = bundled;
  /** The column element plugins' cards live in (provided by the app).
   *  プラグインのカードを並べる列の要素（アプリから渡される）。 */
  private column: HTMLElement | null = null;
  /** The element over the game that plugins' drawings go into.
   *  ゲームの上に重なっていて、プラグインの絵を入れる要素。 */
  private overlay: HTMLElement | null = null;
  onChange: () => void = () => {};

  constructor(
    private bridge: PluginHostBridge,
    private compact = false,
  ) {
    onBundledChange((changed) => void this.reload(changed));
  }

  attachColumn(el: HTMLElement): void {
    this.column = el;
    for (const p of this.plugins) el.appendChild(p.card);
  }

  attachOverlay(el: HTMLElement): void {
    this.overlay = el;
    // Its size changes with everything that moves the game's picture: the
    // window, or the column beside it.
    // ウィンドウの大きさや横の列など、ゲームの画像の位置を変えるものがあれば、こ
    // の要素の大きさも変わる。
    new ResizeObserver(() => this.redrawIfPaused()).observe(el);
  }

  get activeCount(): number {
    return this.plugins.filter((p) => p.enabled).length;
  }

  get anyActive(): boolean {
    return this.plugins.some((p) => p.enabled);
  }

  /** Restore persisted plugins (called once at startup).
   *  保存してあるプラグインを復元する（起動時に 1 回呼ばれる）。 */
  async restore(): Promise<void> {
    for (const rec of await Storage.loadPlugins()) {
      try {
        // Records of bundled plugins may still contain a source text, from when
        // those were stored, too. It is out of date and ignored. (The oldest
        // records don't say `bundled`: only the ALTTP tracker is assumed.)
        // 付属のプラグインの記録に、ソースコードが残っている場合がある。以前は
        // それも保存していたため。古くなっているので使わない。（最も古い記録に
        // は `bundled` がなく、ALTTP トラッカーだけを付属のプラグインとみなす。）
        const file = rec.bundled ?? (rec.name === "ALTTP Tracker" ? "alttp-tracker" : undefined);
        if (file) await this.loadBundled(file, rec.enabled);
        else await this.loadFromSource(rec.source, rec.name, rec.enabled);
      } catch (e) {
        console.error(`plugin "${rec.name}" failed to restore:`, e);
      }
    }
    this.onChange();
  }

  /** Load one of the plugins that come with the page, by file name.
   *  付属のプラグインを、ファイル名を指定して読み込む。 */
  async loadBundled(file: string, enabled = true): Promise<void> {
    await this.add(await this.bundled.load(file), { fallbackName: file, enabled, bundled: file });
  }

  /** Load a plugin from its JavaScript source text.
   *  JavaScript のソースコードの文字列からプラグインを読み込む。 */
  async loadFromSource(source: string, fallbackName: string, enabled = true): Promise<void> {
    await this.add(await importSource(source), { fallbackName, enabled, source });
  }

  /** The dev server has new versions of some plugins. One that hasn't changed is
   *  still the same object.
   *  開発サーバーで、いくつかのプラグインが新しくなった。変わっていないものは、
   *  同じオブジェクトのまま。 */
  private async reload(changed: Bundled): Promise<void> {
    this.bundled = changed;
    for (const old of [...this.plugins]) {
      if (!old.bundled || !changed.names.includes(old.bundled)) continue;
      try {
        const plugin = await changed.load(old.bundled);
        if (plugin === old.plugin) continue;
        if (plugin.name !== old.name) this.removeAt(this.plugins.indexOf(old));
        // One that failed gets another chance: maybe that was just fixed.
        // エラーで止まっていたものも、もう一度動かす。今の変更で直ったかもしれ
        // ない。
        const enabled = old.enabled || old.error !== null;
        await this.add(plugin, { fallbackName: old.bundled, enabled, bundled: old.bundled });
      } catch (e) {
        console.error(`plugin "${old.name}" failed to reload:`, e);
      }
    }
    this.onChange();
  }

  /** Give a plugin a card, and switch it on if wanted. It takes the place of one
   *  with the same name.
   *  プラグインのカードを作り、必要なら有効にする。同じ名前のものがあれば、それ
   *  と置き換わる。 */
  async add(
    plugin: Plugin,
    { fallbackName = "plugin", enabled = true, source = "", bundled }: {
      fallbackName?: string; enabled?: boolean; source?: string; bundled?: string;
    } = {},
  ): Promise<LoadedPlugin> {
    const name = plugin.name || fallbackName;
    const added: LoadedPlugin = {
      name, plugin, source, bundled,
      run: null,
      get enabled() {
        return this.run !== null;
      },
      error: null,
      ...this.buildCard(name, plugin.description),
    };
    added.toggleEl.addEventListener("change", () => {
      void this.setEnabled(added, added.toggleEl.checked);
    });

    const at = this.plugins.findIndex((p) => p.name === name);
    if (at >= 0) {
      const old = this.plugins[at];
      this.stop(old);
      old.card.replaceWith(added.card);
      this.plugins[at] = added;
    } else {
      this.plugins.push(added);
      this.column?.appendChild(added.card);
    }

    if (enabled) await this.start(added);
    this.remember(added);
    this.onChange();
    return added;
  }

  // Switch a plugin on or off, and remember the choice.
  // プラグインのオンとオフを切り替え、選択を保存する。
  async setEnabled(p: LoadedPlugin, on: boolean): Promise<void> {
    if (p.enabled === on) return;
    if (on) await this.start(p);
    else this.stop(p);
    this.remember(p);
    this.onChange();
  }

  removeAt(index: number): void {
    const p = this.plugins[index];
    if (!p) return;
    this.stop(p);
    p.card.remove();
    this.plugins.splice(index, 1);
    void Storage.deletePlugin(p.name);
    this.onChange();
  }

  private remember({ name, source, enabled, bundled }: LoadedPlugin): void {
    void Storage.savePlugin({ name, source, enabled, bundled });
  }

  // ---- running a plugin / プラグインを動かす ----------------------------------

  private async start(p: LoadedPlugin): Promise<void> {
    const run: Run = { hooks: {}, cleanups: [], layer: null };
    p.run = run;
    p.toggleEl.checked = true;
    p.error = null;
    p.errorEl.textContent = "";
    this.newBody(p);
    try {
      const api = createPluginApi(this.bridge, p.name, this.buildUi(p.body), run.cleanups);
      const hooks = checkHooks((await p.plugin.setup(api)) ?? {});
      // It may have been switched off while `setup` was waiting for something.
      // Then undo what it did since.
      // `setup` が何かを待っている間に、無効にされたかもしれない。その場合は、
      // それ以降にしたことを元に戻す。
      if (p.run !== run) {
        this.cleanUp(p, run);
        return;
      }
      run.hooks = hooks;
      // If a ROM is already running, tell the plugin now.
      // すでに ROM が動いていれば、すぐにプラグインに知らせる。
      if (this.bridge.getMachine()) hooks.onRomLoad?.();
      this.redrawIfPaused();
    } catch (e) {
      if (p.run === run) this.fail(p, e);
      else this.cleanUp(p, run);
    }
  }

  private stop(p: LoadedPlugin): void {
    if (p.run) this.cleanUp(p, p.run);
    p.run = null;
    p.toggleEl.checked = false;
    this.newBody(p);
  }

  /** The panel stays as it was: what it shows may help to find the mistake.
   *  パネルはそのまま残す。表示されている内容が、間違いを探す手がかりになるかも
   *  しれないため。 */
  private fail(p: LoadedPlugin, e: unknown): void {
    if (p.run) this.cleanUp(p, p.run);
    p.run = null;
    p.toggleEl.checked = false;
    p.error = e instanceof Error ? e.message : String(e);
    p.errorEl.textContent = `error: ${p.error} (disabled, re-enable to retry)`;
    console.error(`plugin "${p.name}":`, e);
    this.onChange();
  }

  // Undo what the plugin registered through its API (timers, listeners), and
  // remove what it drew.
  // プラグインが API を通して登録したもの（タイマー、イベントリスナー）を元に
  // 戻し、描いたものを消す。
  private cleanUp(p: LoadedPlugin, run: Run): void {
    run.layer?.remove();
    run.layer = null;
    for (const fn of run.cleanups.splice(0)) {
      try {
        fn();
      } catch (e) {
        // A cleanup that fails must not affect the emulator.
        // 後片付けに失敗しても、エミュレーターに影響を与えてはならない。
        console.error(`plugin "${p.name}", cleaning up:`, e);
      }
    }
  }

  // ---- called by the host / ホストから呼ばれるもの ------------------------------

  /** After every emulated frame. It runs so often that it has to return quickly
   *  if there is nothing to do.
   *  1 フレームのエミュレーションが終わるたびに呼ばれる。呼ばれる回数が多いの
   *  で、することがなければすぐに戻る。 */
  dispatchFrame(): void {
    this.dispatch("onFrame");
  }

  /** A ROM was loaded. / ROM が読み込まれた。 */
  dispatchRomLoad(): void {
    this.dispatch("onRomLoad");
  }

  /** The player loaded a savestate, and memory can be read.
   *  プレイヤーがステートセーブを読み込んだ。メモリを読める状態になっている。 */
  dispatchStateLoad(): void {
    this.dispatch("onStateLoad");
  }

  /** The game's picture is new, or somewhere else on the page.
   *  ゲームの画像が新しくなったか、ページ上の位置が変わった。 */
  dispatchDraw(): void {
    const { overlay } = this;
    if (!overlay || !this.plugins.some((p) => p.run?.hooks.onDraw)) return;
    const area = this.bridge.picture();
    if (!area?.width) return;
    for (const p of this.plugins) {
      if (!p.run?.hooks.onDraw) continue;
      try {
        p.run.layer ??= new Layer(overlay);
        p.run.hooks.onDraw(p.run.layer.begin(area), area.columns, area.rows);
      } catch (e) {
        this.fail(p, e);
      }
    }
  }

  /** While the game runs, the next picture comes soon anyway.
   *  ゲームが動いている間は、どのみちすぐに次の画像が来る。 */
  private readonly redrawIfPaused = (): void => {
    if (this.bridge.isPaused()) this.dispatchDraw();
  };

  private dispatch(hook: "onFrame" | "onRomLoad" | "onStateLoad"): void {
    for (let i = 0; i < this.plugins.length; i++) {
      const p = this.plugins[i];
      if (!p.run) continue;
      try {
        p.run.hooks[hook]?.();
      } catch (e) {
        this.fail(p, e);
      }
    }
  }

  // ---- DOM of cards and panels / カードとパネルの DOM -----------------------------
  // This is done without Preact on purpose: plugins own their DOM, so the whole
  // column lives outside Preact's render tree.
  // あえて Preact を使っていない。DOM はプラグインのものなので、この列全体を
  // Preact の描画ツリーの外に置く。

  private buildCard(name: string, description?: string) {
    const card = document.createElement("div");
    card.className = "plugin-card";

    const header = document.createElement("div");
    header.className = "plugin-card-header";

    const toggleEl = document.createElement("input");
    toggleEl.type = "checkbox";
    toggleEl.title = "enable/disable";

    const title = document.createElement("span");
    title.className = "plugin-card-title";
    title.textContent = name;
    if (description) title.title = description;

    const remove = document.createElement("button");
    remove.className = "btn plugin-card-remove";
    remove.textContent = "✕";
    remove.title = "remove plugin";
    remove.addEventListener("click", () => {
      this.removeAt(this.plugins.findIndex((p) => p.card === card));
    });

    header.append(toggleEl, title, remove);

    const errorEl = document.createElement("div");
    errorEl.className = "plugin-card-error";

    const body = document.createElement("div");
    body.className = "plugin-card-body";

    card.append(header, errorEl, body);
    return { card, body, errorEl, toggleEl };
  }

  /** Put an empty panel in the card. A `setup` that is still busy keeps the old
   *  one, where nobody sees what it adds.
   *  カードに空のパネルを入れる。まだ動いている `setup` があれば、古いパネルを使
   *  い続けるので、そこに何を追加しても表示されない。 */
  private newBody(p: LoadedPlugin): void {
    const body = document.createElement("div");
    body.className = "plugin-card-body";
    // Whatever was clicked may change what the plugin draws. This runs after the
    // plugin's own listeners, because events go from the inside to the outside.
    // クリックされたものによって、プラグインの描く内容が変わるかもしれない。
    // イベントは内側から外側へ伝わるので、これはプラグイン自身のリスナーの後に
    // 実行される。
    body.addEventListener("click", this.redrawIfPaused);
    body.addEventListener("change", this.redrawIfPaused);
    p.body.replaceWith(body);
    p.body = body;
  }

  // The `ui` object a plugin receives: its panel, and small helpers to fill
  // it.
  // プラグインに渡される `ui` オブジェクト。専用のパネルと、そこに中身を入れる
  // ための小さな補助関数を持つ。
  private buildUi(body: HTMLElement): PluginUi {
    let logEl: HTMLElement | null = null;
    return {
      panel: body,
      compact: this.compact,
      el(tag, attributes, ...children) {
        const e = document.createElement(tag);
        // (Assigning a string to `style` sets its CSS text.)
        // （`style` に文字列を代入すると、CSS のテキストが設定される。）
        if (attributes) Object.assign(e, attributes);
        // JavaScript plugins may pass undefined where a text is missing.
        // JavaScript のプラグインは、文字がないときに undefined を渡すことがある。
        e.append(...children.filter((child) => child !== undefined));
        return e;
      },
      log(message) {
        if (!logEl) {
          logEl = document.createElement("div");
          logEl.className = "plugin-log";
          body.appendChild(logEl);
        }
        const line = document.createElement("div");
        line.textContent = message;
        logEl.appendChild(line);
        while (logEl.childNodes.length > 100) logEl.firstChild?.remove();
        logEl.scrollTop = logEl.scrollHeight;
      },
    };
  }
}
