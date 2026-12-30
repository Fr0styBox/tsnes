# Game Boy Advance core

English | [日本語](README.ja.md)

A Game Boy Advance that is right to the cycle, as far as public tests can tell:
the processor, the memory, the timers and the picture chip.

**Only three commercial games have been run on it so far**, and only their first
minutes: Pokémon Emerald, Golden Sun: The Lost Age and Metroid Fusion, in their
English versions. Everything looked right. Nobody has compared the sound with a real
console. Expect surprises in other games, and please report them.

[docs/GBA.md](../../../docs/GBA.md) is a tour of the console that follows one frame
through this code. Begin there if you want to learn how it works.

## How it works

**Time passes on the bus.** The processor doesn't count cycles. It makes the same
accesses to memory as the real one, in the same order, and the bus knows how long
each takes. That depends on where it goes, on whether it continues the one before,
and on what else is using the memory. So no instruction has a cost of its own: it
follows from what the instruction does.

**Everything else is an event, or catches up.** What others can notice, such as a
timer that overflows, has an alarm clock ([events.ts](events.ts)). What nobody can
notice is put off: the picture and the sound are computed when something changes that
they depend on. The result is the same as doing it in every cycle, for a fraction of
the work. A test compares the two.

**Waiting is skipped.** Many games wait for the next picture by looking at a variable
until it changes. In Pokémon Emerald, that is half of all instructions. Once a pass
through such a loop has changed nothing at all, the clock is moved on by as many passes
as fit in before the next alarm ([waiting.ts](waiting.ts)). The result is the same to the
cycle, and that is tested, too.

**The BIOS is our own**, so no file is needed. Each of its functions is a commented
piece of TypeScript, and a small program in ARM code fills the places to which the
hardware jumps. A copy of Nintendo's BIOS can be opened in the settings. Then that is
executed instead, with the logo at the start.

## Where things are

| File | What it is |
|---|---|
| [gba.ts](gba.ts) | The console: connects the chips, runs frames, saves states |
| [bus.ts](bus.ts), [prefetch.ts](prefetch.ts) | Memory map, access times, what an empty address gives, reading ahead in the cartridge. **Start here.** |
| [events.ts](events.ts), [irq.ts](irq.ts), [dma.ts](dma.ts), [timers.ts](timers.ts) | What happens when: alarm clocks, interrupts, copying, counting |
| [waiting.ts](waiting.ts) | Loops that only wait, and how to skip them without anybody noticing |
| [keypad.ts](keypad.ts), [serial.ts](serial.ts), [io.ts](io.ts) | Buttons, the socket for the link cable, and the addresses of all registers |
| [cpu/](cpu/) | The ARM7TDMI: registers, modes and pipeline ([arm7tdmi.ts](cpu/arm7tdmi.ts)), the two instruction sets, shifter and multiplier |
| [ppu/](ppu/) | The picture: timing ([ppu.ts](ppu/ppu.ts)), backgrounds, sprites, and how they are put together ([compose.ts](ppu/compose.ts)) |
| [apu/](apu/) | The sound: the mixer ([apu.ts](apu/apu.ts)), four voices from the Game Boy, two channels for recordings |
| [bios/](bios/) | The functions of the BIOS, and the program around them ([program.ts](bios/program.ts)) |
| [cart/](cart/) | ROM, the kinds of save memory, and the clock |
| [cheats.ts](cheats.ts), [cheat-ciphers.ts](cheat-ciphers.ts) | CodeBreaker, GameShark and Action Replay codes, and their encryption |

## What it covers

- **CPU**: ARM and Thumb, all modes, and the behavior that the manual calls
  unpredictable, as far as the tests know it.
- **Picture**: all six modes, sprites, windows, blending, mosaic, and changes in the
  middle of a line. The CPU waits when the chip is using the memory, and sprites are
  missing when there isn't enough time for all of them.
- **Sound**: all six channels, in stereo, at the console's own output rate.
- **Cartridges**: SRAM, flash (64 and 128 KB), EEPROM (512 bytes and 8 KB), and the
  clock. The kind is found by the name of Nintendo's library in the ROM, and can be
  changed in the settings.
