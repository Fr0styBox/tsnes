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

Nanoseconds per PowerPC instruction, median of slices of 400,000.

| | Apple M4, Chromium 158 | flagship phone |
|---|---|---|
| tight loops (matrix, copy, branches) | 0.56, 0.31, 0.52 | |
| medium: 600 functions, 154 KB of code | 0.85 | |
| wide: 4000 functions, 1.1 MB of code, 40-50 s | 1.52 | |
| wide, after 5 minutes | not measured | |
| longest pause for compiling | 3.8 ms | |

The M4 was busy with other work at the time, so its numbers are upper limits,
and differences between variants of less than a third or so mean little.
Calling guest functions as Wasm functions, instead of going through the
dispatcher, clearly pays: 0.85 against 1.81.

### What this doesn't show yet

- The programs are generated. Their mix of instructions (30% loads, 17%
  stores, 14% floating point, 12% jumps) is an estimate, not taken from games.
- The interpreter and the compiler agree with each other, bit for bit
  (`tests/gekko-jit.spec.ts`). Neither has been compared with a GameCube or
  with Dolphin, so both could share a mistake.
- Known differences from the hardware are listed in `cpu/gekko.ts`.
