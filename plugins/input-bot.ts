/**
 * Input Bot: a very small example of automated TAS input. It holds Right and
 * taps A in a steady rhythm, which makes Mario run and hop through World 1-1 by
 * himself.
 *
 * It shows how a plugin can replace the player's input. `input.setNext` applies
 * once, to the next frame, and before movie recording. So if you click ● Rec
 * with the bot enabled, you get a valid .fm2 movie written by code. To make a
 * TAS search script out of it, replace `decide()` with something that saves the
 * state, tries inputs, measures the result, and loads the state again.
 *
 * Input Bot: TAS 入力を自動化する、ごく小さな例。右を押しっぱなしにして、一定の
 * リズムで A を押す。「スーパーマリオブラザーズ」なら、マリオがワールド 1-1 を
 * ひとりで走り、跳ねながら進んでいく。
 *
 * プラグインがプレイヤーの入力を差し替える方法の見本でもある。`input.setNext`
 * は次のフレームに 1 回だけ効き、ムービーに記録されるより前に反映される。
 * そのため、ボットを有効にして● Rec を押すと、コードが作った正しい.fm2 ムービー
 * ができる。TAS の探索スクリプトにするには、`decide()` を、ステートを保存し、
 * 入力を試し、結果を測り、ステートを読み込み直す処理に置き換えればよい。
 */

import type { Plugin, PluginApi } from "./tsnes";

/** Which buttons to press in the next frame. / 次のフレームで押すボタン。 */
function decide(api: PluginApi): number {
  const B = api.input.BUTTON;
  // Hold Right, and press A for 20 frames out of every 40. These long jumps
  // come often enough to clear the early pipes. (A real bot would look at
  // RAM.)
  // 右を押し続け、40 フレームごとに 20 フレームの間 A を押す。大きなジャンプ
  // がこの間隔で出れば、序盤の土管を越えられる。（本格的なボットなら RAM を
  // 調べる。）
  let buttons = B.Right;
  if (api.frame() % 40 < 20) buttons |= B.A;
  return buttons;
}

export default {
  name: "Input Bot",
  description: "Holds Right + taps A on player 1 while enabled",

  setup(api) {
    const { ui } = api;
    let active = false;

    const button = ui.el("button", { className: "btn" }, "start bot");
    button.addEventListener("click", () => {
      active = !active;
      button.textContent = active ? "stop bot" : "start bot";
      ui.log(active ? "bot driving player 1" : "bot stopped");
    });
    const status = ui.el("span", { style: "margin-left:8px" });
    ui.panel.append(button, status);

    return {
      onFrame() {
        if (!active) return;
        api.input.setNext(0, decide(api));
        if (api.frame() % 30 === 0) {
          status.textContent =
            api.tas.mode() === "recording"
              ? `recording frame ${api.tas.movieFrame()}`
              : "";
        }
      },
    };
  },
} satisfies Plugin;
