/**
 * SMB Tracker — a worked example of the "randomizer auto-tracker"
 * pattern: read game state straight out of RAM every frame and render
 * a live dashboard next to the screen.
 *
 * The addresses are Super Mario Bros.' well-known RAM map
 * (https://datacrystal.tcrf.net/wiki/Super_Mario_Bros.:RAM_map):
 *
 *   $075F world (0-based)   $0760 level (0-based)
 *   $075A lives             $075E coins (binary)
 *   $0756 powerup (0 small, 1 super, 2 fire)
 *   $006D player page       $0086 player x within page
 *   $07F8-$07FA timer digits
 *
 * A real randomizer tracker is exactly this shape — just with the
 * randomizer's item flags instead of Mario's powerup byte.
 */

const POWERUPS = ["Small", "Super 🍄", "Fire 🔥"];

export default {
  name: "SMB Tracker",
  description: "Live Super Mario Bros. state read from RAM",

  onLoad(api) {
    const ui = api.ui;
    this.headline = ui.el("div", { className: "plugin-big" }, "—");
    this.grid = ui.el("div", { className: "plugin-kv" });
    ui.panel.append(this.headline, this.grid);

    this.fields = {};
    for (const name of ["lives", "coins", "powerup", "timer", "x position"]) {
      const k = ui.el("span", { className: "k" }, name);
      const v = ui.el("span", { className: "v" }, "—");
      this.grid.append(k, v);
      this.fields[name] = v;
    }
    this.note = ui.el(
      "div",
      { style: "margin-top:6px;color:var(--color-ink-dim);font-size:0.75rem" },
      "expects Super Mario Bros.",
    );
    ui.panel.append(this.note);
  },

  onRomLoad(api) {
    this.note.textContent = "reading RAM of: " + api.romName();
  },

  onFrame(api) {
    // Throttle DOM updates to ~6 Hz; reads are cheap, layout isn't.
    if (api.frame() % 10 !== 0) return;
    const m = api.mem;

    const world = m.read(0x075f) + 1;
    const level = m.read(0x0760) + 1;
    this.headline.textContent = `World ${world}-${level}`;

    this.fields["lives"].textContent = String(m.read(0x075a));
    this.fields["coins"].textContent = String(m.read(0x075e));
    this.fields["powerup"].textContent =
      POWERUPS[m.read(0x0756)] ?? "?" + m.read(0x0756);
    this.fields["timer"].textContent =
      `${m.read(0x07f8)}${m.read(0x07f9)}${m.read(0x07fa)}`;
    this.fields["x position"].textContent = String(
      m.read(0x006d) * 256 + m.read(0x0086),
    );
  },
};
