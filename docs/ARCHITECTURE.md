# How tsnes works — a tour of the NES through its emulator

This document reads the machine in the same order the code does. Every
section names the file that implements it; the files carry the detailed
commentary. NESDev wiki terminology is used throughout so you can cross-
reference: https://www.nesdev.org/wiki/

## The one idea everything hangs on

A 6502 touches the memory bus on **every single cycle** — there are no
idle cycles, only reads nobody cares about. tsnes turns that into its
timing model:

> Every CPU memory access costs exactly one CPU cycle, and inside each
> access the rest of the machine advances: 3 PPU dots (two before the
> data transfer, one during it) and 1 APU cycle.

That single rule, in [bus.ts](../src/cores/nes/bus.ts), is why there is no
scheduler, no event queue, and no "catch-up" logic anywhere: if the CPU
performs the hardware's exact sequence of reads and writes, every
timing-sensitive behavior — mid-instruction NMIs, sprite-0 hits read
through $2002, MMC3 IRQs landing on the right pixel, DMC DMA corrupting
a controller read — falls out by construction. The accuracy test ROMs
in `npm test` exist to prove that sentence.

## The console (src/cores/nes/nes.ts)

`Nes` wires the parts together and exposes `runFrame()`. Two contracts
matter:

- **Determinism**: no wall-clock, no randomness; same ROM + same
  per-frame inputs ⇒ bit-identical execution forever. TAS replay
  (movie.ts) is nothing more than this contract plus a list of inputs.
- **Serializability**: every mutable field of every component is
  written by `saveState()` ([serialize.ts](../src/cores/shared/serialize.ts)).
  The determinism specs catch any field someone forgets.

## CPU — the 2A03's 6502 core (src/cores/nes/cpu/cpu.ts)

The dispatch is one `switch` over all 256 opcodes; each case spells out
its bus traffic. The interesting machinery:

- **Dummy accesses.** Indexed reads that cross a page read the
  un-carried address first; indexed writes and read-modify-writes
  always do; RMW instructions write the old value back before the new
  one. Games and tests observe these through registers with side
  effects.
