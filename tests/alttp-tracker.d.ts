/**
 * Types for the ALTTP tracker plugin's testable exports. Plugins are
 * plain ES modules (user-authored JavaScript), so the spec that pins
 * the WRAM decode layer declares the shape it relies on here.
 */
declare module "*/alttp-tracker.js" {
  export interface AlttpTile {
    id: string;
    name: string;
    glyph: string;
    lit: boolean;
    badge: string;
  }

  export interface AlttpDecode {
    module: number;
    inGame: boolean;
    items: AlttpTile[];
    pendants: number;
    crystals: number;
  }

  export const ITEMS: ReadonlyArray<{ id: string; name: string; glyph: string }>;
  export function decodeAlttp(read: (addr: number) => number): AlttpDecode;

  const plugin: {
    name: string;
    description?: string;
  };
  export default plugin;
}
