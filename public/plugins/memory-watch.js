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
 * Memory Watch: ゲームの実行中に、指定したメモリアドレスの値を表示する。
 *
 * CPU のアドレスを 16 進数で追加すると、値が毎フレーム更新される。変わった値は
 * 少しの間、色が変わる。一覧はプラグイン専用の保存領域（api.storage）に残る。
 * 副作用なしに毎フレームメモリを読む方法、パネルの作り方、データの保存方法を
 * 示す例になっている。
 *
 * 「スーパーマリオブラザーズ」で試すなら、075A（残り人数）、0086（ページ内の x
 * 座標）、006D（ページ）、075E（コイン）。
 */

export default {
  name: "Memory Watch",
  description: "Watch RAM/bus addresses update in real time",

  onLoad(api) {
    const ui = api.ui;
    this.watches = api.storage.get("watches") ?? [0x075a, 0x0086];
    this.rows = new Map(); // addr -> {valueEl, last} / アドレス -> {valueEl, last}

    // -- input row: hex address + add/clear / 入力欄: 16 進数のアドレスと、追加・消去ボタン ---
    const controls = ui.el("div", { style: "display:flex;gap:4px;margin-bottom:6px" });
    const input = ui.el("input", {
      className: "btn",
      placeholder: "hex addr e.g. 075A",
      style: "width:9rem",
    });
    const addBtn = ui.el("button", { className: "btn" }, "watch");
    const clearBtn = ui.el("button", { className: "btn" }, "clear");
    controls.append(input, addBtn, clearBtn);

    this.grid = ui.el("div", { className: "plugin-kv" });
    ui.panel.append(controls, this.grid);

    const add = () => {
      const addr = parseInt(input.value, 16);
      if (Number.isNaN(addr) || addr < 0 || addr > 0xffff) return;
      if (!this.watches.includes(addr)) this.watches.push(addr);
      input.value = "";
      api.storage.set("watches", this.watches);
      this.rebuild(api);
    };
    addBtn.addEventListener("click", add);
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") add();
      e.stopPropagation(); // don't let typing reach the emulator hotkeys
                           // 入力中の文字がエミュレーターのホットキーに届かないようにする
    });
    clearBtn.addEventListener("click", () => {
      this.watches = [];
      api.storage.set("watches", this.watches);
      this.rebuild(api);
    });

    this.rebuild(api);
  },

  rebuild(api) {
    this.grid.textContent = "";
    this.rows.clear();
    for (const addr of this.watches) {
      const k = api.ui.el("span", { className: "k" }, "$" + addr.toString(16).toUpperCase().padStart(4, "0"));
      const v = api.ui.el("span", { className: "v" }, "--");
      this.grid.append(k, v);
      this.rows.set(addr, { el: v, last: -1 });
    }
  },

  onFrame(api) {
    for (const [addr, row] of this.rows) {
      const value = api.mem.read(addr);
      if (value !== row.last) {
        row.last = value;
        row.el.textContent =
          value.toString(16).toUpperCase().padStart(2, "0") + "  (" + value + ")";
        row.el.style.color = "var(--color-warn)";
        row.flashUntil = api.frame() + 20;
      } else if (row.flashUntil && api.frame() > row.flashUntil) {
        row.el.style.color = "";
        row.flashUntil = 0;
      }
    }
  },

  onUnload() {
    // Panel children are removed with the card; nothing else to undo.
    // パネルの中身はカードと一緒に消えるので、ほかに片付けるものはない。
  },
};
