# How tsnes works: a tour of the NES through its emulator

English | [日本語](ARCHITECTURE.ja.md)

This document goes through the console in the order the code does. Each
section names the file that implements it, and the files explain the details
in their comments. The terms are those of the NESDev wiki, so you can look
things up there: https://www.nesdev.org/wiki/

## Timing: every memory access is one cycle

A 6502 uses the memory bus on every single cycle. It has no idle cycles, only
reads whose result it throws away. tsnes builds its timing on that:

> Every CPU memory access costs exactly one CPU cycle, and within it the rest
> of the console advances: the PPU by 3 dots (two before the data is
> transferred, one during it) and the APU by 1 cycle.

This rule is implemented in [bus.ts](../src/cores/nes/bus.ts), and it is why
there is no scheduler, no event queue and no code for catching up. As long as
the CPU makes the same reads and writes in the same order as the real one, the
things that depend on timing come out right without code of their own: NMIs in
the middle of an instruction, sprite 0 hits read through $2002, MMC3 IRQs at the
right pixel, DMC DMA that disturbs a controller read. The accuracy test ROMs in
`npm test` check that this holds.

## The console (src/cores/nes/nes.ts)

`Nes` connects the parts and offers `runFrame()`. It guarantees two things:

- **Determinism**: it uses no clock and no random numbers. The same ROM with
  the same input for each frame always gives the same result, bit for bit.
  Replaying a TAS (movie.ts) needs nothing more than this and a list of inputs.
- **Complete savestates**: every field that can change, in every component, is
  written by `saveState()` ([serialize.ts](../src/cores/shared/serialize.ts)).
  The determinism tests notice if one was forgotten.

## The CPU: the 6502 in the 2A03 (src/cores/nes/cpu/cpu.ts)

One `switch` covers all 256 opcodes, and each case spells out what happens on
the bus. The parts that need explaining:

- **Dummy accesses.** An indexed read that crosses a page first reads from the
  address without the carry. Indexed writes and read-modify-write instructions
  always do that. Read-modify-write instructions also write the old value back
  before the new one. Games and tests can see all this through registers with
  side effects.
