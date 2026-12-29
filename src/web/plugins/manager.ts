/**
 * Plugin manager: loads plugin modules, owns the DOM of their panels, calls
 * their lifecycle hooks, and makes sure that a faulty script can't stop the
 * emulator.
 *
 * Loading: a plugin arrives as JavaScript source text (from the file picker,
 * from fetching an example, or from IndexedDB on startup). We wrap it in a Blob
 * URL and `import()` it. That makes it a real ES module, so plugins can use
 * exports, top-level helpers, and even `import` other URLs.
 *
 * Errors: every call into a plugin is wrapped. If it throws, the error is shown
 * on the plugin's card and the plugin is disabled. The emulation loop's only
 * contact with plugins is `dispatchFrame()`, which does nothing when none is
 * enabled.
 *
 * プラグインマネージャー。プラグインのモジュールを読み込み、パネルの DOM を管理
 * し、ライフサイクルのフックを呼び出す。問題のあるスクリプトがエミュレーター
 * まで止めてしまわないようにもする。
 *
 * 読み込み: プラグインは JavaScript のソースコードの文字列として届く（ファイル
 * 選択、サンプルの取得、起動時の IndexedDB のいずれか）。これを Blob URL に包
 * んで `import()` する。本物の ES モジュールになるので、プラグインは export や
 * トップレベルの補助関数を使え、ほかの URL を `import` することさえできる。
 *
 * エラー: プラグインの呼び出しは、すべて例外を捕まえるように包んである。例外が
 * 起きたら、プラグインのカードにエラーを表示し、そのプラグインを無効にする。
 * エミュレーションのループがプラグインと接するのは `dispatchFrame()` だけで、
 * 有効なプラグインがなければ何もしない。
 */

import {
  createPluginApi,
  type PluginApi,
  type PluginHostBridge,
  type PluginUi,
  type TsnesPlugin,
} from "./api";
import { Storage } from "../storage";

/** A plugin with its state and the DOM elements of its card.
 *  プラグインと、その状態、カードの DOM 要素。 */
interface LoadedPlugin {
  name: string;
  source: string;
  instance: TsnesPlugin;
  api: PluginApi;
  enabled: boolean;
  error: string | null;
  card: HTMLElement;
  body: HTMLElement;
  errorEl: HTMLElement;
  toggleEl: HTMLInputElement;
  cleanups: Array<() => void>;
  bundled?: string;
}

/** Fetch a plugin we ship (public/plugins/<file>.js).
 *  このアプリに付属するプラグイン（public/plugins/<file>.js）を取得する。 */
async function fetchBundled(file: string): Promise<string> {
  const res = await fetch(`${import.meta.env.BASE_URL}plugins/${file}.js`, {
    cache: "no-cache",
  });
  // A missing file may come back as the app's index.html with a 200.
  // ファイルがない場合でも、アプリの index.html がステータス 200 で返ってくる
  // ことがある。
  if (!res.ok || !res.headers.get("content-type")?.includes("javascript")) {
    throw new Error(`couldn't fetch example "${file}"`);
  }
  return res.text();
}

export class PluginManager {
  readonly plugins: LoadedPlugin[] = [];
  /** The column element plugins' cards live in (provided by the app).
   *  プラグインのカードを並べる列の要素（アプリから渡される）。 */
  private column: HTMLElement | null = null;
  onChange: () => void = () => {};

  constructor(
    private bridge: PluginHostBridge,
    private compact = false,
  ) {}

