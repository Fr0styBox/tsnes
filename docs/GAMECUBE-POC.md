# GameCube: a feasibility study

Can a recent flagship phone run GameCube games in tsnes, well enough to play?
This is worked out in three stages, each with a limit that was set before
measuring. Nothing of it is in the app yet.

| Stage | Question | Limit | State |
|---|---|---|---|
| 1 | Is recompiled CPU code fast enough? | wide program after 5 minutes: up to 2 ns per instruction, go on; up to 3.5, only for 30 fps or lighter games; above, stop | **waiting for a phone** |
| 2 | Does a real game's CPU work fit, without graphics? | slowest 5% of frames: 12 ms (60 fps game) or 24 ms (30 fps) | |
| 3 | Can one scene be drawn at full speed? | full speed for 10 minutes, slowest 5% within 1.25 frames | |

Where the limits come from: a 60 fps frame has 16.7 ms, of which the CPU
thread may take 12. If a demanding game executes 4 million instructions in
one, that is 3 ns each. The 4 million are an assumption until stage 2.

## Stage 1

`src/cores/gamecube/` has the CPU's interpreter (`cpu/gekko.ts`), the compiler
(`jit/`) and the programs it is measured with (`bench/`). Start reading with
`jit/cpu-code.ts`. The page is `gekko.html`:

```sh
npm run build && npx vite preview --host   # then open http://<this computer>:4173/gekko.html
```

### Results

Nanoseconds per PowerPC instruction on an Apple M4. The versions took turns
in one process (node 24, with branch hints switched on), so that other work
on the machine disturbed all of them alike.

| Program | first version | side exits | now | flagship phone |
|---|---|---|---|---|
| wide: 4000 functions, 1.1 MB of code | 2.25 | 1.50 | **1.02** | |
| medium: 600 functions, 154 KB | 0.84 | 0.73 | **0.54** | |
| matrix, copy, branches | 0.56, 0.27, 0.52 | | 0.39, 0.13, 0.52 | |
| small: calls to functions of 2 to 9 instructions | | | 0.19 | |

The page's quick test in Chromium 158 agrees: "wide" is at 0.72 after 40 to 50
seconds, where the first version had 1.52, and the longest pause for
compiling is 3.2 ms.

The phone's column is for the page's full test, after 5 minutes. That is
the one that decides.

What made the difference, all explained where it is implemented:

- **Side exits** (`jit/cpu-code.ts`): compiled code is left if an address
  isn't in RAM, instead of having a call ready everywhere.
- **Formats** (`jit/floats.ts`): singles stay singles until a register's bits
  are needed, and NaNs are checked only then. Results are still the same on
  all devices. That costs about 2% now; before, a seventh of the host instructions.
- **Paths that meet** keep what is known on all of them: pointers into RAM,
  constants, comparisons, formats.
- **Calls** (`jit/module.ts`): the time counter is passed in a register, and
  known functions have a fixed place in a table that needs no checks.
- **Small functions** become part of their callers.

What each is still worth, in ns on "medium" (0.54) unless noted:

| Without | |
|---|---|
| guest calls as Wasm calls | 1.05 |
| side exits | 0.68 |
| branch hints | 0.56 |
| exact NaNs | 0.53 |
| inlining, on "small" (0.19) | 0.66 |

Inlining functions of up to 48 instructions instead of 24 makes "wide" 0.91.
That may be different on a phone, whose instruction cache may suffer from the
copies, so the page compares it.

"medium" and "wide" have hardly any functions small enough for inlining.
Games do have them, but how many is a guess until stage 2, so they are
measured separately.

### What this doesn't show yet

- The programs are generated. Their mix of instructions (30% loads, 17%
  stores, 14% floating point, 12% jumps) is an estimate, not taken from games.
- The first seconds are much slower: "wide" starts out interpreted, at 30 ns
  and more, and takes about 5 seconds to get below 3. A game would stutter
  whenever it does something for the first time. Ideas: compile on another
  thread, and remember from the last time what gets hot.
- The interpreter and the compiler agree with each other, bit for bit
  (`tests/gekko-jit.spec.ts`). Neither has been compared with a GameCube or
  with Dolphin, so both could share a mistake.
- Known differences from the hardware are listed in `cpu/gekko.ts`.
