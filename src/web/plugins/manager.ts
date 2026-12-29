/**
 * Plugin manager: loads plugin modules, owns their panel DOM, runs
 * their lifecycle, and keeps one misbehaving script from taking the
 * emulator down with it.
 *
 * Loading: a plugin arrives as JavaScript SOURCE TEXT (file picker,
 * example fetch, or IndexedDB on startup). We wrap it in a Blob URL and
 * `import()` it — real ES-module semantics, so plugins can use exports,
 * top-level helpers, even `import` other URLs if they dare.
 *
 * Failure containment: every call into a plugin is wrapped; a throw
 * records the error on the plugin's card and disables it. The emulation
 * loop's only coupling is `dispatchFrame()`, which is a no-op when
 * nothing is enabled.
 */

import {
  createPluginApi,
  type PluginApi,
  type PluginHostBridge,
  type PluginUi,
  type TsnesPlugin,
} from "./api";
import { Storage } from "../storage";

/** A plugin with its state and the DOM elements of its card. */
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

/** Fetch a plugin we ship (public/plugins/<file>.js). */
async function fetchBundled(file: string): Promise<string> {
  const res = await fetch(`${import.meta.env.BASE_URL}plugins/${file}.js`, {
    cache: "no-cache",
  });
  // A missing file may come back as the app's index.html with a 200.
  if (!res.ok || !res.headers.get("content-type")?.includes("javascript")) {
    throw new Error(`couldn't fetch example "${file}"`);
  }
  return res.text();
}

export class PluginManager {
  readonly plugins: LoadedPlugin[] = [];
  /** The column element plugins' cards live in (provided by the app). */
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

  /** Restore persisted plugins (called once at startup). */
  async restore(): Promise<void> {
    for (const rec of await Storage.loadPlugins()) {
      try {
        // The stored source is a snapshot from the day it was added. For
        // plugins we ship, prefer the current file, or updates would
        // never reach anyone who had already loaded one. (Records from
        // before `bundled` existed: only the ALTTP tracker is assumed.)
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

  /** Load one of the plugins we ship, by file name. */
  async loadBundled(file: string): Promise<void> {
    await this.loadFromSource(await fetchBundled(file), file, true, true, file);
  }

  /**
   * Compile + register a plugin from source text. `persist` is false
   * during startup restore (the record already exists).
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
  async setEnabled(plugin: LoadedPlugin, on: boolean): Promise<void> {
    if (plugin.enabled === on) return;
    if (on) {
      plugin.error = null;
      plugin.errorEl.textContent = "";
      plugin.enabled = true;
      await this.guard(plugin, async () => {
        await plugin.instance.onLoad?.(plugin.api);
        // Convenience: if a ROM is already running, tell the plugin now.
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

  /** Host hook: after every emulated frame. Hot path — bail fast. */
  dispatchFrame(): void {
    for (let i = 0; i < this.plugins.length; i++) {
      const p = this.plugins[i];
      if (!p.enabled || !p.instance.onFrame) continue;
      this.guardSync(p, () => p.instance.onFrame!(p.api));
    }
  }

  /** Host hook: a ROM was loaded. */
  dispatchRomLoad(): void {
    for (const p of this.plugins) {
      if (!p.enabled) continue;
      this.guardSync(p, () => p.instance.onRomLoad?.(p.api));
    }
  }

  // ---- failure containment ----------------------------------------------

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
    p.errorEl.textContent = `error: ${p.error} (disabled — re-enable to retry)`;
    this.runCleanups(p);
    console.error(`plugin "${p.name}":`, e);
    this.onChange();
  }

  // Undo what the plugin registered through its API (timers, listeners).
  private runCleanups(p: LoadedPlugin): void {
    for (const fn of p.cleanups.splice(0)) {
      try {
        fn();
      } catch {
        // cleanup failures are not the emulator's problem
      }
    }
  }

  // ---- card / panel DOM (vanilla on purpose: plugins own their DOM,
  // so this whole column lives outside Preact's render tree) ------------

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
