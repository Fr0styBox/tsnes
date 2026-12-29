/**
 * Memory Watch: shows the values at chosen memory addresses while the game
 * runs.
 *
 * Add CPU addresses in hex, and their values update every frame. A value
 * flashes when it changes. The list is kept in the plugin's own storage
 * (api.storage). The plugin shows how to read memory every frame without side
 * effects, how to build a panel, and how to store data.
 *
 * Try it with Super Mario Bros.: 075A (lives), 0086 (x on page), 006D (page),
 * 075E (coins).
 *
 * Addresses can be as long as the console's: 7EF36D is Link's health in A Link
 * to the Past, and on the N64, those from GameShark lists work (8033B21E).
 *
 * Memory Watch: ゲームの実行中に、指定したメモリアドレスの値を表示する。
 *
 * CPU のアドレスを 16 進数で追加すると、値が毎フレーム更新される。変わった値は
 * 少しの間、色が変わる。一覧はプラグイン専用の保存領域（api.storage）に残る。
 * 副作用なしに毎フレームメモリを読む方法、パネルの作り方、データの保存方法を
 * 示す例になっている。
 *
 * 「スーパーマリオブラザーズ」で試すなら、075A（残り人数）、0086（ページ内の x
 * 座標）、006D（ページ）、075E（コイン）。
 *
 * アドレスの長さはゲーム機に合わせられる。「神々のトライフォース」なら 7EF36D が
 * リンクの体力。N64 では、GameShark のコード一覧にあるアドレス（8033B21E など）も
 * 使える。
 */

import type { Plugin } from "./tsnes";

/** A line of the list. / 一覧の 1 行。 */
interface Row {
  readonly el: HTMLElement;
  last: number;
  /** The frame in which its color goes back to normal; 0: it already has.
   *  色を元に戻すフレーム。0 なら、もう戻っている。 */
  flashUntil: number;
}

const hex = (n: number, digits: number): string => n.toString(16).toUpperCase().padStart(digits, "0");

export default {
  name: "Memory Watch",
  description: "Watch RAM/bus addresses update in real time",

  setup(api) {
    const { ui } = api;
    let watches = api.storage.get<number[]>("watches") ?? [0x075a, 0x0086];
    const rows = new Map<number, Row>(); // by address / アドレスごと

    // -- input row: hex address + add/clear / 入力欄: 16 進数のアドレスと、追加・消去ボタン ---
    const input = ui.el("input", {
      className: "btn",
      placeholder: "hex addr e.g. 075A",
      style: "width:9rem",
    });
    const addBtn = ui.el("button", { className: "btn" }, "watch");
    const clearBtn = ui.el("button", { className: "btn" }, "clear");
    const grid = ui.el("div", { className: "plugin-kv" });
    ui.panel.append(
      ui.el("div", { style: "display:flex;gap:4px;margin-bottom:6px" }, input, addBtn, clearBtn),
      grid,
    );

    const setWatches = (list: number[]) => {
      watches = list;
      api.storage.set("watches", watches);
      rebuild();
    };
    const add = () => {
      const addr = parseInt(input.value, 16);
      if (Number.isNaN(addr) || addr < 0 || addr > 0xffff_ffff) return;
      input.value = "";
      if (!watches.includes(addr)) setWatches([...watches, addr]);
    };
    addBtn.addEventListener("click", add);
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") add();
      e.stopPropagation(); // don't let typing reach the emulator hotkeys
                           // 入力中の文字がエミュレーターのホットキーに届かないようにする
    });
    clearBtn.addEventListener("click", () => setWatches([]));

    function rebuild(): void {
      grid.replaceChildren();
      rows.clear();
      for (const addr of watches) {
        const el = ui.el("span", { className: "v" }, "--");
        grid.append(ui.el("span", { className: "k" }, `$${hex(addr, 4)}`), el);
        rows.set(addr, { el, last: -1, flashUntil: 0 });
      }
    }

    function update(): void {
      for (const [addr, row] of rows) {
        const value = api.mem.read(addr);
        if (value !== row.last) {
          row.last = value;
          row.el.textContent = `${hex(value, 2)}  (${value})`;
          row.el.style.color = "var(--color-warn)";
          row.flashUntil = api.frame() + 20;
        } else if (row.flashUntil && api.frame() > row.flashUntil) {
          row.el.style.color = "";
          row.flashUntil = 0;
        }
      }
    }

    rebuild();
    return { onFrame: update, onStateLoad: update };
  },
} satisfies Plugin;
