/**
 * The two consoles, and how the boot ROM leaves them.
 *
 *   "gameboy"  the first Game Boy of 1989. Inside Nintendo it was the "Dot
 *              Matrix Game", DMG, and that is what test ROMs call it
 *   "color"    the Game Boy Color of 1998, CGB
 *
 * Where chips of different age behave differently, this core follows the
 * DMG-CPU C and the CPU CGB E, the last ones.
 *
 * == The boot ROM ==
 *
 * Every Game Boy starts with a small program of its own, 256 bytes in the
 * first one and 2 KB in the Color. It clears video memory, scrolls the logo
 * down, plays the "ba-ding", checks the cartridge's header, and disappears:
 * writing to $FF50 disconnects it for good, and the cartridge takes its place.
 *
 * It belongs to Nintendo, so it isn't here. This file sets everything to what
 * it would have been. That includes the clock counter and the position in the
 * picture, down to the clock: a program could tell the difference, and some
 * do, to find out which console they are on (mooneye: acceptance/boot_*,
 * misc/boot_*).
 *
 * 2 つの本体と、ブート ROM が終わったときの状態。
 *
 *   "gameboy"  1989 年の初代ゲームボーイ。任天堂の内部では「Dot Matrix Game」、
 *              DMG と呼ばれていて、テスト ROM もこの名前を使う
 *   "color"    1998 年のゲームボーイカラー、CGB
 *
 * チップの製造時期によって動作が違うところでは、それぞれの最後のリビジョンで
 * ある DMG-CPU C と CPU CGB E に合わせている。
 *
 * == ブート ROM ==
 *
 * どのゲームボーイも、最初に自分の小さなプログラムを実行する。初代では 256
 * バイト、カラーでは 2 KB。VRAM を消し、ロゴを上から下ろし、起動音を鳴らし、
 * カートリッジのヘッダを調べてから、姿を消す。$FF50 に書き込むと切り離され、
 * もう戻ることはなく、その場所にはカートリッジが現れる。
 *
 * ブート ROM は任天堂のものなので、ここには入っていない。このファイルが、すべて
 * をブート ROM が終わったときと同じ状態にする。クロックのカウンタや、画面のどこ
 * を描いているかも、1 クロック単位で合わせる。プログラムにはその違いがわかり、
 * どの本体で動いているかを調べるのに使うものもあるからだ（mooneye:
 * acceptance/boot_*、misc/boot_*）。
 */

import type { Apu } from "./apu/apu";
import type { Bus } from "./bus";
import { type GameBoyRom, logoOf } from "./cart/header";
import type { Cpu } from "./cpu/cpu";
import type { Interrupts } from "./interrupts";
import type { Joypad } from "./joypad";
import { colorsForOldGame } from "./old-game-colors";
import type { Shades } from "./ppu/palette";
import type { Ppu } from "./ppu/ppu";
import type { Timer } from "./timer";

export type Model = "gameboy" | "color";

/** What the player can choose for a game: another console than modelFor()
 *  gives, and how the first Game Boy's screen looks.
 *  ゲームごとにプレイヤーが選べるもの。modelFor()が選ぶのとは別の本体と、初代
 *  ゲームボーイの画面の色。 */
export interface GameBoyChoice {
  readonly model?: Model;
  readonly shades?: Shades;
}

/** "model=color", for movie files. A game may do different things on the two.
 *  The shades change nothing but the looks, so they don't matter here.
 *  "model=color"の形。ムービーのファイルに書く。同じゲームでも、2 つの本体では
 *  動作が違うことがある。画面の色は見た目が変わるだけなので、ここには含め
 *  ない。 */
export function describeGameBoy(model: Model): string {
  return `model=${model}`;
}

export function parseGameBoyHardware(text: string): GameBoyChoice | null {
  const m = /^model=(gameboy|color)$/.exec(text.trim());
  return m && { model: m[1] as Model };
}

/** What a game runs on unless the player wants something else.
 *  プレイヤーが何も選ばなければ、この本体で動かす。 */
export function modelFor(rom: GameBoyRom): Model {
  return rom.color === "none" ? "gameboy" : "color";
}

/** An old game on a Color: that one then behaves like its predecessor.
 *  カラーで動いている古いゲーム。このときカラーは、初代と同じように動作
 *  する。 */
export function isOldGame(rom: GameBoyRom, model: Model): boolean {
  return model === "color" && rom.color === "none";
}

interface Parts {
  cpu: Cpu;
  timer: Timer;
  ppu: Ppu;
  apu: Apu;
  irq: Interrupts;
  joypad: Joypad;
  bus: Bus;
}

