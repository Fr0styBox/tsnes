# Game Boy core

English | [日本語](README.ja.md)

The first Game Boy (1989) and the Game Boy Color (1998), exact to the clock.
Everything follows from one rule: each machine cycle of the CPU is one call of
the bus, and within it the PPU, the timer and the sound advance four clocks.
There is no scheduler and nothing to catch up on.

[docs/GAMEBOY.md](../../../docs/GAMEBOY.md) is a guided tour of this core. This
page is the overview.

## Where things are

| File | What it is |
|---|---|
| [gameboy.ts](gameboy.ts) | The console: connects the chips, runs frames, saves states |
| [bus.ts](bus.ts) | Memory map, timing, both kinds of DMA, double speed. **Start here.** |
| [model.ts](model.ts) | The two consoles, and the state in which their boot ROMs leave them |
| [old-game-colors.ts](old-game-colors.ts) | The colours that the Color gives to old games |
| [cpu/cpu.ts](cpu/cpu.ts) | The SM83: all opcodes, HALT, STOP |
| [interrupts.ts](interrupts.ts), [timer.ts](timer.ts) | Who wants the CPU's attention; the counter that much of the console listens to |
| [joypad.ts](joypad.ts), [serial.ts](serial.ts) | The buttons; the link port, with nothing plugged in |
| [ppu/ppu.ts](ppu/ppu.ts) | The PPU's timetable, STAT, and who may use its memory when |
| [ppu/pipeline.ts](ppu/pipeline.ts) | One line of the picture, dot by dot |
| [ppu/registers.ts](ppu/registers.ts), [ppu/palette.ts](ppu/palette.ts) | What a program can set; shades and colours |
| [ppu/oam-bug.ts](ppu/oam-bug.ts) | How the first Game Boy destroys its own sprites |
| [apu/](apu/) | Four voices, the sequencer, the mixer |
| [cart/](cart/) | The header, and one file per mapper |
| [cheats.ts](cheats.ts) | Game Genie, GameShark and raw codes |

## One core, two consoles

The Color contains everything that the first Game Boy has, and adds to it. So
the differences are single conditions at the place where the hardware was
changed: `if (this.color)`.

Games made for the Color run on one. All others run on a first Game Boy, and the
settings can change that for each game. On a Color, an old game gets the
colours that the real console would give it.

Chips of different age differ in details. This core follows the last revision
of each console, DMG-CPU C and CPU CGB E.

## Cartridges

| Chip | ROM, RAM up to | Known from |
|---|---|---|
| none | 32 KB, 8 KB | Tetris |
| MBC1 | 2 MB, 32 KB | Super Mario Land, Link's Awakening |
| MBC2 | 256 KB, 512 half bytes | Final Fantasy Adventure |
| MBC3 | 2 MB, 32 KB, clock | Pokémon Red, Gold, Crystal |
| MBC5 | 8 MB, 128 KB, rumble | Pokémon Yellow, Pokémon Pinball |

Save files are the RAM as it is. If there is a clock, it follows behind, in the
48 bytes that other emulators use, too.

**The clock** counts the time of the emulated console, so that a movie always
plays back the same. While somebody plays, the page also tells it what time it
is (`setWallClock()`). That is how a day passes in Pokémon while the page is
closed.

## What it passes

All of this runs with `npm test`, after `npm run download-gameboy-tests`. Most
ROMs run on both consoles, and each of these counts as a test. ROMs that are
made for other revisions or other models are left out.

| Suite | Result |
|---|---|
| [SM83 vectors](https://github.com/SingleStepTests/sm83), 1,000 cases per opcode | 500/500 |
| blargg: cpu_instrs, instr_timing, mem_timing, halt_bug, interrupt_time, oam_bug, dmg_sound, cgb_sound | 16/16 |
| [Mooneye](https://github.com/Gekkio/mooneye-test-suite) | 180/180 |
| Mooneye, Wilbert Pol's version | 183/186 |
| dmg-acid2, cgb-acid2, cgb-acid-hell, rtc3test, MBC3 Tester and others | 33/33 |
| [Mealybug Tearoom](https://github.com/mattcurrie/mealybug-tearoom-tests) | 44/46 |
| [GBMicrotest](https://github.com/aappleby/GBMicrotest) | 480/482 |
| [AGE](https://github.com/c-sp/age-test-roms) | 44/49 |
| [SameSuite](https://github.com/LIJI32/SameSuite), without the Super Game Boy | 68/69 |

The thirteen that fail are listed in the specs, each with the reason as far as
it is known. In short:

- **Which clock comes first after a change of speed** (four of AGE's). The
  Color's chips can come out of it shifted against each other by less than an
  M-cycle, and this core doesn't model all of that.
- **LYC written in the same cycle in which LY changes** (three of Wilbert Pol's).
  Gambatte's tests want the opposite.
- **The choice of tiles, changed while a tile is fetched**, on the Color (two of
  Mealybug's). One tile is wrong, in a single line.
- Four more ask about single clocks, in OAM, STAT, HALT and the noise voice.

There is one more suite, which isn't part of `npm test`:
[Gambatte](https://github.com/sinamas/gambatte)'s has thousands of ROMs that ask
at which clock exactly something happens. They were measured on an older Color
(CPU CGB C), so not all of them can pass here. `npx vite-node
scripts/gambatte.ts` counts 4,803 of 5,225.

Further tests check that two runs are identical, that a savestate leads to
exactly the same future, that movies replay bit for bit, and that the clock
catches up. They need no downloads.

As in the NES core, some timing constants were found by trying values against
these ROMs, and several only work together. The comments beside them name the
ROM. Don't change one without running all of the suites again.

## What is missing

- The link cable, infrared, and everything that was plugged in: the printer, the
  four-player adapter.
- Super Game Boy borders and colours.
- Cartridges with rare chips: MBC6, MBC7 (Kirby Tilt 'n' Tumble), HuC1, HuC3,
  MMM01, TAMA5, and the Game Boy Camera. Opening one gives an error that names the
  chip.
- The boot animation. The boot ROM is Nintendo's, so games start right away.
- The Game Boy Advance. It plays these games, too, but is another console.
