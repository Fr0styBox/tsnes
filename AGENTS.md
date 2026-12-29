# Notes for agents

tsnes emulates the NES, SNES, N64, Game Boy and Game Boy Color in the browser.
TypeScript, Preact, Vite and Tailwind v4; the cores have no dependencies. The
code doubles as a guide to how these consoles work, so being readable counts as
much as being correct.

## Where things are

- `src/cores/{nes,snes,n64,gameboy}/`: one folder per core, each with a README on
  scope, design, tests and known gaps. Both Game Boys share one. **Read the core's README before
  changing it.**
- `src/cores/machine.ts`: the interface all cores implement. Savestates, TAS,
  cheats, plugins and the page only know this.
- `src/cores/shared/`: serialization, movies, the cheat engine.
- `src/web/`: the page, the phone layout, audio, video, input, and the N64's
  worker.
- `public/plugins/`: the example plugins. `docs/PLUGINS.md` is their API.
- `docs/ARCHITECTURE.md`: a tour of the NES core and the frontend.
  `docs/GAMEBOY.md`: the same for the Game Boy. `docs/WEBASSEMBLY.md`: how the
  N64's compilers work.
- `tests/`: runs in node, without a browser.
- `roms/`: downloaded test ROMs and the user's own games. Gitignored.

## Commands

```sh
npm run dev                  # dev server, with the headers SharedArrayBuffer needs
npm run build                # type-checks src/, then builds
npm test                     # everything, about two minutes
npx vitest run tests/n64     # only the files whose path contains this
```

The tests need downloads: `npm run download-roms` (NES), `download-65816`,
`download-spc700` and `download-snes-tests` (SNES), `download-n64-tests`
(N64), `download-gameboy-tests` (Game Boy). **Tests skip themselves if their files are missing**, so a green run
with skipped suites proves nothing about those.

Tools for debugging:

```sh
# A picture of the screen, written to /tmp/tsnes-shot.bmp
SHOT_ROM=<path under roms/> SHOT_FRAMES=120 npx vitest run tests/screenshot.spec.ts
# Speed
BENCH=1 npx vitest run tests/bench.spec.ts
# AccuracyCoin: every page on a fresh console, or single pages by name
npx vite-node scripts/accuracycoin-all.ts
npx vite-node scripts/accuracycoin-page.ts -- <suite>
# Gambatte's Game Boy ROMs, which npm test leaves out: how many pass, all of them
# or those with this in their path
npx vite-node scripts/gambatte.ts
npx vite-node scripts/gambatte.ts -- <part of the path>
```

## Rules for the cores

- **No DOM, no `Date`, no `Math.random`, no imports from `src/web`.** Cores
  run in node.
- **Deterministic.** The same ROM and input give the same result, bit for bit,
  on every machine. Movies depend on it.
- **Savestates contain everything.** A new field that changes while running
  has to be in `saveState()` and `loadState()`, in the same order. Then raise
  the version: `NES_STATE_FORMAT` in `nes.ts`, `N64_STATE_FORMAT` in `n64.ts`,
  `GAMEBOY_STATE_FORMAT` in `gameboy.ts`, or `STATE_VERSION` in `shared/serialize.ts` for the SNES and shared parts
  (this one invalidates the states of all consoles).
- **`peek()` has no side effects.** Plugins and debuggers call it all the
  time.
- **No allocation in hot loops**: CPU step, PPU dot, pixel, sound sample.
- **No per-game hacks.** If a game misbehaves, find out what the hardware does.
  The one list by game is `n64/library.ts`: which chips a cartridge has can't
  be read from its ROM.

How time works is different in each core:

- **NES**: every CPU memory access is one CPU cycle, and moves the PPU by three
  dots and the APU by one cycle. CPU code must go through the bus for every
  access, dummy reads included.
- **SNES**: every access costs 6, 8 or 12 master clocks, depending on the
  address.
- **Game Boy**: every M-cycle of the CPU is one call of the bus, `read()`,
  `write()` or `idle()`, and moves the PPU, the timer and the sound by four
  clocks. In double speed, picture and sound only get two.
- **N64**: each kind of instruction has a fixed cost, and interrupts are taken
  between blocks of code (`cpu/blocks.ts`). For everything that is compiled
  there is an interpreter or reference renderer that defines what is right.
  Change both, and let the `n64-*-jit` tests compare them.

## Accuracy

- **Timing constants found by experiment have a comment naming the test ROM
  behind them.** Don't correct them from a wiki without running that suite.
- When nestest fails, the first line that differs is where to look: read the
  code around that address.
- When a blargg test fails, it prints its own report. The `source/*.s` next to
  the ROM explains the failure codes.
- `UPDATE_GOLDEN=1` records new reference pictures for the RDP. Only use it if
  you know why they changed.
- Report what you ran and what came out. If something is untested or was
  skipped, say so.

## Comments

Comments are part of the product. Explain what the hardware does where it is
implemented, in the terms of the NESDev, SNES or N64brew documentation, for
someone who is learning. In `n64/jit/`, also explain the WebAssembly being
used. When behavior is odd on purpose, name the test ROM or game that needs
it.

Describe how things are, not how they came about. Milestones and status
reports don't belong in comments.

## What doesn't go into the repository

- **Plans, status logs and session notes.** What lasts goes into the core's
  README, or a comment at the place it is about.
- **ROMs, or anything taken from a game**, such as graphics.
- **Code from other emulators.** Read them to learn how the hardware behaves,
  then write your own. If a license allows taking over a table or list, name
  the source and license in the file, as `n64/library.ts` does.

## Working with the human

- A person decides what gets built and reviews it. Ask before widening the
  task.
- Commit and push only when asked. **A push to `main` publishes the site.**
- No `Co-Authored-By` or "Generated with" lines in commits and pull requests.
  The README says how the project is made.
- If a change makes a README or a doc wrong, fix it in the same change.
