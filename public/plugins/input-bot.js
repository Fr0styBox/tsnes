/**
 * Input Bot — the smallest possible TAS automation: hold Right and
 * tap A rhythmically (Mario runs and hops across World 1-1 by itself).
 *
 * Demonstrates the override pipeline: `input.setNext` is one-shot and
 * applies to the NEXT frame, *before* movie recording — so click ● Rec
 * with the bot enabled and you get a legitimate .fm2 authored by code.
 * That's the seed of every TAS search script: replace `decide()` with
 * something that saves state, tries inputs, measures, and loads.
 */

export default {
  name: "Input Bot",
  description: "Holds Right + taps A on player 1 while enabled",

  onLoad(api) {
    const ui = api.ui;
    this.active = false;

    const btn = ui.el("button", { className: "btn" }, "start bot");
    btn.addEventListener("click", () => {
      this.active = !this.active;
      btn.textContent = this.active ? "stop bot" : "start bot";
      ui.log(this.active ? "bot driving player 1" : "bot stopped");
    });
    ui.panel.append(btn);

    this.status = ui.el("span", { style: "margin-left:8px" }, "");
    ui.panel.append(this.status);
  },

  decide(api) {
    const B = api.input.BUTTON;
    // Hold Right; press A for 20 frames every 40 — long jumps, often
    // enough to clear the early pipes. (A real bot would look at RAM.)
    let buttons = B.Right;
    if (api.frame() % 40 < 20) buttons |= B.A;
    return buttons;
  },

  onFrame(api) {
    if (!this.active) return;
    api.input.setNext(0, this.decide(api));
    if (api.frame() % 30 === 0) {
      this.status.textContent =
        api.tas.mode() === "recording"
          ? `recording frame ${api.tas.movieFrame()}`
          : "";
    }
  },

  onUnload() {
    this.active = false;
  },
};