- **Savestates, movies, cheats, plugins**: as on the other consoles.

## What it passes

All of this runs with `npm test`, after `npm run download-arm7tdmi` (410 MB on disk)
and `npm run download-gba-tests`.

| Suite | Result |
|---|---|
| SingleStepTests for the ARM7TDMI: state and every access, 50,000 cases per file | 45/45 files, without the instructions for a debugger |
| jsmolka's CPU, memory, BIOS and save tests | 10/10 |
| FuzzARM: random instructions | 5/5 |
| mGBA's suite: memory, timing, timers, DMA, BIOS arithmetic, serial port | 6,986 of 6,986 checks |
| mGBA's suite, "Misc. edge cases" | 6 of 12 |
| mGBA's suite, video: is a scene the same as when it is drawn in a simpler way? | 6 of 7. In the last, 14 pixels differ |
| hw-test: picture, DMA, interrupts and timers, by the author of NanoBoyAdvance | all of the 15 ROMs used, and 5 more that come with a picture or photo |
| alyosha's tests: prefetch, DMA and interrupts in the middle of things, sound, saves | 119 of 124 |

What fails is listed by name in [gba-roms.spec.ts](../../../tests/gba-roms.spec.ts) and
[gba-alyosha.spec.ts](../../../tests/gba-alyosha.spec.ts), each with the reason, and the
tests fail if that list changes. In short: mGBA's six expect numbers from another build of
the ROM. Of alyosha's five, two are about an instruction that no assembler produces, one
about samples faster than any game plays them, one needs Nintendo's BIOS, and one we don't
understand.

There is no public test that says whether the sound is right, except for how the samples
arrive. So it has tests of our own, which measure frequencies, volumes and lengths. The same
goes for layers, windows and blending.

## Speed

Milliseconds per frame, where 16.7 is full speed. Measured in December 2026.

| | Average | Slowest 5% |
|---|---|---|
| Pokémon Emerald, the opening, on the page, Apple M4 | 3.2 | 4.1 |
| Golden Sun: The Lost Age, entering the name | 4.4 | 4.9 |
| Metroid Fusion, the opening | 2.1 | 2.4 |

It hasn't been measured on a phone. The core runs on the page itself, not on a thread of
its own as the N64 does.

## What is deliberately different

- Without Nintendo's BIOS, a game starts at once, without the logo.
- In a movie, the clock in the cartridge begins on January 1st, 2000. Otherwise, it
  follows the clock of your device.
- Writing to flash memory takes no time.
- Colors are shown as the program asks for them. The first model's screen was dark, and
  games used brighter colors to make up for that. The picture filter "LCD" makes them
  paler, as they were on that screen.

## What is missing or untested

**Missing**

- Link cable and wireless adapter. The socket behaves as if nothing was plugged in.
- Sensors in the cartridge (tilt, rotation, sunlight), rumble, and the e-Reader.
- Game Boy and Game Boy Color games. The real console has a second processor for them.
  Here, they run in [a core of their own](../gameboy/README.md).
- The music player in the BIOS. Hardly any game uses it; they bring their own.
- The clock's alarms.
- In cheats: codes for the button on the device, for a changed key (DEADFACE), and for
  lists of addresses.

**Known to be wrong**

- If a background is switched on in the middle of a line, the console first shows what is
  left of the tile it read last. Here, nothing is shown for these few pixels. (mGBA's
  "Layer toggle 2".)

**Assumed, because no test we know of tells**

- Picture: what is read when a background is scrolled by part of a tile; tiles beyond the 64 KB for backgrounds; mosaic for sprites,
  vertically; how long sprites take that are partly outside; semi-transparent sprites in
  windows.
- Sound: what the four voices do in the Game Boy's odd cases (changing the volume while a
  note plays, reading the wave while it plays), and in which cycle the output begins.
- BIOS: how long unpacking, the rotation tables and the functions for sound take. They
  can't be compared with the original without a copy of it. The tests for that exist, and
  are skipped without the file `roms/gba/bios.bin`.
- EEPROM and the clock follow the data sheets, and only have tests of our own.
- The key for GameShark codes, versions 1 and 2. The keys of the other devices were checked
  with published codes.
