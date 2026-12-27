# tsnes — A Cycle-Accurate NES Emulator in TypeScript

## Context

Greenfield project at `/Users/jake/personal/tsnes` (empty dir, Node v22, npm 10). Goal: a browser-based NES emulator in TypeScript that (a) passes the standard accuracy test ROMs (nestest + blargg suites), (b) plays commercial games, (c) supports savestates, TAS recording, cheat codes, battery saves, keyboard + gamepad input, and (d) is written as a heavily-commented learning resource about NES hardware. Includes an automated headless test harness so accuracy is CI-verifiable, not anecdotal.

**User-confirmed scope decisions:**
- **UI shell**: Preact (+ @preact/preset-vite). Emulator core stays pure TS, zero deps.
- **Mappers**: core six — NROM(0), MMC1(1), UxROM(2), CNROM(3), MMC3(4), AxROM(7) → ~85-90% of the licensed library.
- **Region**: NTSC only (timing constants isolated so PAL can come later).
- Test ROMs are downloaded by script (gitignored), never committed. Game ROMs are user-supplied via drag-drop.

## Architecture (key decisions)

1. **Clocking — cycle accuracy via the bus.** The CPU drives everything. Every CPU memory read/write costs exactly 1 CPU cycle and invokes `tick()`, which steps the PPU 3 dots and the APU 1 cycle. No catch-up scheduling, no event queue — the interleaving is exact by construction. This is what makes mid-instruction NMI timing, sprite-0 hit, MMC3 A12 IRQs, and DMC DMA stalls fall out naturally, and it's required to pass the timing-sensitive test ROMs.
2. **CPU (2A03)**: all 256 opcodes incl. unofficial ones; decimal mode absent (flag exists, ADC/SBC ignore it); all dummy reads/writes (indexed page-cross dummy read, RMW double-write); interrupt polling at the correct intra-instruction points incl. the branch-taken polling quirk; OAM DMA 513/514 cycles with get/put alignment; CPU open bus.
3. **PPU (2C02)**: dot-based state machine (341×262, odd-frame dot skip); Loopy v/t/x/w scrolling registers; 8-dot background fetch pipeline with shift registers; cycle-faithful sprite evaluation incl. the sprite-overflow hardware bug; sprite-0 hit at the exact dot; NMI at (241,1) with $2002 read race/suppression; $2007 buffered reads + palette exceptions; open-bus decay; grayscale + emphasis (full 64×8 palette table).
4. **APU**: 4/5-step frame counter with exact cycle timing + frame IRQ; sweep negate difference between pulse 1/2; nonlinear mixer via NESDev lookup tables; DMC DMA with CPU stalls + IRQ. Samples generated at CPU rate, decimated to the AudioContext rate.
5. **Core purity & determinism**: `src/core/` has no DOM imports, no `Date`/`Math.random` — runs headless in node for tests and replays TAS movies bit-exactly. Input is latched per frame.
6. **Savestates**: every component implements `saveState(w)/loadState(r)` against a little binary writer/reader (versioned, ~50 KB states). Same machinery powers TAS re-records and the determinism tests.
7. **Frontend**: Canvas 2D (256×240 ImageData, CSS-scaled, `image-rendering: pixelated`); rAF main loop **paced by audio buffer fill** (dynamic rate control) to avoid both crackle and drift; AudioWorklet with SharedArrayBuffer ring buffer when crossOriginIsolated, postMessage fallback otherwise; IndexedDB for savestates + battery saves keyed by ROM SHA-256.

## Project layout

