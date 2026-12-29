/**
 * The plugins that come with the page: every .ts file in plugins/, except for
 * tsnes.ts, which only has the types.
 *
 * `import.meta.glob` is Vite's. While building, it is replaced by an object with
 * an `import()` for each file that matches. So a new file in that folder is in
 * the list by itself, and each plugin is compiled into a file of its own, which
 * is only loaded if somebody uses it.
 *
 * With the dev server, saving a plugin replaces it while the game goes on. Vite
 * passes a changed module on to those who import it, until one of them says that
 * it can deal with that (`hot.accept`). That is this file. Without that line,
 * the whole page would be loaded again, and the game with it.
 *
 * ページに付属するプラグイン。plugins/にある .ts ファイルのすべてで、型だけが
 * 入った tsnes.ts は除く。
 *
 * `import.meta.glob` は Vite の機能。ビルド時に、一致したファイルごとに
 * `import()`が 1 つずつ入ったオブジェクトに置き換わる。そのため、このフォルダーに
 * 新しいファイルを置けば、自動的に一覧に加わる。プラグインはそれぞれ別の
 * ファイルにコンパイルされ、誰かが使うときにだけ読み込まれる。
 *
 * 開発サーバーでは、プラグインを保存すると、ゲームを続けたまま新しいものに置き
 * 換わる。Vite は、変更されたモジュールを、それを import している側へ順に伝えて
 * いき、対応できると宣言したもの（`hot.accept`）が見つかったところで止まる。それ
 * がこのファイル。この宣言がなければページ全体が読み込み直され、ゲームも最初から
 * になる。
 */

import type { Plugin } from "../../../plugins/tsnes";

export interface Bundled {
  /** File names without .ts, sorted. / .ts を除いたファイル名。並べ替えてある。 */
  readonly names: readonly string[];
  load(name: string): Promise<Plugin>;
}

// All but tsnes.ts. (Vite 6 also takes "!/plugins/tsnes.ts" as a second pattern,
// but its dev server then doesn't notice new files.)
// tsnes.ts 以外のすべて。（Vite 6 では、2 つ目のパターンとして
// "!/plugins/tsnes.ts"を渡すこともできるが、そうすると開発サーバーが新しい
// ファイルに気づかない。）
const files = import.meta.glob<{ default: Plugin }>("/plugins/!(tsnes).ts");

export const bundled: Bundled = {
  names: Object.keys(files).map((path) => path.slice("/plugins/".length, -".ts".length)).sort(),
  async load(name) {
    const file = files[`/plugins/${name}.ts`];
    if (!file) throw new Error(`there is no plugin "${name}"`);
    return (await file()).default;
  },
};

/** Have a function called with the new list when a plugin was edited. Never
 *  happens outside the dev server.
 *  プラグインが編集されたときに、新しい一覧を渡して呼ぶ関数を登録する。開発
 *  サーバー以外では何も起こらない。 */
export function onBundledChange(listener: (changed: Bundled) => void): void {
  if (import.meta.hot) import.meta.hot.data.listener = listener;
}

if (import.meta.hot) {
  // After a change, there is a new copy of this module, with an `accept` of its
  // own. `hot.data` is the one thing that all copies share.
  // 変更があると、このモジュールの新しいコピーができ、それぞれが自分の `accept`
  // を持つ。すべてのコピーが共有するのは `hot.data` だけ。
  const { data } = import.meta.hot;
  import.meta.hot.accept((changed) => {
    if (changed) data.listener?.(changed.bundled);
  });
}
