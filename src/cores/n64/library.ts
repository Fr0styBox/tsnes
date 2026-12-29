/**
 * What is on each cartridge and in the controller.
 *
 * An N64 cartridge doesn't say how it saves. The ROM's header has the game's
 * code and region, nothing about the chips next to it, because the game
 * knows. So emulators keep lists. This one was compiled from the database of
 * the ares emulator (mia/medium/nintendo-64.cpp, copyright 2004-2025 ares
 * team, Near et al, ISC licence).
 *
 *   EEPROM    512 bytes or 2 KB, behind the controllers' serial bus (pif.ts).
 *             Slow and tiny, but it lasts without a battery.
 *   SRAM      32 KB with a battery, on the same bus as the ROM (cart.ts).
 *   FlashRAM  128 KB, also there. No battery, but it takes commands to erase
 *             and write it.
 *
 * And the controller has a slot at the bottom, for one thing at a time:
 *
 *   Controller Pak  32 KB for saves, with a battery. Games from other makers
 *                   often save only here: it kept the cartridge cheap.
 *   Rumble Pak      a motor.
 */

import type { N64Rom } from "./rom";

export type SaveType = "none" | "eeprom4k" | "eeprom16k" | "sram" | "sram96k" | "flash" | "flashOld";
export type PakType = "none" | "controller" | "rumble";

export const SAVE_BYTES: Record<SaveType, number> = {
  none: 0,
  eeprom4k: 512,
  eeprom16k: 2048,
  sram: 0x8000,
  sram96k: 0x18000,
  flash: 0x20000,
  flashOld: 0x20000,
};

/** The parts of a console that aren't the same for every game. They change
 *  what a game does, so a movie has to be played with the same ones. */
export interface Hardware {
  readonly save: SaveType;
  /** What is in each of the four controllers. */
  readonly paks: readonly PakType[];
}

/** What the player wants to be different from hardwareFor(). A pak that is
 *  null isn't. */
export interface HardwareChoice {
  readonly save?: SaveType;
  readonly paks?: readonly (PakType | null)[];
}

export function chooseHardware(soldWith: Hardware, choice: HardwareChoice): Hardware {
  return {
    save: choice.save ?? soldWith.save,
    paks: soldWith.paks.map((pak, i) => choice.paks?.[i] ?? pak),
  };
}

/** Save, pak and the games' codes without the last letter, their region. */
const GAMES: readonly (readonly [SaveType, PakType, string])[] = [
  ["eeprom4k", "none", "NAD NCX NDR NEA NGV NHF NHP NJM NMO NMZ NN6 NPW NSC NSW NT6 NTM NTN NTP NWU"],
  ["eeprom4k", "rumble", "CLB NBD NBH NBK NCH NCT NDU NER NF2 NFH NFW NFX NGE NGU NIC NIJ NIR NJK NK2 NLB NLL NLR " +
    "NMI NML NMW NNA NPG NPT NPY NRC NRS NS6 NSA NSS NSU NSV NTB NTC NTJ NTX NVL NVY NWC NXO " +
    "NYK"],
  ["eeprom4k", "controller", "NAB NAG NB6 NBC NBM NBN NBV NCG NCR NCU NDQ NDY NFG NFY NGL NHA NKA NKI NKT NMG NMR NMS " +
    "NMU NOS NP2 NRA NS3 NSN NTR NTW NWQ"],
  ["eeprom16k", "none", "NIM NR7"],
  ["eeprom16k", "rumble", "N3D NB7 NCW NCZ ND2 ND6 NDO NEP NEV NFU NM8 NMV NRZ NYS"],
  ["eeprom16k", "controller", "NGC NGT NMX NNB NPD NPP NUB"],
  ["sram", "none", "CPS NOB"],
  ["sram", "rumble", "CFZ CZL NAL NB5 NFZ NG6 NIB NJG NMF NRE NTE NUM NVB NW2 NWL NZL"],
  ["sram", "controller", "NA2 NGP NHY NJ5 NKG NP4 NP6 NPA NPE NPM NPS NRI NS4 NSI NT3 NUT NVP NWX NYW"],
  ["sram96k", "rumble", "CDZ"],
  ["flash", "none", "CP2 NCV NDP NP3 NPO NT9"],
  ["flash", "rumble", "NKJ NMQ NRH NSQ"],
  ["flash", "controller", "NDA NW4"],
  // The first chips of this kind count addresses in halfwords.
  ["flashOld", "none", "NPF NPN"],
  ["flashOld", "rumble", "NCC NCK NJF NM6 NZS"],
  ["flashOld", "controller", "NAF"],
  ["none", "rumble", "NCB NDF NJQ NKE NM3 NMT NOH NRG NWF"],
  // Everything else saves to a Controller Pak, if at all.
  ["none", "controller", "N22 N2M N2P N2V N32 N3P N4W N64 N7I N8I N8M N8W N9B N9C N9F N9H N9M NAC NAH NAI NAM NAR " +
    "NAS NAY NB2 NB3 NB4 NB8 NB9 NBA NBE NBF NBI NBJ NBL NBO NBP NBQ NBR NBS NBU NBW NBX NBY " +
    "NBZ NCD NCE NCL NCO NCS NDC NDE NDH NDM NDN NDS NDT NDW NDZ NEG NET NF9 NFB NFD NFF NFL " +
    "NFO NFQ NFR NFS NG2 NG5 NGA NGB NGD NGM NGN NGR NGS NGX NH5 NH9 NHC NHG NHK NHL NHM NHN " +
    "NHO NHS NHT NHV NHW NHX NIS NIV NJ2 NJ3 NJA NJE NJL NJP NKK NKM NKR NL2 NLC NLG NM4 NM9 " +
    "NMA NMB NMD NMJ NMM NMY NN2 NNC NNL NNM NNR NNS NO7 NOF NOM NOW NP9 NPB NPC NPK NPL NPR " +
    "NPU NPX NPZ NQ2 NQ8 NQ9 NQB NQC NQK NR2 NR3 NR6 NRD NRK NRO NRP NRR NRT NRU NRV NRW NS2 " +
    "NSB NSD NSF NSG NSH NSK NSL NSO NSP NST NSX NSY NSZ NT2 NT4 NTA NTD NTF NTH NTI NTK NTO " +
    "NTQ NTS NTT NTU NV2 NV3 NV8 NVC NVG NVR NW3 NW8 NWB NWD NWG NWI NWK NWM NWN NWO NWP NWS " +
    "NWV NWW NWZ NX2 NX3 NXC NXF NXG NY2 NYP NZO"],
];

