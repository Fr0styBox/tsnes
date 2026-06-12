/**
 * Memory Watch — the TASer's multimeter.
 *
 * Add CPU addresses (hex) and watch their values update every frame;
 * values flash when they change. The watch list persists per-plugin via
 * api.storage. Demonstrates: per-frame side-effect-free reads, panel
 * UI, plugin storage.
 *
 * Try with Super Mario Bros.: 075A (lives), 0086 (x on page),
 * 006D (page), 075E (coins).
 */

export default {
  name: "Memory Watch",
  description: "Watch RAM/bus addresses update in real time",

  onLoad(api) {
    const ui = api.ui;
    this.watches = api.storage.get("watches") ?? [0x075a, 0x0086];
    this.rows = new Map(); // addr -> {valueEl, last}

    // -- input row: hex address + add/clear --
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
  },
};
