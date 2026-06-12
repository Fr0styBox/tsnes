# tsnes

A cycle-accurate NES emulator in TypeScript, running in the browser —
written to be **read**: the source doubles as a guided tour of how the
NES actually works, with the test ROMs to prove it's telling the truth.

## Quick start

```sh
npm install
npm run download-roms   # fetch the accuracy test ROMs (gitignored)
npm test                # 116 accuracy/determinism tests, headless
npm run dev             # then drop a .nes file onto the page
```

## What's here

- **CPU** — Ricoh 2A03 (6502 sans BCD): all 256 opcodes including the
  unofficial ones, every dummy read/write, interrupt-poll pipeline with
  the taken-branch quirk and NMI hijacking. Verified against the
  Nintendulator golden log **byte-for-byte, all 8,991 lines**, cycle
  counts included ([cpu.ts](src/core/cpu/cpu.ts)).
- **PPU** — dot-by-dot 2C02: loopy v/t/x/w scrolling, the 8-dot fetch
  cadence, cycle-faithful sprite evaluation *including the sprite
  overflow hardware bug*, sprite-0 hit, $2002/NMI races, odd-frame dot
  skip, open-bus decay ([ppu.ts](src/core/ppu/ppu.ts)).
- **APU** — all five channels with the nonlinear mixer, frame counter
  calibrated to the cycle, DMC DMA that stalls the CPU and double-clocks
  $4016 like real silicon. Audio reaches the speaker through an
  AudioWorklet fed from a SharedArrayBuffer ring; the emulation loop is
  paced by audio-buffer fill, so it can't drift or crackle
  ([apu.ts](src/core/apu/apu.ts), [audio.ts](src/web/audio.ts)).
- **Mappers** — NROM, MMC1, UxROM, CNROM, MMC3 (A12-filtered IRQ
  counter), AxROM: ~85-90% of the licensed library
  ([src/core/cart/mappers/](src/core/cart/mappers/)).
- **Savestates** — full machine serialization, 4 slots in IndexedDB +
  file export, battery saves keyed by ROM hash. Guarded by determinism
  tests: save → run → load → run must be **bit-identical**.
- **TAS** — movie recording with frame advance (`\`), savestate
  bookmarks, re-records (load-while-recording truncates history), FM2
  import/export, deterministic replay verified in CI.
- **Cheats** — Game Genie 6/8-letter decoder, compare-gated patches,
  PAR-style RAM freezes.
- **Input** — remappable keyboard + standard-layout gamepads (two
  players).
- **Plugins** — load JavaScript modules that read memory (side-effect
  free), drive input, take instant savestates, control TAS recording,
  and render their own panel beside the screen: memory watchers,
  randomizer auto-trackers, TAS bots. Three examples ship in
  [public/plugins/](public/plugins/); API docs in
  [docs/PLUGINS.md](docs/PLUGINS.md).

## Test matrix (`npm test`)

| Suite | Result |
|---|---|
| nestest golden log (incl. CYC + PPU columns) | 8,991/8,991 lines |
| instr_test-v5 (16 singles + 2 MMC1 combined) | pass |
| instr_timing, instr_misc, branch_timing, cpu_timing_test6 | pass |
| cpu_interrupts_v2 (CLI latency, NMI+BRK, NMI+IRQ, IRQ+DMA, branch delays) | 5/5 |
| cpu_dummy_reads / cpu_dummy_writes / cpu_exec_space | pass |
| ppu_vbl_nmi | 10/10 |
| vbl_nmi_timing (2005) | 7/7 |
| sprite_hit_tests | 11/11 |
| sprite_overflow_tests | 5/5 |
| oam_read, oam_stress, ppu_open_bus, ppu_read_buffer | pass |
| blargg_ppu_tests (2005), power-up palette | 5/5 |
| apu_test (incl. jitter & length timing) | 8/8 |
| apu_reset | 6/6 |
| mmc3_test (IRQ clocking/details/A12/scanline timing) | 5/5* |
| determinism + savestate roundtrip + TAS replay | pass |

\* `6-MMC6.nes` targets the MMC6 chip (different hardware), not run.

## Controls (defaults — remappable in Settings)

arrows = d-pad · Z = B · X = A · Enter = Start · RShift = Select ·
P = pause · `\` = frame advance · Tab (hold) = fast-forward ·
F1-F4 = save state · F5-F8 = load state

## Reading the code

Start with [ARCHITECTURE.md](docs/ARCHITECTURE.md) — it walks the whole
machine in source order: why one CPU memory access is the atom of
timing, how a scanline is assembled dot by dot, what the famous
hardware bugs are and where we reproduce them.

ROMs are not included. Test ROMs download from
[christopherpow/nes-test-roms](https://github.com/christopherpow/nes-test-roms);
game ROMs are yours to supply.
