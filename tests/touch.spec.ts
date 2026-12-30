import { describe, expect, it } from "vitest";
import { GameBoyButton } from "../src/cores/gameboy/joypad";
import { Button as NesButton } from "../src/cores/nes/controller";
import * as Gc from "../src/cores/gamecube/pad";
import { GbaButton } from "../src/cores/gba/keypad";
import { N64Button, packPad } from "../src/cores/n64/n64";
import { SnesButton } from "../src/cores/snes/snes";
import { Input } from "../src/web/input";

describe("on-screen controls", () => {
  it("splits the D-pad into eight directions with a dead centre", () => {
    const input = new Input();
    const at = (deg: number, r = 0.8) =>
      input.setTouch(0, Math.cos((deg * Math.PI) / 180) * r, Math.sin((deg * Math.PI) / 180) * r);
    expect([0, 45, 90, 135, 180, 225, 270, 315].map((d) => at(d))).toEqual(
      ["R", "DR", "D", "DL", "L", "UL", "U", "UR"],
    );
    expect(at(20)).toBe("R");
    expect(at(25)).toBe("DR");
    expect(at(0, 0.1)).toBe("");
    expect(input.poll(0)).toBe(0);
  });

  it("uses each console's own button bits, for player 1 only", () => {
    const input = new Input();
    input.setTouch(NesButton.A, -1, 0);
    expect(input.poll(0)).toBe(NesButton.A | NesButton.Left);
    expect(input.poll(1)).toBe(0);
    input.setSystem("snes");
    expect(input.poll(0)).toBe(0); // nothing carries over / 前の本体での入力は残らない
    input.setTouch(SnesButton.Y | SnesButton.B, 0.7, -0.7);
    expect(input.poll(0)).toBe(SnesButton.Y | SnesButton.B | SnesButton.Up | SnesButton.Right);
    input.setSystem("gameboy");
    input.setTouch(GameBoyButton.B, 0, 1);
    expect(input.poll(0)).toBe(GameBoyButton.B | GameBoyButton.Down);
    input.setSystem("gba");
    input.setTouch(GbaButton.L | GbaButton.B, 0.7, 0.7);
    expect(input.poll(0)).toBe(GbaButton.L | GbaButton.B | GbaButton.Down | GbaButton.Right);
  });

  it("drives the N64's analog stick", () => {
    const input = new Input();
    input.setSystem("n64");
    input.setTouch(N64Button.A, 0.5, 1);
    expect(input.poll(0)).toBe(packPad(N64Button.A, 42, -84) >>> 0);
  });

  it("drives both of the GameCube's sticks, and shoulder buttons all the way", () => {
    const input = new Input();
    input.setSystem("gamecube");
    input.setTouch(Gc.GcButton.R | Gc.GcButton.A, -0.5, 0, 0, 1);
    expect(input.poll(0)).toBe(Gc.packPad(Gc.GcButton.R | Gc.GcButton.A, -50, 0));
    expect(input.pollMore(0)).toBe(Gc.packMore(0, -100, 0, 255));
  });
});
