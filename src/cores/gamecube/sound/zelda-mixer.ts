/** Silent for now. */
import type { GameCubeMemory } from "../memory";
export class ZeldaMixer {
  voiceCount = 0;
  constructor(readonly mem: GameCubeMemory, readonly aram: Uint8Array) {}
  setUp(voices: number, _blocks: number, _tables: number, _afc: number, _echoes: number): void { this.voiceCount = voices; }
  begin(_volume: number, _left: number, _right: number): void {}
  beginFrame(): void {}
  play(_voice: number): boolean { return false; }
  endFrame(): void {}
}
