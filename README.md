# tsnes

A multi-system emulator in TypeScript, running in the browser — written
to be **read**: the source doubles as a guided tour of how these
consoles actually work, with test ROMs and CPU vector suites to prove
it's telling the truth. Cores: **NES** (cycle-accurate, certified
against the full blargg matrix) and **SNES** (in active development —
CPUs vector-certified, full system boots real programs).

## Quick start

```sh
npm install
npm run download-roms        # NES accuracy test ROMs (gitignored)
npm run download-65816       # SNES CPU vectors (~700 MB gz)
npm run download-spc700      # SNES audio-CPU vectors
npm run download-snes-tests  # PeterLemon on-console test ROMs
npm test                     # ~940 accuracy/determinism tests, headless
npm run dev                  # then drop a .nes or .sfc file onto the page
```

## What's here

- **CPU** — Ricoh 2A03 (6502 sans BCD): all 256 opcodes including the
  unofficial ones, every dummy read/write, interrupt-poll pipeline with
  the taken-branch quirk and NMI hijacking. Verified against the
  Nintendulator golden log **byte-for-byte, all 8,991 lines**, cycle
  counts included ([cpu.ts](src/cores/nes/cpu/cpu.ts)).
- **PPU** — dot-by-dot 2C02: loopy v/t/x/w scrolling, the 8-dot fetch
  cadence, cycle-faithful sprite evaluation *including the sprite
  overflow hardware bug*, sprite-0 hit, $2002/NMI races, odd-frame dot
  skip, open-bus decay ([ppu.ts](src/cores/nes/ppu/ppu.ts)).
- **APU** — all five channels with the nonlinear mixer, frame counter
  calibrated to the cycle, DMC DMA that stalls the CPU and double-clocks
  $4016 like real silicon. Audio reaches the speaker through an
  AudioWorklet fed from a SharedArrayBuffer ring; the emulation loop is
  paced by audio-buffer fill, so it can't drift or crackle
  ([apu.ts](src/cores/nes/apu/apu.ts), [audio.ts](src/web/audio.ts)).
- **Mappers** — NROM, MMC1, UxROM, CNROM, MMC3 (A12-filtered IRQ
  counter), AxROM: ~85-90% of the licensed library
  ([src/cores/nes/cart/mappers/](src/cores/nes/cart/mappers/)).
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
- **Picture filters** — optional CRT, scanline, smoothing and soft-blur
  shaders, off by default ([filters.ts](src/web/filters.ts)).
- **Plugins** — load JavaScript modules that read memory (side-effect
  free), drive input, take instant savestates, control TAS recording,
  and render their own panel beside the screen: memory watchers,
  randomizer auto-trackers, TAS bots. Four examples ship in
  [public/plugins/](public/plugins/) — including an EmoTracker-style
  ALTTP randomizer auto-tracker that reads its icons and maps from the ROM
  you load — with API docs in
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

## On a phone

Phones get their own landscape UI: the game on the left, a plugin such as
the ALTTP tracker on the right, and a ☰ menu for save states, speed and
the side panel. It's best with a phone clipped to a Bluetooth controller;
without one, on-screen buttons appear (Touch buttons in the menu forces
them on or off).

1. Pair the controller, if you have one, in the phone's Bluetooth settings.
2. Open the site. On Android, Continue and Resume go full screen (turn
   that off with Full screen in the menu). On an iPhone, use Share → Add
   to Home Screen.
3. Open a ROM, and pick `alttp-tracker` under Side panel in the menu.

The screen stays awake while a game runs, and Continue picks up where you
left off if the phone closed the page. `?ui=mobile` and `?ui=desktop`
force either UI.

## Deploying to GitHub Pages

`.github/workflows/pages.yml` builds and publishes every push to `main`.
Once per repo, set Settings → Pages → Source to "GitHub Actions". ROMs
are gitignored and never published; visitors load their own.

## SNES core (see docs/SNES-PLAN.md)

Sharing every feature above the `Machine` interface (savestates, TAS,
cheats, plugins, gamepads) by construction:

- **65C816** — all 256 opcodes, native+emulation modes, working decimal
  mode, verified cycle-by-cycle against **512/512 SingleStepTests
  vector files (5.12M cases)**.
- **S-bus** — 6/8/12 master-clock access costs, DRAM refresh, 8-channel
  DMA + HDMA, H/V IRQ timers, NMI races, auto-joypad, LoROM/HiROM.
- **APU** — SPC700 (256/256 vector files) + S-DSP (BRR voices, ADSR,
  echo, gaussian tables from snes_spc); games boot through the real
  IPL mailbox handshake.
- **PPU** — scanline compositor: modes 0-4 + Mode 7, 128 sprites,
  windows, color math, mosaic, HDMA-driven effects. PeterLemon's
  on-console CPU battery passes 23/23 with results rendered by the
  emulated PPU. Hires modes 5/6 and cartridge co-processors (SuperFX,
  SA-1, DSP-1) are out of v1 scope.
- **Cheats** — SNES Game Genie (canonical transposition) + PAR codes;
  **TAS** — same session machinery, native `.tsm` movie format.

## N64 core (in development — see docs/N64-PLAN.md)

The third core behind the same `Machine` interface — and the first
fully **LLE** one: the RSP executes real microcode and the RDP is a
software rasterizer, so every ucode variant works by construction and
headless tests hash the same bytes a console would scan out.

- **VR4300** — full MIPS III interpreter (64-bit GPRs as split 32-bit
  halves, COP0 + 32-entry TLB + Count/Compare timer, COP1 FPU with
  FR pairing), certified against krom's on-console instruction battery
  (91/91 test ROMs, FPU compares pinned to IEEE truth tables).
- **RCP** — MI interrupt fabric, VI beam timing/interrupts, PI/SI/AI
  DMA, PIF joybus (pads with analog + 4Kbit EEPROM), RSP LLE with the
  complete vector unit (47/47 krom RSP ROMs incl. the SORT and
  matrix-transpose algorithm tests), RDP LLE (triangles, TMEM formats
  + TLUT, two-cycle combiner, blender, Z; krom RDP + XBUS + demoscene
  N64NICCC verified).
- **Feature parity** — savestates (~8MB, total serialization through
  TLB/vector/TMEM state), bit-exact determinism + TAS with the analog
  stick packed into movie words, GameShark codes, plugins.
- **Honest caveats** — timing is game-accurate, not cycle-accurate
  (instant DMA, 1 instr/PCLK); no coverage/AA or LOD yet; the
  interpreter runs ~0.2x realtime on a triangle-heavy demo — the
  documented N7 escalation (Worker offload + MIPS→JS block compiler)
  is still open. Commercial-game bring-up needs user-supplied ROMs.

## Reading the code

Start with [ARCHITECTURE.md](docs/ARCHITECTURE.md) — it walks the whole
machine in source order: why one CPU memory access is the atom of
timing, how a scanline is assembled dot by dot, what the famous
hardware bugs are and where we reproduce them.

ROMs are not included. Test ROMs download from
[christopherpow/nes-test-roms](https://github.com/christopherpow/nes-test-roms);
game ROMs are yours to supply.