const BY_CODE = new Map<string, readonly [SaveType, PakType]>();
for (const [save, pak, codes] of GAMES) for (const code of codes.split(" ")) BY_CODE.set(code, [save, pak]);

/** Games whose Japanese version, or one revision of it, was different. */
function exception(game: string, japan: boolean, revision: number): readonly [SaveType, PakType] | null {
  switch (game) {
    case "N3H": return japan ? ["sram", "rumble"] : ["none", "controller"]; //        Track & Field 2000
    case "ND3": case "ND4": return japan ? ["eeprom16k", "rumble"] : ["none", "controller"]; // Castlevania
    case "NDK": return japan ? ["eeprom4k", "none"] : ["none", "none"]; //            Dark Rift
    case "NK4": return [japan && revision < 2 ? "sram" : "eeprom16k", "rumble"]; //   Kirby 64
    case "NSM": return ["eeprom4k", japan && revision === 3 ? "rumble" : "none"]; //  Super Mario 64
    case "NWR": return ["eeprom4k", japan && revision === 2 ? "rumble" : "controller"]; // Wave Race 64
    case "NWT": return japan ? ["eeprom4k", "none"] : ["none", "controller"]; //      Wetrix
  }
  return null;
}

/** Homebrew says what it needs, in a way that began with flash cartridges:
 *  the code "ED", and the save type where the revision would be. */
const HOMEBREW_SAVES: readonly SaveType[] = ["none", "eeprom4k", "eeprom16k", "sram", "sram96k", "flash"];

/** What this game was sold with, or would want. */
export function hardwareFor(rom: N64Rom): Hardware {
  const game = rom.gameCode.slice(0, 3);
  const [save, pak] =
    exception(game, rom.gameCode[3] === "J", rom.version) ??
    BY_CODE.get(game) ??
    (game.slice(1) === "ED"
      ? ([HOMEBREW_SAVES[rom.version >> 4] ?? "none", "rumble"] as const)
      // Unknown: probably a changed or home-made game. A small EEPROM doesn't
      // disturb one that has no use for it.
      : (["eeprom4k", "controller"] as const));
  // In the other controllers a motor does no harm, and nobody has to look
  // after four sets of saves.
  const others = pak === "none" ? "none" : "rumble";
  return { save, paks: [pak, others, others, others] };
}

/** "save=sram paks=rumble,none,none,none", for movie files. */
export function describeHardware({ save, paks }: Hardware): string {
  return `save=${save} paks=${paks.join(",")}`;
}

export function parseHardware(text: string): Hardware | null {
  const m = /^save=(\w+) paks=(\w+),(\w+),(\w+),(\w+)$/.exec(text.trim());
  if (!m || !(m[1] in SAVE_BYTES)) return null;
  const paks = m.slice(2);
  if (!paks.every((p) => p === "none" || p === "controller" || p === "rumble")) return null;
  return { save: m[1] as SaveType, paks: paks as PakType[] };
}
