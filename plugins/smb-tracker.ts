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
 *   $04AC player hitbox     $04B0 those of the enemies (x1, y1, x2, y2 each)
 *   $000F-$0014 which of the six enemies exist (the last one is the powerup)
 *
 * A tracker for a real randomizer has the same structure, but reads the
 * randomizer's item flags instead of Mario's powerup byte.
 *
 * It can also draw the hitboxes over the game: see onDraw.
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
 *   $04AC マリオの当たり判定          $04B0 敵の当たり判定（それぞれ x1、y1、x2、y2）
 *   $000F-$0014 6 体の敵のうち、どれがいるか（最後の 1 つはパワーアップのアイテム）
 *
 * 本物のランダマイザー用トラッカーも構造は同じで、マリオのパワーアップのバイト
 * の代わりに、ランダマイザーのアイテムのフラグを読む。
 *
 * ゲーム画面に当たり判定を重ねて描くこともできる。onDraw を参照。
 */

import type { Plugin } from "./tsnes";

const POWERUPS = ["Small", "Super 🍄", "Fire 🔥"];
const ENEMIES = 6;

export default {
  name: "SMB Tracker",
  description: "Live Super Mario Bros. state read from RAM",

  setup(api) {
    const { ui, mem } = api;
    const headline = ui.el("div", { className: "plugin-big" }, "-");
    const grid = ui.el("div", { className: "plugin-kv" });

    /** Add a line, and return the element for its value.
     *  1 行追加し、値を表示する要素を返す。 */
    const field = (name: string): HTMLElement => {
      const value = ui.el("span", { className: "v" }, "-");
      grid.append(ui.el("span", { className: "k" }, name), value);
      return value;
    };
    const lives = field("lives");
    const coins = field("coins");
    const powerup = field("powerup");
    const timer = field("timer");
    const position = field("x position");

    const hitboxes = ui.el("input", { type: "checkbox" });
    const note = ui.el(
      "div",
      { style: "margin-top:6px;color:var(--color-ink-dim);font-size:0.75rem" },
      "expects Super Mario Bros.",
    );
    ui.panel.append(
      headline,
      grid,
      ui.el("label", { style: "display:block;margin-top:6px" }, hitboxes, " show hitboxes"),
      note,
    );

    function update(): void {
      const world = mem.read(0x075f) + 1;
      const level = mem.read(0x0760) + 1;
      headline.textContent = `World ${world}-${level}`;

      const power = mem.read(0x0756);
      lives.textContent = String(mem.read(0x075a));
      coins.textContent = String(mem.read(0x075e));
      powerup.textContent = POWERUPS[power] ?? `?${power}`;
      timer.textContent = [...mem.readRange(0x07f8, 3)].join("");
      position.textContent = String(mem.read(0x006d) * 256 + mem.read(0x0086));
    }

    return {
      onRomLoad() {
        note.textContent = `reading RAM of: ${api.romName()}`;
      },

      onFrame() {
        // Throttle DOM updates to ~6 Hz; reads are cheap, layout isn't.
        // DOM の更新は毎秒 6 回ほどに抑える。メモリを読むのは軽いが、レイアウト
        // の計算は重い。
        if (api.frame() % 10 === 0) update();
      },

      onStateLoad: update,

      onDraw(g) {
        if (!hitboxes.checked || api.system() !== "nes") return;
        // The game keeps the corners in pixels of the screen, so they can be
        // drawn as they are.
        // ゲームは角の位置を画面のピクセル単位で持っているので、そのまま描ける。
        const box = (addr: number, color: string) => {
          const [x1, y1, x2, y2] = mem.readRange(addr, 4);
          g.strokeStyle = color;
          g.strokeRect(x1 + 0.5, y1 + 0.5, x2 - x1, y2 - y1);
        };
        box(0x04ac, "#4f4");
        for (let i = 0; i < ENEMIES; i++) {
          if (mem.read(0x000f + i)) box(0x04b0 + i * 4, "#f44");
        }
      },
    };
  },
} satisfies Plugin;