```
tsnes/
  index.html  vite.config.ts  package.json  tsconfig.json
  scripts/download-test-roms.sh     # fetch nestest/blargg ROMs + golden log (gitignored target)
  src/core/                         # pure TS, no web deps — the emulator
    nes.ts                          # console wiring: tick(), frame stepping, reset, serialization root
    bus.ts                          # CPU memory map, open bus, OAM/DMC DMA arbitration
    cpu/cpu.ts                      # 6502: registers, interrupt polling, instruction loop
    cpu/opcodes.ts                  # 256-entry table; addressing modes; official+unofficial ops
    ppu/ppu.ts                      # dot state machine, regs, scrolling, sprite eval, framebuffer
    ppu/palette.ts                  # 64-color master palette × 8 emphasis variants
    apu/apu.ts                      # frame counter, $4015/$4017, mixer
    apu/channels.ts                 # pulse×2, triangle, noise, dmc units
    cart/ines.ts                    # iNES / NES 2.0 header parsing, ROM hashing
    cart/mapper.ts                  # Mapper interface + base banking helpers
    cart/mappers/{nrom,mmc1,uxrom,cnrom,mmc3,axrom}.ts
    controller.ts                   # $4016/$4017 strobe + shift registers
    movie.ts                        # TAS: record/playback, re-records, FM2 import/export
    cheats.ts                       # Game Genie decode + raw address:value patches
    serialize.ts                    # versioned binary StateWriter/StateReader
  src/web/                          # Preact shell
    main.tsx  app.tsx               # app frame, ROM open/drag-drop, toolbar
    emu-host.ts                     # owns the Nes instance + rAF/audio-paced run loop
    video.ts  audio.ts              # canvas blitter; AudioWorklet bridge + ring buffer
    audio-worklet.ts                # the worklet processor (ring buffer consumer)
    input.ts                        # keyboard + Gamepad API → controller bits, remapping
    storage.ts                      # IndexedDB: savestates, battery saves, settings
    components/                     # panels: settings, cheats, TAS, savestate slots, key remap
  tests/                            # vitest (node)
    nestest.spec.ts                 # golden-log diff incl. cycle column
    blargg.spec.ts                  # $6000 status protocol runner across all suites
    determinism.spec.ts             # savestate roundtrip + movie replay hash
    helpers.ts                      # headless runner, text/framebuffer capture
  roms/ (gitignored)                # downloaded test ROMs + nestest.log
```

## Milestones (each ends green/runnable)

| # | Deliverable | Verification |
|---|---|---|
| M0 | Scaffold: git init, Vite+Preact+Vitest+strict TS, ROM download script | `npm run dev` serves shell; `npm test` runs; one commit per milestone from here on |
| M1 | Cart parsing, bus, RAM, **full CPU** | nestest matches golden log **line-for-line incl. CYC** (all ~8991 lines); blargg instr_test-v5 + instr_timing pass |
| M2 | **PPU** complete, canvas video, keyboard input | SMB/Donkey Kong playable; ppu_vbl_nmi, sprite_hit, sprite_overflow, oam_read suites pass |
| M3 | **APU** + AudioWorklet output | apu_test passes; SMB audio clean, no drift over 10 min |
| M4 | **Mappers** MMC1/UxROM/CNROM/MMC3/AxROM + battery saves | mmc3_test passes (A12 IRQ); Zelda saves persist; Mega Man/Castlevania/Kirby boot & play |
| M5 | Accuracy sweep: full blargg matrix in CI | cpu_interrupts_v2, instr_misc, ppu_open_bus, oam_stress + all prior suites green in `npm test` |
| M6 | **Savestates** (binary, versioned) + IndexedDB slots + file export | determinism.spec: save→run N→load→run N ⇒ identical framebuffer+state hash |
| M7 | **TAS**: record/playback, frame advance, slow-mo, re-records, FM2 I/O | recorded movie replays to identical hash; FM2 round-trips |
| M8 | **Cheats**: Game Genie + raw codes panel | known SMB infinite-lives code works; decoder unit tests |
| M9 | **Gamepad API** + remap UI, savestate hotkeys, fast-forward, overscan/volume | manual checklist with a controller |
| M10 | Docs: README + ARCHITECTURE.md (NES-internals tour), comment pass | docs review |

## Test strategy

- **ROM source (verified)**: `github.com/christopherpow/nes-test-roms` hosts the suites we need: `instr_test-v5`, `instr_timing`, `instr_misc`, `cpu_interrupts_v2`, `cpu_dummy_reads`, `cpu_dummy_writes`, `ppu_vbl_nmi`, `ppu_open_bus`, `oam_read`, `oam_stress`, `apu_test`, `mmc3_test`/`mmc3_test_2`, plus older screen-reporting suites `blargg_ppu_tests_2005.09.15b`, `sprite_hit_tests_2005.10.05`, `sprite_overflow_tests`, `full_palette`. The download script shallow-clones this repo into `roms/` (gitignored). Newer `ppu_sprite_hit`/`ppu_sprite_overflow` singles live on blargg's site (`blargg.8bitalley.com`/`slack.net`) — fetched separately if reachable, else the 2005 suites cover the same ground.
- **nestest**: power up, force PC=$C000 (automation mode — runs every official+unofficial opcode without a PPU); log `PC opcode A X Y P SP PPU:scanline,dot CYC` per instruction and diff against the canonical nestest.log golden log. Error codes also land in $0002/$0003 (0x00 = pass). First divergent line is the debugging cursor.
- **blargg $6000 protocol** (modern suites): run until $6000 leaves 0x80 (signature $DE $B0 $61 at $6001-$6003 validates the protocol is live); status 0x81 requests a soft reset after ~100 ms — the harness must honor it; final 0x00 = pass, else fail code. Zero-terminated result text at $6004 is included in the assertion message. Per-ROM timeout ≈ 120 emulated seconds.
- **Screen-reporting suites** (2005-era PPU/sprite tests): harness scrapes the result digit/text from the nametable (they render "PASSED"/error codes as background tiles) — more robust headless than framebuffer hashing, with framebuffer-hash as fallback for image-only tests like `full_palette`.
- **Determinism**: state roundtrip hash test + movie replay hash test (also catches savestate fields someone forgot to serialize).

