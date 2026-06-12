# tsnes

Cycle-accurate NES emulator in TypeScript. Browser frontend (Preact + Vite),
DOM-free core, node-based accuracy tests.

## Commands
- `npm run dev` — Vite dev server (COOP/COEP headers enabled for SharedArrayBuffer audio)
- `npm test` — vitest accuracy suites (requires `npm run download-roms` once)
- `npm run download-roms` — fetch test ROMs + nestest golden log into `roms/` (gitignored)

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
