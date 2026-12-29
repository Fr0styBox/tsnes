# SNES core

English | [日本語](README.ja.md)

A SNES (NTSC) with two exact CPUs and a picture that is drawn one line at a
time. It runs games on plain LoROM and HiROM cartridges. The game it has been
tried with most is A Link to the Past.

## How it works

**Time** is counted in master clocks, at 21.477 MHz. As on the NES, the CPU's
memory accesses drive everything else, but here an access takes 6, 8 or 12
clocks depending on the address. Refreshing the memory chips and DMA take
their share on top. The beam position is counted in the same clocks, so
interrupt timers, HDMA and the CPU can't drift apart.

**Sound** comes from a second computer with its own CPU, 64 KB of RAM and a
sample player. On a real console it has its own crystal and runs independently.
Here it runs at the exact nominal ratio to the main clock, because a movie has
to play back the same way every time. It catches up whenever the main CPU
talks to it, and once per line. Games boot through the real 64-byte boot ROM.

**The picture** is put together line by line, at the start of each line and
after HDMA has written its registers. That is the granularity games were
written for. Games that change registers in the middle of a line are the
exception, and those changes only show on the next line.

## Where things are

| File | What it is |
|---|---|
| [snes.ts](snes.ts) | The console: connects the chips, runs frames, saves states |
| [bus.ts](bus.ts) | Memory map and access times, DMA and HDMA, timers, interrupts, controllers. **Start here.** |
| [cpu/cpu65816.ts](cpu/cpu65816.ts) | The 65C816: all 256 opcodes, native and emulation mode, decimal mode |
| [ppu/ppu.ts](ppu/ppu.ts) | Backgrounds, Mode 7, 128 sprites, windows, color math, mosaic |
| [apu/spc700.ts](apu/spc700.ts) | The sound module's CPU |
| [apu/dsp.ts](apu/dsp.ts) | Its sample player: eight voices, envelopes, echo |
| [cart.ts](cart.ts) | Finding the header, and with it the memory mapping |
| [cheats.ts](cheats.ts) | Game Genie and Pro Action Replay codes |

## What it passes

All of this runs with `npm test`, after the downloads named below.

| Suite | Result | Download |
|---|---|---|
| SingleStepTests for the 65C816: state and every bus cycle | 512/512 files | `download-65816` |
| SingleStepTests for the SPC700 | 256/256 files | `download-spc700` |
| PeterLemon's CPU test ROMs, read off the emulated screen | 23/23 | `download-snes-tests` |

There are no comparable suites here for the PPU and the sample player. They
have tests of their own for single features, so expect bugs there first.

## What is missing

- Chips in the cartridge: Super FX, SA-1, DSP-1 and the rest.
- The high-resolution modes 5 and 6, and interlacing. They are shown at 256
  pixels per line.
- Offset-per-tile scrolling in modes 2, 4 and 6.
- Changes in the middle of a line, see above.
- Stereo. The sample player works in stereo, but the two channels are mixed
  into one on the way out.
- Multiplying and dividing in hardware is instantaneous; a real console takes
  8 or 16 CPU cycles.
- PAL consoles, and adapters for more than two controllers.
