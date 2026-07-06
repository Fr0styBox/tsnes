# SNES support — implementation plan

> **Status (2026-06-25):** S0-S6 complete — Machine refactor, 65816
> (512/512 vector files), S-bus, SPC700 (256/256) + S-DSP, PPU
> (23/23 on-console CPU ROMs render PASS tables), determinism/TAS/
> cheat parity specs green. ALTTP bring-up fixes so far: LoROM SRAM
> reads shadowed by the ROM mirror (saves couldn't verify), BRR
> decode pacing one octave sharp, full 8-tap echo FIR, exact per-mode
> layer priority tables (mode-1 BG3-priority now in front of OBJ3 —
> HUDs), $2134-6 PPU multiply uses the latest $211C byte, CGWSEL
> color-window force-black + math-enable regions (ALTTP's spotlight
> door-wipe now blacks instead of showing the green backdrop).
> Remaining: more game verification, hires modes 5/6, mid-line raster
> catch-up, co-processors, stereo host output (the DSP renders
> stereo; the web audio path is mono).

Decision (2026-06-12): extend THIS repo as a multi-system emulator.
The tooling the project is actually about — TAS, savestates, plugins,
cheats, the web shell — is system-agnostic and already isolated from
the NES core; a second repo would fork-and-drift all of it. Cores
become plural (`src/cores/nes`, `src/cores/snes`) behind a `Machine`
interface; everything above the interface is shared by construction.

## Scope

v1 targets the **no-coprocessor library** (LoROM/HiROM/ExHiROM:
Super Mario World, Zelda ALTTP, Super Metroid, DKC, most RPGs —
roughly 85% of titles), NTSC first. Cartridge co-processors (DSP-1,
SA-1, SuperFX, Cx4...) are explicit non-goals for v1, like the NES
core's "core six mappers" decision. Feature parity is the bar:
savestates, determinism, TAS with re-records, cheats (SNES Game Genie
+ PAR), plugins, gamepads.

## Milestones

| # | Deliverable | Verification |
|---|---|---|
| S0 | `Machine` interface; cores moved to `src/cores/{nes,snes}`; web/plugins/cheats/movie generalized | existing 122-test matrix stays green |
| S1 | **65C816 CPU**: all opcodes, 8/16-bit M/X, emulation mode, decimal mode, block moves, interrupts | TomHarte ProcessorTests JSON vectors (per-opcode, cycle-by-cycle bus activity) green |
| S2 | **S-bus**: memory map + access speeds (6/8/12 master clocks), DRAM refresh, DMA + HDMA, H/V counters + IRQ timers, NMI/$4210 race, auto-joypad, mul/div, LoROM/HiROM mapping | undisbeliever `cputest` ROMs boot & pass; timer behavior vs anomie docs |
| S3 | **SPC700 + S-DSP**: second CPU w/ 64KB RAM, IPL ROM, 4 ports; DSP 8 BRR voices, ADSR, echo, gaussian; fixed nominal clock ratio for determinism | TomHarte spc700 vectors; IPL upload handshake (every game's boot path); game audio |
| S4 | **PPU**: scanline renderer with render-to-current-dot catch-up; modes 0-7 incl. Mode 7, 128 sprites, windows, color math, mosaic, brightness; hires/interlace later in S4 | PeterLemon feature-ROM suite via framebuffer hashes; picky games |
| S5 | **Bring-up**: header detection/scoring (.smc copier headers), SRAM, boot ladder SMW → ALTTP → Super Metroid → DKC | games playable end-to-end |
| S6 | **Feature parity**: savestates (~260 KB), determinism specs, TAS (12-button pads, native movie format; .smv import stretch), SNES Game Genie + PAR cheats, SNES input defaults + remap, plugin examples (SMW tracker) | determinism/movie specs green for SNES; manual game pass |
| S7 | Docs + perf pass (target: 60 fps with headroom; Worker offload is the contingency) | bench probe; README/ARCHITECTURE updates |

## Test strategy

- **CPU/SPC700**: TomHarte ProcessorTests — thousands of JSON cases per
  opcode with initial/final state AND the cycle-by-cycle bus activity.
  This is the nestest-equivalent (better: it covers decimal mode and
  every M/X/E combination). Downloaded by script, gitignored, consumed
  by vitest directly — no console needed.
- **System**: undisbeliever's snes-tests (cputest-basic/full ROMs),
  result scraped from RAM/framebuffer.
- **PPU/integration**: PeterLemon/SNES feature ROMs, each compared by
  framebuffer hash against a captured-good baseline; plus game smoke
  tests. (No blargg-grade timing suite exists for SNES PPU; the
  certification bar is "Mesen2/bsnes-fast tier" correctness, with
  anomie's timing docs as the reference for counters/IRQ.)
- **Determinism/TAS/savestate**: same spec patterns as NES, run against
  the SNES core.

## Architecture notes

- **Timing atom**: CPU memory access, like NES — but each access maps
  to 6/8/12 master clocks by region (FastROM bit honored), with DRAM
  refresh (~40 clocks/line) and DMA/HDMA stealing the bus. PPU advances
  by master clocks (dot = 4); H/V IRQ + HDMA trigger points are
  per-dot even though pixels render per-line.
- **PPU rendering**: scanline-at-hblank with catch-up — a mid-line
  register write first renders the line up to the current dot. Cheap
  where games are calm, correct where they aren't.
- **APU clocking**: hardware has a second crystal (asynchronous);
  we use the exact nominal ratio (21477272/12 : 24576000/24) so
  replay is deterministic — standard emulator practice.
- **IPL ROM**: the SPC700's 64-byte boot ROM is embedded (universal
  emulator practice since the 90s).
- **Movies**: session/re-record machinery is shared; SNES pads record
  12-bit words (the movie store is already number[]). Native text
  format for SNES movies; Snes9x .smv import/export as a stretch goal.
- **Cheats**: engine is shared; per-system code parsers (NES GG cipher
  vs SNES GG cipher; PAR `7E0019:63`-style codes freeze WRAM).
- **Plugins**: same API; `mem.read` takes 24-bit addresses on SNES
  (`0x7E0019` = WRAM), `input.BUTTON` table comes from the active
  machine. Existing NES plugins unaffected.

## Risks

- **Performance** (main risk): ~4-6x the NES core's work. Offsets:
  scanline rendering is much cheaper per pixel than the NES's per-dot
  pipeline; typed-array discipline throughout. Contingency: move the
  core to a Worker (the core's DOM-freedom makes this mechanical).
- **PPU accuracy without a test suite**: lean on PeterLemon baselines +
  game checklists; accept that SNES timing can't be certified to NES
  depth in v1.
- **65816 edge cases** (E-mode wraps, decimal, M/X switching):
  TomHarte's vectors exist precisely because of these; trust the data.