## Known accuracy traps (seed checklist for M1-M5)

The behaviors test ROMs punish, to be implemented deliberately rather than discovered by failure:

- **CPU interrupts** (cpu_interrupts_v2): CLI/SEI/PLP delay the I-flag change until after the *next* instruction, but RTI takes effect immediately; a taken non-page-crossing branch ignores IRQ asserted during its final cycle; NMI hijacking of BRK (B flag still pushed); interrupt polling happens on the second-to-last cycle of each instruction.
- **Zero-page indexed wrap** ($FF+X wraps within page zero) and indirect-JMP page-boundary bug — "the tests most emulators fail" per nestest's own docs.
- **Dummy accesses**: absolute,X/Y and (zp),Y reads perform a dummy read at the un-fixed address on page cross (cpu_dummy_reads); RMW instructions write the original value back before the modified one (cpu_dummy_writes — observable on $2007 and mapper registers).
- **NMI/VBL races** (ppu_vbl_nmi): reading $2002 the same dot the VBL flag sets returns it clear and suppresses the NMI; NMI delay when enabled via $2000 during VBlank; odd-frame dot-339 skip only when rendering enabled.
- **Sprites**: sprite-0 hit never at x=255, not in left-8-px clip region, exact dot timing (sprite_hit_tests); the sprite-overflow flag's buggy diagonal OAM scan after 8 sprites found (sprite_overflow_tests); OAMADDR effects during rendering (oam_read/oam_stress).
- **MMC3 IRQ**: A12 rises filtered (must have been low ≳ 3 CPU cycles); counter reload/decrement on filtered rise. Note: blargg's `5-MMC3` and `6-MMC3_alt` target *different chip revisions* (old/new IRQ semantics) and are mutually exclusive by design — implement the common revision as default + the alternate as a mapper flag; document which test each passes (pinned from the suite's readme during M4).
- **APU**: $4017 write side effects (immediate clocking in 5-step mode, 3-4 cycle reset delay), frame-IRQ flag read/clear semantics on $4015, DMC DMA stalls corrupting concurrent $2007/$4016 reads (dmc_dma_during_read4), length-counter halt/reload edge cases.
- **Open bus**: CPU open bus on unmapped reads; PPU $2007/$2004 open-bus with per-bit decay (ppu_open_bus).

## Risks & mitigations

- **JS perf of a dot-stepped PPU** (~5.4M dots/s + 1.8M CPU cycles/s): typed arrays everywhere, no allocation in the frame path, monomorphic hot functions, table-driven fetch phases. Modern JS engines handle this comfortably; budget ~10-20% of a core. Fallback lever if ever needed: batch PPU dots between CPU memory accesses (same observable order).
- **Audio drift/crackle**: audio-fill-paced main loop (dynamic rate control), worklet + ring buffer, fast-forward bypasses pacing.
- **SAB requires crossOriginIsolated**: COOP (`same-origin`) + COEP (`require-corp`) headers in Vite dev/preview config; postMessage ring-buffer fallback when not isolated (e.g. static hosts without header control).
- **Mutually exclusive hardware revisions** (MMC3 above): pick the common revision, expose the alternate as an option, and encode the expected pass/fail matrix in the test harness instead of chasing 100% of every suite blindly.

## End-to-end verification

1. `npm test` — nestest golden log, full blargg matrix, determinism suite (headless, CI-able).
2. `npm run dev` — load SMB: title screen demo plays correctly (a classic full-system accuracy smoke test), play a level with keyboard + gamepad; audio clean.
3. Savestate during gameplay → reload → identical continuation; battery save survives reload (Zelda).
4. Record a short TAS with re-records → replay from power-on → same outcome; FM2 export reimports.
5. Game Genie code visibly alters gameplay.

---
*A background design agent is finishing a web-verified accuracy dossier (exact ROM/golden-log URLs, FM2 field order, remaining timing edge cases). Its findings land mid-implementation and get captured in `docs/ACCURACY.md`; nothing in it blocks starting M0.*