- **The interrupt poll pipeline.** Hardware polls interrupts with
  one-cycle-stale signals at the end of each instruction. We model it
  with a two-deep shift register (`pollNow*` → `pollPrev*`) updated
  every cycle by the bus. CLI/SEI/PLP "delayed I" behavior, RTI's
  immediate effect, the taken-branch IRQ-ignore quirk, and NMI
  hijacking of BRK all come out of this one mechanism (plus one
  explicit erase in `branch()` — see blargg's 5-branch_delays_irq).
- **Reset** is an interrupt sequence with the stack writes turned into
  reads — which is why SP lands at $FD and the first instruction
  executes at cycle 7 (nestest's `CYC:7`).

The tracer ([trace.ts](../src/cores/nes/cpu/trace.ts)) prints Nintendulator-
format lines so the whole CPU can be diffed against the canonical
nestest golden log — our strictest single test.

## PPU — a television chase (src/cores/nes/ppu/ppu.ts)

The PPU renders 341 dots × 262 scanlines, three dots per CPU cycle.
`step()` is one dot of work; the file's sections mirror the hardware:

- **Loopy v/t/x/w**: one 15-bit register (`v`) is simultaneously the
  $2007 pointer and the live scroll position; `t` is the staged copy,
  reloaded into `v` at dot 257 (horizontal) and dots 280-304 of the
  pre-render line (vertical). Split-screen scrolling tricks are just
  games exploiting this shared plumbing mid-frame.
- **Background pipeline**: an 8-dot fetch ritual (nametable byte,
  attribute byte, two pattern planes) feeding 16-bit shift registers;
  the pixel is bit `15 - fineX` — free sub-tile scrolling.
- **Sprite evaluation**: dots 65-256 run a small state machine copying
  in-range OAM entries to secondary OAM — including the silicon bug
  where, after 8 sprites, the scan walks OAM *diagonally* (the sprite
  overflow flag's false positives/negatives are faithfully wrong).
- **Sprite 0 hit, $2002 races, the odd-frame skipped dot**: each is a
  few lines with a comment explaining which test ROM pins it down.
- **Two-dot fetches**: the PPU's data pins double as the low address
  pins, so each fetch is an address dot (`latchAddress()`) and a data dot
  (`fetch()`). A $2006 write or $2007 read in between makes it read from
  a mix of two addresses.
- **Register writes in flight**: $2001, $2006 and $2007 take effect 2-4
  dots after the CPU cycle ends (`landRegisterEffects()`).
- **A12 watching**: every PPU bus address flows through `watchA12()`,
  with the low-pass filter MMC3 needs. It hears an address on the fetch's
  first dot.
- **Leftovers**: switching rendering off freezes this machinery instead of
  resetting it, so switching it on mid-frame can overwrite OAM or draw
  stale sprites. AccuracyCoin tests most of these cases.

Color is a 512-entry lookup (64 colors × 8 emphasis states) built in
[palette.ts](../src/cores/nes/ppu/palette.ts).

## APU — clockwork sound (src/cores/nes/apu/)

[channels.ts](../src/cores/nes/apu/channels.ts) implements the five voices
as the counters they are (timer → sequencer → envelope/length gates);
[apu.ts](../src/cores/nes/apu/apu.ts) holds the frame counter — quarter/half
clocks and the frame IRQ at cycle positions calibrated against blargg's
jitter tests — and the nonlinear mixer (lookup tables of the measured
DAC curves). Output is decimated from 1.79 MHz to the audio device rate
with a box filter plus the console's approximate analog chain (90 Hz,
440 Hz high-pass; 14 kHz low-pass).

The DMC channel's DMA fetches stall the CPU via the bus — including the
halt-cycle re-read that double-clocks $4016, the bug that makes real
games drop inputs during sample playback.

## Cartridges (src/cores/nes/cart/)

`Mapper` precomputes banking into offset tables (four 8 KiB PRG slots,
eight 1 KiB CHR slots) so a banked access costs a shift and an add.
Nametable mirroring is a 4-entry layout table — including AxROM's
single-screen page flip. Each mapper file's header explains what the
board was *for*: NROM (nothing), UxROM (fixed-bank + switchable),
CNROM (CHR switching), MMC1 (serial 5-bit port), AxROM (32K + screen
flip), MMC3 (fine banking + the A12 scanline counter).

## The frontend (src/web/)

- [emu-host.ts](../src/web/emu-host.ts): the real-time loop. Audio is
  the clock — each animation frame, emulate until the audio buffer
  holds ~60 ms. Video can't drift because it never had its own clock.
- [audio.ts](../src/web/audio.ts) + `public/audio-worklet.js`: a
  lock-free SharedArrayBuffer ring into the audio thread (postMessage
  fallback when the page isn't cross-origin isolated). Always in stereo;
  the NES is mono, and the SNES core mixes its two channels into one for
  now, so both play the same on either side.
- [n64-server.ts](../src/web/n64-server.ts) and
  [remote-n64.ts](../src/web/remote-n64.ts): the N64 on a thread of its own,
  and its stand-in on the page. The page orders frames and the worker
  delivers them; each order carries its input, so movies stay exact. NES and
  SNES need so little time that they run on the page.
- [remote-gamecube.ts](../src/web/gamecube/remote-gamecube.ts): the same for
  the GameCube, which needs two threads: one runs the console, the other draws
  its pictures with the graphics chip, on a canvas that belongs to it. The
  page never sees those pixels.
- [video.ts](../src/web/video.ts): the PPU's ABGR framebuffer is
  already ImageData's memory layout — presenting is one copy.
- [filters.ts](../src/web/filters.ts): optional picture filters (Smooth,
  Soft, Scanlines, CRT) as WebGL2 shaders over the finished frame. Off by
  default; chosen in Settings or the phone menu.
- [touch.tsx](../src/web/touch.tsx): the phone's on-screen controls. They
  feed the same per-frame controller word as keyboard and gamepads.
- [movie.ts](../src/cores/shared/movie.ts): TAS recording = one number per
  controller per frame; FM2 import/export for FCEUX interop, and `.tsm` for
  the other consoles.
- [input.ts](../src/web/input.ts) and [rumble.ts](../src/web/rumble.ts):
  keyboard, gamepads and touch become one pad word per player, and the N64's
  Rumble Pak shakes whatever can.
- [cheats.ts](../src/cores/nes/cheats.ts): the Game Genie's bit-transposed
  letter cipher and its read-intercept model, plus RAM freezes.

## Knowing it's right

Three layers of proof, all in `npm test`:

1. **nestest golden log** — the CPU diffed line-by-line against a
   known-good emulator, cycle counts included.
2. **The blargg matrix** — ~100 hardware test ROMs across CPU timing,
   PPU races, sprites, APU, resets and MMC3 IRQs, run headless via the
   $6000 protocol or by reading the verdict out of the nametable.
3. **Determinism specs** — fresh-run equivalence, savestate-roundtrip
   exact-future, TAS replay with a re-record, byte-identical re-saves.

When a behavior is "weird on purpose" (the sprite overflow bug, the
$2002 race, MMC3 revision differences), the comment at the
implementation site names the test ROM that demanded it. If you want
to understand the NES, those comments — and the failing diffs you get
by breaking them — are the curriculum.

## The other consoles (src/cores/)

This tour covers the NES core; the same philosophy — deterministic,
serializable, DOM-free, comments-at-the-hardware-site — carries the
[SNES core](../src/cores/snes/README.md), the
[N64 core](../src/cores/n64/README.md) and the
[GameCube core](../src/cores/gamecube/README.md). Three shapes worth knowing
before reading them:

- **SNES**: same timing atom (one CPU memory access), but accesses map
  to 6/8/12 master clocks and the APU is a second computer synced by a
  nominal crystal ratio. The PPU renders a whole scanline at a time.
- **N64**: the accuracy bar shifts from cycle-accurate to
  **game-accurate** (exact architectural state, approximate memory/DMA
  timing — each approximation documented where it lives). The RSP runs
  real microcode and the RDP rasterizes in software, so the whole
  pipeline is testable headlessly; krom's on-console ROM suites are
  the certification battery. Its processors are compiled to WebAssembly
  while the game runs: [WEBASSEMBLY.md](WEBASSEMBLY.md) explains how, and
  WebAssembly itself.
- **GameCube**: the processor is compiled in the same way, but the rest is one
  level higher. The graphics chip's commands are translated for WebGL 2
  instead of being drawn in software, and the sound program is rebuilt instead
  of executed. So the picture can differ slightly between devices. Memory,
  timing and sound can't. Dolphin is what it is compared with.
