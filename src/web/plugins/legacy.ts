/**
 * Plugins from version 1 of the API. They have their hooks directly on the
 * exported object, and `onLoad` instead of `setup`:
 *
 *   export default {
 *     name: "My Tracker",
 *     onLoad(api)    {...},   // switched on
 *     onRomLoad(api) {...},
 *     onFrame(api)   {...},
 *     onUnload(api)  {...},   // switched off or removed
 *   }
 *
 * People have such files, and the page keeps the ones they loaded. This makes
 * a plugin of today's form out of them.
 *
 * バージョン 1 の API で書かれたプラグイン。上のように、export するオブジェクト
 * に直接フックがあり、`setup` の代わりに `onLoad` を使う。
 *
 * このようなファイルを持っている人がいて、ページにも読み込んだものが保存されて
 * いる。それを今の形のプラグインに変換する。
 */

import type { Plugin, PluginApi } from "../../../plugins/tsnes";

export interface LegacyPlugin {
  name: string;
  description?: string;
  onLoad?(api: PluginApi): void | Promise<void>;
  onRomLoad?(api: PluginApi): void;
  onFrame?(api: PluginApi): void;
  onUnload?(api: PluginApi): void;
}

/** The hooks are called as methods of the old object, because they keep their
 *  state on `this`.
 *  状態を `this` に入れているので、フックは元のオブジェクトのメソッドとして
 *  呼び出す。 */
export function fromLegacy(old: LegacyPlugin): Plugin {
  return {
    name: old.name,
    description: old.description,
    async setup(api) {
      api.onCleanup(() => old.onUnload?.(api));
      await old.onLoad?.(api);
      return {
        onRomLoad: () => old.onRomLoad?.(api),
        onFrame: () => old.onFrame?.(api),
      };
    },
  };
}