  attachColumn(el: HTMLElement): void {
    this.column = el;
    for (const p of this.plugins) el.appendChild(p.card);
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
        // The stored source is a snapshot from the day it was added. For
        // plugins we ship, prefer the current file, or updates would
        // never reach anyone who had already loaded one. (Records from
        // before `bundled` existed: only the ALTTP tracker is assumed.)
        // 保存されているソースは、追加した日の時点のもの。付属のプラグインでは
        // 今のファイルを優先する。そうしないと、一度でも読み込んだ人には更新が
        // 届かない。（`bundled` がなかった頃の記録では、ALTTP トラッカーだけを
        // 付属のプラグインとみなす。）
        const bundled =
          rec.bundled ?? (rec.name === "ALTTP Tracker" ? "alttp-tracker" : undefined);
        const source = bundled
          ? await fetchBundled(bundled).catch(() => rec.source)
          : rec.source;
        const changed = source !== rec.source || bundled !== rec.bundled;
        await this.loadFromSource(source, rec.name, rec.enabled, changed, bundled);
      } catch (e) {
        console.error(`plugin "${rec.name}" failed to restore:`, e);
      }
    }
    this.onChange();
  }

  /** Load one of the plugins we ship, by file name.
   *  付属のプラグインを、ファイル名を指定して読み込む。 */
  async loadBundled(file: string): Promise<void> {
    await this.loadFromSource(await fetchBundled(file), file, true, true, file);
  }

  /**
   * Compile + register a plugin from source text. `persist` is false
   * during startup restore (the record already exists).
   *
   * ソースコードの文字列からプラグインをコンパイルして登録する。起動時の復元
   * では、記録がすでにあるので `persist` は false。
   */
  async loadFromSource(
    source: string,
    fallbackName: string,
    enabled = true,
    persist = true,
    bundled?: string,
  ): Promise<LoadedPlugin> {
    // A Blob URL gives the text an address that import() can load. It is only
    // needed until the import is done.
    // Blob URL を使うと、文字列に import()で読み込めるアドレスを付けられる。
    // import が終われば不要になる。
    const url = URL.createObjectURL(
      new Blob([source], { type: "text/javascript" }),
    );
    let instance: TsnesPlugin;
    try {
      const mod = (await import(/* @vite-ignore */ url)) as {
        default?: TsnesPlugin;
      };
      if (!mod.default || typeof mod.default !== "object") {
        throw new Error("plugin must `export default { name, ... }`");
      }
      instance = mod.default;
    } finally {
      URL.revokeObjectURL(url);
    }

    const name = instance.name || fallbackName;
    // Reloading a plugin with the same name replaces it.
    // 同じ名前のプラグインを読み込み直すと、前のものと置き換わる。
    const existing = this.plugins.findIndex((p) => p.name === name);
    if (existing >= 0) this.removeAt(existing, false);

    const { card, body, errorEl, toggleEl } = this.buildCard(name, instance);
    const cleanups: Array<() => void> = [];
    const ui = this.buildUi(body);
    const api = createPluginApi(this.bridge, name, ui, cleanups);

    const plugin: LoadedPlugin = {
      name,
      source,
      instance,
      api,
      enabled: false,
      error: null,
      card,
      body,
      errorEl,
      toggleEl,
      cleanups,
      bundled,
    };
    this.plugins.push(plugin);
    this.column?.appendChild(card);

    toggleEl.addEventListener("change", () => {
      void this.setEnabled(plugin, toggleEl.checked);
    });

    if (enabled) await this.setEnabled(plugin, true);
    if (persist) {
      void Storage.savePlugin({ name, source, enabled: plugin.enabled, bundled });
    }
    this.onChange();
    return plugin;
  }

  // Switch a plugin on or off: run its lifecycle hooks and remember the
  // choice.
  // プラグインのオンとオフを切り替える。ライフサイクルのフックを実行し、選択を
  // 保存する。
  async setEnabled(plugin: LoadedPlugin, on: boolean): Promise<void> {
    if (plugin.enabled === on) return;
    if (on) {
      plugin.error = null;
      plugin.errorEl.textContent = "";
      plugin.enabled = true;
      await this.guard(plugin, async () => {
        await plugin.instance.onLoad?.(plugin.api);
        // Convenience: if a ROM is already running, tell the plugin now.
        // すでに ROM が動いていれば、すぐにプラグインに知らせる。
        if (this.bridge.getMachine()) plugin.instance.onRomLoad?.(plugin.api);
      });
    } else {
      this.guardSync(plugin, () => plugin.instance.onUnload?.(plugin.api));
      this.runCleanups(plugin);
      plugin.enabled = false;
    }
    plugin.toggleEl.checked = plugin.enabled;
    void Storage.savePlugin({
      name: plugin.name,
      source: plugin.source,
      enabled: plugin.enabled,
      bundled: plugin.bundled,
    });
    this.onChange();
  }

  removeAt(index: number, persist = true): void {
    const plugin = this.plugins[index];
    if (!plugin) return;
    if (plugin.enabled) {
      this.guardSync(plugin, () => plugin.instance.onUnload?.(plugin.api));
      this.runCleanups(plugin);
    }
    plugin.card.remove();
    this.plugins.splice(index, 1);
    if (persist) void Storage.deletePlugin(plugin.name);
    this.onChange();
  }

  /** Host hook: after every emulated frame. It runs so often that it has to
   *  return quickly if there is nothing to do.
   *  ホストのフック: 1 フレームのエミュレーションが終わるたびに呼ばれる。
   *  呼ばれる回数が多いので、することがなければすぐに戻る。 */
  dispatchFrame(): void {
    for (let i = 0; i < this.plugins.length; i++) {
      const p = this.plugins[i];
      if (!p.enabled || !p.instance.onFrame) continue;
      this.guardSync(p, () => p.instance.onFrame!(p.api));
    }
  }

  /** Host hook: a ROM was loaded. / ホストのフック: ROM が読み込まれた。 */
  dispatchRomLoad(): void {
    for (const p of this.plugins) {
      if (!p.enabled) continue;
      this.guardSync(p, () => p.instance.onRomLoad?.(p.api));
    }
  }

  // ---- errors in plugins / プラグインのエラー ---------------------------

  private async guard(p: LoadedPlugin, fn: () => unknown): Promise<void> {
    try {
      await fn();
    } catch (e) {
      this.fail(p, e);
    }
  }

  private guardSync(p: LoadedPlugin, fn: () => unknown): void {
    try {
      fn();
    } catch (e) {
      this.fail(p, e);
    }
  }

  private fail(p: LoadedPlugin, e: unknown): void {
    p.error = e instanceof Error ? e.message : String(e);
    p.enabled = false;
    p.toggleEl.checked = false;
    p.errorEl.textContent = `error: ${p.error} (disabled, re-enable to retry)`;
    this.runCleanups(p);
    console.error(`plugin "${p.name}":`, e);
    this.onChange();
  }

  // Undo what the plugin registered through its API (timers, listeners).
  // プラグインが API を通して登録したもの（タイマー、イベントリスナー）を元に
  // 戻す。
  private runCleanups(p: LoadedPlugin): void {
    for (const fn of p.cleanups.splice(0)) {
      try {
        fn();
      } catch {
        // A cleanup that fails must not affect the emulator.
        // 後片付けに失敗しても、エミュレーターに影響を与えてはならない。
      }
    }
  }

  // ---- DOM of cards and panels / カードとパネルの DOM -----------------------------
  // This is done without Preact on purpose: plugins own their DOM, so the whole
  // column lives outside Preact's render tree.
  // あえて Preact を使っていない。DOM はプラグインのものなので、この列全体を
  // Preact の描画ツリーの外に置く。

  private buildCard(name: string, instance: TsnesPlugin) {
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
    if (instance.description) title.title = instance.description;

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

  // The `ui` object a plugin receives: its panel, and small helpers to fill
  // it.
  // プラグインに渡される `ui` オブジェクト。専用のパネルと、そこに中身を入れる
  // ための小さな補助関数を持つ。
  private buildUi(body: HTMLElement): PluginUi {
    let logEl: HTMLElement | null = null;
    return {
      panel: body,
      compact: this.compact,
      el(tag, attrs, text) {
        const e = document.createElement(tag);
        if (attrs) Object.assign(e, attrs);
        if (text !== undefined) e.textContent = text;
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
