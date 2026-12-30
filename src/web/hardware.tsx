/**
 * Settings for one game: what kind of console it runs on.
 *
 * On the N64 that is how the cartridge saves, and what is in the controllers.
 * The emulator has a list (cores/n64/library.ts), so this is only for games
 * that aren't on it, changed ones, and for choosing another pak.
 *
 * With the Game Boy, it is which of the two. The cartridge says what it was
 * made for (cores/gameboy/model.ts), but the Color runs the old games, too, and
 * many of the new ones run on an old Game Boy.
 *
 * ゲームごとの設定。どんな構成のゲーム機で動かすかを選ぶ。
 *
 * N64 では、セーブの方式と、コントローラーに差すもの。エミュレーターはゲームの
 * 一覧（cores/n64/library.ts）を持っているので、これが必要になるのは、一覧にない
 * ゲーム、改造されたゲーム、別のパックを使いたい場合だけ。
 *
 * ゲームボーイでは、2 つの本体のどちらで動かすか。どちら向けに作られたかは
 * カートリッジに書いてある（cores/gameboy/model.ts）。ただ、カラーでは古い
 * ゲームも動くし、新しいゲームの多くは古いゲームボーイでも動く。
 */

import type { Model } from "../cores/gameboy/model";
import type { Shades } from "../cores/gameboy/ppu/palette";
import type { Hardware, PakType, SaveType } from "../cores/n64/library";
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
const MODELS: Record<Model, string> = {
  gameboy: "Game Boy",
  color: "Game Boy Color",
};
const SHADES: Record<Shades, string> = {
  green: "green",
  grey: "grey",
};

interface Props {
  host: EmuHost;
  phone: boolean;
}

export function HardwareControls(props: Props) {
  switch (props.host.machine?.system) {
    case "n64": return <N64Controls {...props} />;
    case "gameboy": return <GameBoyControls {...props} />;
    default: return null;
  }
}

/** A list to choose from. Without `automatic`, one of the names has to be
 *  chosen; with it, "auto" is whatever the emulator thinks is right.
 *  選択肢の一覧。`automatic` がなければ、名前のどれかを必ず選ぶ。あれば、「auto」
 *  はエミュレーターが正しいと考える設定になる。 */
function Choice<T extends string>(props: {
  phone: boolean;
  names: Record<T, string>;
  automatic?: T;
  chosen: T | undefined;
  /** Not while a movie is recorded or played: it is about one console.
   *  ムービーの記録中と再生中は選べない。ムービーは 1 つの構成のためのもの。 */
  disabled?: boolean;
  choose: (v: T | undefined) => void;
}) {
  const { names, automatic, chosen, choose } = props;
  return (
    <select
      class={props.phone ? "phone-btn" : "btn text-sm"}
      disabled={props.disabled}
      value={chosen ?? "auto"}
      onChange={(e) => {
        const { value } = e.currentTarget;
        choose(value === "auto" ? undefined : (value as T));
      }}
    >
      {automatic && <option value="auto">automatic ({names[automatic]})</option>}
      {(Object.keys(names) as T[]).map((id) => (
        <option value={id}>{names[id]}</option>
      ))}
    </select>
  );
}

const rowClass = (phone: boolean) => (phone ? "phone-row" : "flex flex-wrap items-center gap-2");
const labelClass = (phone: boolean) => (phone ? "phone-label" : "text-ink-dim");

function N64Controls({ host, phone }: Props) {
  const soldWith = host.machine!.soldWith as Hardware;
  const disabled = host.movieSession.mode !== "idle";
  const { save, paks } = host.hardware;
  /** A phone has one player, usually. / スマートフォンで遊ぶのは、たいてい 1 人。 */
  const controllers = phone ? [0] : [0, 1, 2, 3];
  return (
    <div class={rowClass(phone)} title="For this game only. Changing it switches the N64 off and on again.">
      <span class={labelClass(phone)}>Cartridge saves to</span>
      <Choice
        phone={phone}
        names={SAVES}
        automatic={soldWith.save}
        chosen={save}
        disabled={disabled}
        choose={(v) => void host.setHardware({ save: v, paks })}
      />
      {controllers.map((i) => (
        <>
          <span class={labelClass(phone)}>{phone ? "In the controller" : `in controller ${i + 1}`}</span>
          <Choice
            phone={phone}
            names={PAKS}
            automatic={soldWith.paks[i]}
            chosen={paks?.[i] ?? undefined}
            disabled={disabled}
            choose={(v) => {
              const all = [0, 1, 2, 3].map((k) => (k === i ? (v ?? null) : (paks?.[k] ?? null)));
              void host.setHardware({ save, paks: all.some((p) => p) ? all : undefined });
            }}
          />
        </>
      ))}
      <span class="text-ink-dim self-center text-sm">restarts the game</span>
    </div>
  );
}

function GameBoyControls({ host, phone }: Props) {
  const { hardware, soldWith } = host.machine!;
  const { model, shades } = host.hardware;
  return (
    <div class={rowClass(phone)} title="For this game only.">
      <span class={labelClass(phone)}>Runs on</span>
      <Choice
        phone={phone}
        names={MODELS}
        automatic={soldWith!.model}
        chosen={model}
        disabled={host.movieSession.mode !== "idle"}
        choose={(v) => void host.setHardware({ model: v, shades })}
      />
      <span class="text-ink-dim self-center text-sm">restarts the game</span>
      {hardware!.model === "gameboy" && (
        <>
          <span class={labelClass(phone)}>Screen</span>
          <Choice
            phone={phone}
            names={SHADES}
            chosen={shades ?? "green"}
            choose={(v) => v && host.setShades(v)}
          />
        </>
      )}
    </div>
  );
}
