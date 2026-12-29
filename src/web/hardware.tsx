/**
 * N64 settings for one game: how it saves, and what is in the controllers.
 * The emulator has a list (cores/n64/library.ts), so this is only for games
 * that aren't on it, changed ones, and for choosing another pak.
 *
 * ゲームごとの N64 の設定。セーブの方式と、コントローラーに差すものを選ぶ。
 * エミュレーターはゲームの一覧（cores/n64/library.ts）を持っているので、これが
 * 必要になるのは、一覧にないゲーム、改造されたゲーム、別のパックを使いたい場合
 * だけ。
 */

import type { PakType, SaveType } from "../cores/n64/library";
import type { EmuHost } from "./emu-host";

const SAVES: Record<SaveType, string> = {
  none: "nothing",
  eeprom4k: "EEPROM, 512 bytes",
  eeprom16k: "EEPROM, 2 KB",
  sram: "SRAM",
  sram96k: "SRAM, 96 KB",
  flash: "FlashRAM",
  flashOld: "FlashRAM, early kind",
};
const PAKS: Record<PakType, string> = {
  none: "nothing",
  controller: "Controller Pak",
  rumble: "Rumble Pak",
};

export function HardwareControls({ host, phone }: { host: EmuHost; phone: boolean }) {
  const { machine } = host;
  const { hardware, soldWith } = machine ?? {};
  if (!hardware || !soldWith) return null;
  const button = phone ? "phone-btn" : "btn text-sm";
  const label = phone ? "phone-label" : "text-ink-dim";
  const busy = host.movieSession.mode !== "idle";

  /** "auto" is whatever the list says. / 「auto」は一覧に載っているとおりの設定。 */
  const choice = <T extends string>(names: Record<T, string>, automatic: T, chosen: T | undefined, choose: (v: T | undefined) => void) => (
    <select
      class={button}
      disabled={busy}
      value={chosen ?? "auto"}
      onChange={(e) => {
        const { value } = e.currentTarget;
        choose(value === "auto" ? undefined : (value as T));
      }}
    >
      <option value="auto">automatic ({names[automatic]})</option>
      {(Object.keys(names) as T[]).map((id) => (
        <option value={id}>{names[id]}</option>
      ))}
    </select>
  );

  const { save, paks } = host.hardware;
  /** A phone has one player, usually. / スマートフォンで遊ぶのは、たいてい 1 人。 */
  const controllers = phone ? [0] : [0, 1, 2, 3];
  return (
    <div
      class={phone ? "phone-row" : "flex flex-wrap items-center gap-2"}
      title="For this game only. Changing it switches the N64 off and on again."
    >
      <span class={label}>Cartridge saves to</span>
      {choice(SAVES, soldWith.save, save, (v) => void host.setHardware({ save: v, paks }))}
      {controllers.map((i) => (
        <>
          <span class={label}>{phone ? "In the controller" : `in controller ${i + 1}`}</span>
          {choice(PAKS, soldWith.paks[i], paks?.[i] ?? undefined, (v) => {
            const all = [0, 1, 2, 3].map((k) => (k === i ? (v ?? null) : (paks?.[k] ?? null)));
            void host.setHardware({ save, paks: all.some((p) => p) ? all : undefined });
          })}
        </>
      ))}
      <span class="text-ink-dim self-center text-sm">restarts the game</span>
    </div>
  );
}
