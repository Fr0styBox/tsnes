/**
 * SMB Tracker: an example of how an auto-tracker for a randomizer works. It
 * reads the state of the game from RAM every frame and shows it next to the
 * screen.
 *
 * The addresses come from the RAM map of Super Mario Bros.
 * (https://datacrystal.tcrf.net/wiki/Super_Mario_Bros.:RAM_map):
 *
 *   $075F world (0-based)   $0760 level (0-based)
 *   $075A lives             $075E coins (binary)
 *   $0756 powerup (0 small, 1 super, 2 fire)
 *   $006D player page       $0086 player x within page
 *   $07F8-$07FA timer digits
 *
 * A tracker for a real randomizer has the same structure, but reads the
 * randomizer's item flags instead of Mario's powerup byte.
 *
 * SMB Tracker: ランダマイザー用の自動トラッカーがどう動くかを示す例。毎
 * フレーム、ゲームの状態を RAM から読み、画面の横に表示する。
 *
 * アドレスは「スーパーマリオブラザーズ」の RAM マップ
 * （https://datacrystal.tcrf.net/wiki/Super_Mario_Bros.:RAM_map）による。
 *
 *   $075F ワールド（0 から数える）    $0760 レベル（0 から数える）
 *   $075A 残り人数                    $075E コイン（2 進数）
 *   $0756 パワーアップ（0 小さい、1 スーパー、2 ファイア）
 *   $006D マリオのいるページ          $0086 ページ内の x 座標
 *   $07F8-$07FA タイマーの各桁
 *
 * 本物のランダマイザー用トラッカーも構造は同じで、マリオのパワーアップのバイト
 * の代わりに、ランダマイザーのアイテムのフラグを読む。
 */

const POWERUPS = ["Small", "Super 🍄", "Fire 🔥"];

export default {
  name: "SMB Tracker",
  description: "Live Super Mario Bros. state read from RAM",

  onLoad(api) {
    const ui = api.ui;
    this.headline = ui.el("div", { className: "plugin-big" }, "-");
    this.grid = ui.el("div", { className: "plugin-kv" });
    ui.panel.append(this.headline, this.grid);

    this.fields = {};
    for (const name of ["lives", "coins", "powerup", "timer", "x position"]) {
      const k = ui.el("span", { className: "k" }, name);
      const v = ui.el("span", { className: "v" }, "-");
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
    // DOM の更新は毎秒 6 回ほどに抑える。メモリを読むのは軽いが、レイアウトの
    // 計算は重い。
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
