/**
 * Types for the ALTTP tracker plugin's testable exports. Plugins are
 * plain ES modules (user-authored JavaScript), so the specs that pin the
 * decode/logic layers declare the shape they rely on here.
 *
 * ALTTP トラッカーのプラグインがエクスポートするもののうち、テストで使うものの
 * 型。プラグインは普通の ES モジュール（ユーザーが書く JavaScript）なので、
 * デコードとロジックの部分を確かめるテストのために、必要な型をここで宣言する。
 */
declare module "*/alttp-tracker.js" {
  type Read = (addr: number) => number;
  type Flag = [offset: number, mask: number];

  export interface AlttpRom {
    valid: boolean;
    prizes: Record<string, { crystal: boolean; mask: number; kind: number }>;
    medallions: Array<string | null>;
    gtCrystals: number;
    ganonCrystals: number;
    mapReveals: boolean;
    swordless: boolean;
    keysanity: boolean;
    wildKeys: boolean;
    wildBigKeys: boolean;
    genericKeys: boolean;
    spots: Record<string, Array<[room: number, mask: number, item?: number]>>;
  }
  export interface AlttpUser {
    tiles: Record<string, { v: number; auto: number }>;
    sections: Record<string, number>;
    pins: string[];
    seen: boolean[];
    advanced: boolean;
  }
  export type Status = "ok" | "break" | "partial" | "inspect" | "none" | "cleared";
  export interface AlttpModel {
    auto: Record<string, number>;
    val: Record<string, number>;
    has: Record<string, number>;
    locations: Array<{
      name: string;
      status: Status;
      sections: Array<{ key: string; name: string; total: number; left: number; level: number; closed?: number; inLogic?: number }>;
    }>;
  }
  interface Dungeon {
    id: string;
    items: number;
    chests: Array<[number, number]>;
    extra: Array<[number, number, number]>;
  }

  export const ITEMS: Array<{
    id: string;
    max: number;
    view(
      v: number, marks: number, done: (name: string) => boolean, rom: AlttpRom,
    ): { img?: string; text?: string; dim?: boolean; tag?: string | false; badge?: number };
  }>;
  export const DUNGEONS: Array<Dungeon & { prize: number }>;
  export const PRIZELESS: Dungeon[];
  export const KEYS: Array<{ id: string; label: string; name: string; slot: number; small: number; big: number }>;
  export const GRID: string[][];
  export const KEY_GRID: Array<Array<string | null>>;
  export const NO_ROM: AlttpRom;
  export const LEVEL: { NONE: 0; INSPECT: 1; BREAK: 2; OK: 3 };
  export const LOCATIONS: Array<{
    name: string;
    at: Array<[string, number, number]>;
    gates: string[][];
    sections: Array<{ name: string; rules: string[]; flags?: Flag[]; dungeon?: string; prize?: string }>;
  }>;

  export function moduleInGame(m: number): boolean;
  export function decodeRom(read: Read): AlttpRom;
  export function decodeArt(read: Read): Record<string, { size: number; px: Uint8ClampedArray }> | null;
  export function evalRules(rules: string[], has: Record<string, number>): number;
  export function solveDungeon(
    id: string, spots: Array<[number, number, number?]>, has: Record<string, number>, rom: AlttpRom,
    held: number, heldBig: number,
  ): { level: Record<string, number>; keys: number };
  export function freshUser(): AlttpUser;
  export function compute(save: ArrayLike<number>, rom: AlttpRom, user: AlttpUser): AlttpModel;

  const plugin: { name: string; description?: string };
  export default plugin;
}