- **When interrupts are polled.** At the end of each instruction the CPU looks
  at the interrupt signals as they were one cycle earlier. We model that with a
  shift register two entries deep (`pollNow*` → `pollPrev*`), which the bus
  updates every cycle. The delayed effect of CLI, SEI and PLP on the I flag, the
  immediate effect of RTI, the IRQ that a taken branch ignores, and the NMI that
  takes over a BRK all follow from it, plus one explicit erase in `branch()`
  (see blargg's 5-branch_delays_irq).
- **Reset** is an interrupt sequence whose stack writes are turned into reads.
  That is why SP ends up at $FD and the first instruction runs at cycle 7
  (`CYC:7` in nestest).

The tracer ([trace.ts](../src/cores/nes/cpu/trace.ts)) prints lines in
Nintendulator's format, so that the whole CPU can be compared with the nestest
golden log. No other single test is as strict.

## The PPU: the picture, dot by dot (src/cores/nes/ppu/ppu.ts)

The PPU goes through 262 scanlines of 341 dots, three dots per CPU cycle.
`step()` does the work of one dot. The sections of the file follow the
hardware:

- **Scrolling (Loopy's v, t, x and w)**: one 15-bit register, `v`, is both the
  $2007 pointer and the current scroll position. `t` is a prepared copy that is
  loaded into `v` at dot 257 (horizontal part) and at dots 280-304 of the
  pre-render line (vertical part). Games split the screen by changing these
  registers in the middle of a frame.
- **Background**: every 8 dots the PPU fetches a nametable byte, an attribute
  byte and two pattern planes, which go into 16-bit shift registers. The pixel
  is bit `15 - fineX`, so scrolling by less than a tile takes no extra work.
- **Sprite evaluation**: at dots 65-256 a small state machine copies the
  sprites of the next line from OAM to secondary OAM. After the eighth sprite,
  a bug in the chip makes it move through OAM diagonally. The sprite overflow
  flag is therefore sometimes wrong, and here it is wrong in the same cases.
- **Sprite 0 hit, races at $2002, the dot skipped in odd frames**: a few lines
  each, with a comment that names the test ROM behind them.
- **Fetches of two dots**: the PPU's data pins are also the low address pins, so
  each fetch has a dot for the address (`latchAddress()`) and one for the data
  (`fetch()`). A $2006 write or $2007 read in between makes it read from a
  mix of two addresses.
- **Delayed register writes**: $2001, $2006 and $2007 take effect 2-4 dots
  after the CPU cycle ends (`landRegisterEffects()`).
- **Watching A12**: every address on the PPU bus goes through `watchA12()`,
  which has the low-pass filter that the MMC3 needs. It gets the address on the
  first dot of the fetch.
- **Leftovers**: switching rendering off stops all of this where it is, and
  resets nothing. Switching it back on in the middle of a frame can
  therefore overwrite OAM or draw stale sprites. AccuracyCoin tests most of
  these cases.

Colors come from a table of 512 entries (64 colors × 8 emphasis settings), built
in [palette.ts](../src/cores/nes/ppu/palette.ts).

## The APU: sound (src/cores/nes/apu/)

[channels.ts](../src/cores/nes/apu/channels.ts) implements the five channels as
the counters they are in the chip: a timer drives a sequencer, and the envelope
and length counter decide how loud it is and when it stops.
[apu.ts](../src/cores/nes/apu/apu.ts) has the frame counter and the mixer. The
frame counter gives the quarter and half frame clocks and the frame IRQ, at
cycles that were found with blargg's jitter tests. The mixer isn't linear, and
uses lookup tables of the measured DAC curves. The output is reduced from
1.79 MHz to the sample rate of the audio device with a box filter, followed by an
approximation of the console's analog filters (high-pass at 90 Hz and 440 Hz,
low-pass at 14 kHz).

When the DMC channel fetches a sample by DMA, it stops the CPU, by way of the
bus. While it is stopped, the CPU repeats the read it was about to make, and if
that is one of $4016, the controller is clocked twice. On the real console, this is how games lose button
presses while a sample plays.

## Cartridges (src/cores/nes/cart/)

`Mapper` keeps the banks as tables of offsets (four 8 KiB slots for PRG, eight
1 KiB slots for CHR), so an access through them costs a shift and an addition.
Nametable mirroring is a table with 4 entries, which also covers AxROM's
switching between two single screens. The comment at the top of each mapper says
what the board was made for: NROM (no switching), UxROM (one fixed bank, one
switchable), CNROM (switches CHR), MMC1 (registers written one bit at a time, 5
bits in all), AxROM (32 KiB banks and the screen switch), MMC3 (small banks and
the scanline counter on A12).

## The frontend (src/web/)

- [emu-host.ts](../src/web/emu-host.ts): the main loop. Audio sets the pace: at
  each animation frame, it emulates until the audio buffer holds about 60 ms.
  The picture can't drift away from the sound, as it has no clock of its own.
- [audio.ts](../src/web/audio.ts) and `public/audio-worklet.js`: a lock-free
  ring buffer in a SharedArrayBuffer leads to the audio thread. If the page
  isn't cross-origin isolated, postMessage is used instead. Always in stereo;
  the NES is mono, and the SNES core mixes its two channels into one for
  now, so both play the same on either side.
- [n64-server.ts](../src/web/n64-server.ts) and
  [remote-n64.ts](../src/web/remote-n64.ts): the N64 on a thread of its own,
  and its stand-in on the page. The page orders frames and the worker
  delivers them. Each order carries its input, so movies stay exact. The NES,
  SNES, Game Boy and Game Boy Advance need so little time that they run on the
  page.
- [remote-gamecube.ts](../src/web/gamecube/remote-gamecube.ts): the same for
  the GameCube, which needs two threads: one runs the console, the other draws
  its pictures with the graphics chip, on a canvas that belongs to it. The
  page never sees those pixels.
- [video.ts](../src/web/video.ts): the PPU's framebuffer (ABGR) is laid out
  in memory like ImageData, so showing it takes one copy.
- [filters.ts](../src/web/filters.ts): optional picture filters as
  WebGL2 shaders over the finished frame: Smooth and Soft for all, Scanlines
  and CRT for consoles on a TV set, LCD for the handhelds. Off by default, and
  chosen in Settings or the phone menu. The GameCube's worker for drawing uses
  the same shaders.
- [monitor.ts](../src/web/monitor.ts) and
  [monitor-view.tsx](../src/web/monitor-view.tsx): the performance monitor over
  the game. Each core keeps totals (`meters()` in
  [machine.ts](../src/cores/machine.ts)), such as the frames in which the game
  read the controller, and once a second the monitor looks at how much they have
  grown. Cores have no clock, so for times they are given one, and only while
  somebody is looking.
- [touch.tsx](../src/web/touch.tsx): the phone's on-screen controls. They
  feed the same controller word per frame as keyboard and gamepads.
- [movie.ts](../src/cores/shared/movie.ts): a TAS recording is one number per
  controller per frame (two on the GameCube, with its analog controls). NES
  movies import and export as FM2, for FCEUX. The other consoles use `.tsm`.
- [input-viewer.ts](../src/web/input-viewer.ts): draws the controllers over the
  game. Each is a list of buttons and sticks with their places. The page and the
  videos use the same function.
- [export/](../src/web/export/): makes a video file from a movie. A worker runs
  the movie again on a console of its own ([film.ts](../src/web/export/film.ts)),
  has the browser compress each frame
  ([export-worker.ts](../src/web/export/export-worker.ts)), and writes the MP4
  file itself ([mp4.ts](../src/web/export/mp4.ts), which explains the format). The
  time of each frame comes from the console, not from a clock. So none is
  missing, however fast or slow the computer is.
- [input.ts](../src/web/input.ts) and [rumble.ts](../src/web/rumble.ts):
  keyboard, gamepads and touch become one pad word per player, and the N64's
  Rumble Pak or a Game Boy cartridge with a motor shakes whatever can shake.
- [hardware.tsx](../src/web/hardware.tsx): what a player can choose for each
  game, such as the N64's save chip, or on which Game Boy it runs.
- [cheats.ts](../src/cores/nes/cheats.ts): how Game Genie codes are scrambled
  into letters, how they replace what the CPU reads, and codes that hold a
  value in RAM. Each core has its own kinds. The GameCube's
  [Gecko codes](../src/cores/gamecube/cheats/gecko-codes.ts) are a small
  programming language.

## How we know it is right

`npm test` checks it in three ways:

1. **The nestest golden log**: the CPU is compared line by line with an
   emulator known to be right, cycle counts included.
2. **blargg's test ROMs**: about 100 ROMs for CPU timing, PPU races, sprites,
   the APU, resets and MMC3 IRQs. They run without a screen. The result is read
   from $6000, or from the nametable.
3. **Determinism tests**: two fresh runs are identical, a savestate leads to
   the same future, a TAS with a re-record replays correctly, and saving again
   gives the same bytes.

Where a behavior is odd on purpose (the sprite overflow bug, the $2002 race,
the differences between MMC3 revisions), the comment beside it names the test
ROM that requires it. A good way to get to know the NES is to read those
comments, break the code they describe, and see which tests fail and how.

## The other consoles (src/cores/)

This tour covers the NES core. The [SNES core](../src/cores/snes/README.md), the
[N64 core](../src/cores/n64/README.md), the
[GameCube core](../src/cores/gamecube/README.md), the
[Game Boy core](../src/cores/gameboy/README.md) and the
[Game Boy Advance core](../src/cores/gba/README.md) follow the same principles:
they are deterministic, don't use the DOM, and have the explanations where the
hardware is implemented. What to know before reading them:

- **SNES**: the unit of time is again one memory access by the CPU, but an
  access takes 6, 8 or 12 master clocks. The APU is a second computer, kept in
  step by the nominal ratio of the two crystals. The PPU draws a whole scanline
  at a time.
- **N64**: the goal is no longer that every cycle is right, but that games run
  as they should. The state of the processors is exact, and the timing of
  memory and DMA is approximate. Each approximation is documented where it is
  made. The RSP runs the real microcode and the RDP draws in software, so
  everything can be tested without a screen, mostly with krom's test ROMs. The
  processors are compiled to WebAssembly while the game runs:
  [WEBASSEMBLY.md](WEBASSEMBLY.md) explains how, and WebAssembly itself.
- **GameCube**: the processor is compiled in the same way, but the rest is one
  level higher. The graphics chip's commands are translated for WebGL 2
  instead of being drawn in software, and the most common sound programs are
  rebuilt instead of executed. So the picture can differ slightly between devices. Memory,
  timing and sound can't. Dolphin is what it is compared with.
- **Game Boy**: the closest relative of the NES core, and as exact. The unit of
  time is a machine cycle of the CPU, with or without a memory access.
  [GAMEBOY.md](GAMEBOY.md) is a tour like this one.
- **Game Boy Advance**: exact to the cycle again. As on the SNES, an access to
  memory takes as long as its address demands, but the other chips aren't moved on
  with each of them. They have alarm clocks for what others can notice, and do the
  rest later, all at once. It has a tour of its own: [GBA.md](GBA.md).