export function skipBootRom(rom: GameBoyRom, model: Model, { cpu, timer, ppu, apu, irq, joypad, bus }: Parts): void {
  const old = isOldGame(rom, model);
  cpu.sp = 0xfffe;
  cpu.pc = 0x0100;
  // Games look at A to see where they are: $01 is a Game Boy, $11 a Color.
  // The other registers are what the last instructions happened to leave.
  // ゲームは A を見て、どの本体かを知る。$01 はゲームボーイ、$11 はカラー。ほか
  // のレジスタには、最後の命令がたまたま残した値が入っている。
  if (model === "gameboy") {
    cpu.a = 0x01;
    cpu.f = rom.bytes[0x14d] ? 0xb0 : 0x80; // from calculating the checksum
                                            // チェックサムの計算の結果
    cpu.bc = 0x0013;
    cpu.de = 0x00d8;
    cpu.hl = 0x014d;
    timer.counter = 0xabc8;
    ppu.startAt(153, 397);
    // Nobody has set these. They come up as anything, but mostly like this.
    // ここには誰も値を入れていない。電源投入時の値は決まっていないが、たいてい
    // はこうなる。
    ppu.regs.obp0 = ppu.regs.obp1 = 0xff;
    loadLogo(ppu, rom);
    showLogo(ppu);
  } else {
    cpu.a = 0x11;
    cpu.f = 0x80;
    cpu.bc = 0x0000;
    cpu.de = 0xff56;
    cpu.hl = 0x000d;
    timer.counter = 0x1ea0;
    ppu.startAt(144, 165);
    // The Color shows a picture of its own, but it still leaves the tiles of
    // the old logo in video memory, in case somebody relies on them.
    // カラーは独自の画面を表示するが、古いロゴのタイルも VRAM に残していく。
    // それを使うゲームがあるかもしれないからだ。
    loadLogo(ppu, rom);
    if (old) {
      timer.counter = 0x2674;
      cpu.de = 0x0008;
      cpu.hl = 0x007c;
      const colors = colorsForOldGame(rom.bytes);
      cpu.b = colors.titleSum;
      if (colors.needsLogo) {
        cpu.hl = 0x991a;
        showLogo(ppu);
      }
      for (let i = 0; i < 4; i++) {
        ppu.palettes.set(i, colors.bg[i]);
        ppu.palettes.set(32 + i, colors.obj0[i]);
        ppu.palettes.set(36 + i, colors.obj1[i]);
      }
      // The place after the last byte written. / 最後に書いたバイトの次の場所。
      ppu.palettes.writeSelect(0, 0x88);
      ppu.palettes.writeSelect(1, 0x90);
    }
  }
  ppu.regs.bgp = 0xfc;
  irq.requested = 0x01; // there has just been a VBlank / VBlank になったところ
  joypad.write(model === "gameboy" ? 0x00 : 0x30);

  fillWithNoise(bus.wram);
  fillWithNoise(bus.hram);
  if (model === "color") bus.wram.fill(0, 0x2000, 0x3000); // the boot ROM needs this bank
                                                           // このバンクはブート ROM が使う

  // The end of the "ba-ding": voice 1 is still on, but has faded out.
  // 起動音の終わり。チャンネル 1 はまだオンだが、音はもう消えている。
  apu.switch(true, false);
  for (const [register, value] of [
    [0x11, 0x80], [0x12, 0xf3], [0x25, 0xf3], [0x24, 0x77], [0x13, 0xc1], [0x14, 0x87],
  ]) apu.write(0xff00 | register, value);
  apu.fadeOut();
}

/** RAM holds something random when the power comes on, and programs have to
 *  live with that. Here it is the same every time, so that a recorded movie
 *  plays back exactly.
 *  電源を入れたとき、RAM の内容は決まっていない。プログラムは、それを前提に作ら
 *  なければならない。ここでは毎回同じにして、記録したムービーが正確に再生される
 *  ようにする。 */
function fillWithNoise(ram: Uint8Array): void {
  let v = 0x2545f491;
  for (let i = 0; i < ram.length; i++) {
    v ^= v << 13; // "xorshift", a simple generator of pseudo-random numbers
                  // "xorshift"。疑似乱数を作る簡単な方法
    v ^= v >>> 17;
    v ^= v << 5;
    ram[i] = v;
  }
}

/** The sign behind the logo, one byte for each row.
 *  ロゴの後ろに付く記号。1 行が 1 バイト。 */
const TRADEMARK = [0b00111100, 0b01000010, 0b10111001, 0b10100101, 0b10111001, 0b10100101, 0b01000010, 0b00111100];

/**
 * Put the logo's tiles where the boot ROM leaves them, for games that go on
 * with them. The header has it in half size. Each of its dots becomes 2 x 2, so
 * every half byte makes two rows of a tile.
 *
 * ロゴのタイルを、ブート ROM が残すのと同じ場所に置く。それを使い続けるゲームの
 * ため。ヘッダには半分の大きさで入っていて、1 つのドットを 2 x 2 に広げる。
 * そのため、4 ビットがタイルの 2 行分になる。
 */
function loadLogo(ppu: Ppu, rom: GameBoyRom): void {
  const { vram } = ppu.regs;
  const logo = logoOf(rom.bytes);
  const double = (half: number): number => {
    let row = 0;
    for (let i = 0; i < 4; i++) if (half & (1 << i)) row |= 3 << (i * 2);
    return row;
  };
  let at = 0x10; // tile 1 / タイル 1
  for (const byte of logo) {
    for (const half of [byte >> 4, byte & 0xf]) {
      vram[at] = vram[at + 2] = double(half);
      at += 4;
    }
  }
  TRADEMARK.forEach((row, i) => (vram[at + i * 2] = row));
}

/** And on the screen: two rows of twelve tiles in the middle.
 *  画面には、中央に 12 枚のタイルを 2 行並べる。 */
function showLogo(ppu: Ppu): void {
  const { vram } = ppu.regs;
  for (let i = 0; i < 12; i++) {
    vram[0x1904 + i] = 1 + i;
    vram[0x1924 + i] = 13 + i;
  }
  vram[0x1910] = 25;
}
