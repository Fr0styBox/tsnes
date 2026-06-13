# tsnes

Cycle-accurate NES emulator in TypeScript. Browser frontend (Preact + Vite +
Tailwind v4), DOM-free core, node-based accuracy tests. Architecture tour:
docs/ARCHITECTURE.md.

## Commands
- `npm run dev` — Vite dev server (COOP/COEP headers enabled for SharedArrayBuffer audio)
- `npm test` — vitest accuracy suites (requires `npm run download-roms` once)
- `npm run download-roms` — NES test ROMs + nestest golden log into `roms/` (gitignored)
- `npm run download-65816` / `download-spc700` — SNES CPU vector suites (SingleStepTests)
- `npm run download-snes-tests` — PeterLemon on-console SNES test ROMs
- `BENCH=1 npx vitest run tests/bench.spec.ts` — headless throughput probe
- `SHOT_ROM=<rel path under roms/> npx vitest run tests/screenshot.spec.ts` — dump a frame to /tmp/tsnes-shot.bmp

## Debugging accuracy failures
- nestest divergence: the failing line number IS the cursor — disassemble around it.
- blargg failures print the ROM's own report; the matching `source/*.s` in the
  test ROM tree documents expected tables and failure-code meanings.
- Timing constants calibrated empirically against test ROMs are commented at
  the site with the ROM's name — don't "fix" them from the wiki without rerunning.

## Architecture rules
- `src/core/` is pure TypeScript: **no DOM, no Date/Math.random, no imports from src/web**.
  It must run headless in node and be fully deterministic (TAS replay depends on it).
- Cycle model: every CPU memory access costs exactly 1 CPU cycle and steps the
  PPU 3 dots + APU 1 cycle through `Bus`. Never read/write machine state without
  going through the bus in CPU code.
- Hot loops (CPU step, PPU dot, APU sample) must not allocate.
- Comments are a feature: this codebase doubles as a guide to NES internals.
  Explain hardware behavior at the site that implements it, with NESDev wiki
  terminology.
