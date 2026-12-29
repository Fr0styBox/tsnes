# GameCube: a feasibility study

Can a recent flagship phone run GameCube games in tsnes, well enough to play?
This was worked out in three stages, each with a limit that was set before
measuring. The answer is **yes** (see Conclusion). What came after it, from
sound on, is in [GAMECUBE.md](GAMECUBE.md).

| Stage | Question | Limit | State |
|---|---|---|---|
| 1 | Is recompiled CPU code fast enough? | wide program after 5 minutes: up to 2 ns per instruction, go on; up to 3.5, only for 30 fps or lighter games; above, stop | **passed**: 1.78 on a Pixel 7a |
| 2 | Does a real game's CPU work fit, without graphics? | slowest 5% of frames: 12 ms (60 fps game) or 24 ms (30 fps) | **as good as passed**: 14.8 ms on a Pixel 7a, a flagship needs to be 1.25 times as fast |
| 3 | Can one scene be drawn at full speed? | full speed for 10 minutes, slowest 5% within 1.25 frames | **passed**, on a Pixel 7a: 60 pictures per second after the first minute, slowest 5% from about 14 ms; the pictures match Dolphin's |

Where the limits come from: a 60 fps frame has 16.7 ms, of which the CPU
thread may take 12. If a demanding game executes 4 million instructions in
one, that is 3 ns each. (Stage 2 found 4 to 5.5 million in Melee's fights.)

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

| Program | first version | side exits | now |
|---|---|---|---|
| wide: 4000 functions, 1.1 MB of code | 2.25 | 1.50 | **1.02** |
| medium: 600 functions, 154 KB | 0.84 | 0.73 | **0.54** |
| matrix, copy, branches | 0.56, 0.27, 0.52 | | 0.39, 0.13, 0.52 |
| small: calls to functions of 2 to 9 instructions | | | 0.19 |

The page itself, which is what decides:

| | Pixel 7a, Vanadium 159, full test | M4, Chromium 158, quick test |
|---|---|---|
| matrix, copy, branches, small | 0.65, 0.23, 0.36, 0.25 | 0.39, 0.12, 0.53, 0.18 |
| medium | 0.98 | 0.54 |
| wide, first 10 s, average | 4.99 | 1.79 |
| wide, 40-50 s | 1.79 | 0.75 |
| wide, after 5 minutes | **1.78** | |
| compiling, in total and longest pause | 1495 ms, 13.4 ms | 731 ms, 4.7 ms |

The Pixel 7a (2023) isn't the recent flagship that was to decide, but slower
than one, and it stays below the limit. It didn't slow down in 5 minutes
either. With the 4 million instructions per frame assumed above, 1.78 ns
make 7 ms per frame, of the 12 there are.

Safari's engine (JavaScriptCore of macOS 27.2, from the command line) runs all
of it too: about as fast as Chrome's in the small programs and "medium", and
about 1.4 times slower in "wide". No iPhone has been measured yet.

**Chrome's setting for JavaScript optimization must be on.** With it off, the
same phone needs 21.75 ns for "wide" and 67 seconds to compile. A game can't be
played like that, so the app would have to notice and say so.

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
- Known differences from the hardware are listed in `cpu/gekko.ts`.

### Are the results right?

The interpreter and the compiler agree with each other, bit for bit
(`tests/gekko-jit.spec.ts`), but could share a mistake. So a test program
tries 173 instructions with 120 random sets of operands each, and has been run
on Dolphin 2612 with its CPU interpreter (`tests/gekko_golden.ts`).

Of 20,760 results, 221 were different at first. Fixed since: `fres` of very
large numbers, `stfs` and `psq_st` of doubles that don't fit into a single
(the extra bits are cut off, not rounded), and unused bits of XER. What is
left, 68 results, is known and was left on purpose:

| Difference | Why it stays |
|---|---|
| Multiply-add rounds twice: the last bit was different in 16 of 480 results with doubles, and 3 of 1,200 with singles | Exact rounding takes some 20 operations instead of 2 |
| NaNs lose the bits they were loaded with | Matters only if a game copies data that isn't numbers with `lfs` or `psq_l`. To be counted in a real game |
| Tiny numbers (below 2^-126) aren't made zero | A test after each calculation. Games do switch this mode on |
| `fctiw` doesn't mark a negative zero in the unused half | Dolphin's own recompiler doesn't either |

In non-IEEE mode, Dolphin's interpreter doesn't clear the sign in `ps_abs`. Its
recompiler does, and so does the manual: taken for a mistake of Dolphin's.

Not covered: jumps, privileged instructions, `lmw`/`stmw`, FPSCR's results.

## Stage 2

**Question:** how much work is a real game for the processor, and does it fit?
The limit agreed on: on a recent flagship phone, after 10 minutes, 19 of 20
fields (60 per second) take less than 12 ms, or 24 ms for a game with 30
pictures per second.

**State:** Melee (USA, 1.02) runs from the start through movies, title screen
and menu to its demo fights, at 60 pictures per second of its own time.
Nothing is drawn and there is no sound.

### What there is

- Disc images (`.iso`, `.gcm`, `.ciso`), read in pieces; the disc's own
  apploader starts the game (`disc.ts`, `boot.ts`).
- Interrupts, clocks, video timing, disc drive, controllers, settings and
  clock chip, ARAM (`gamecube.ts`, `hw/`). No memory cards.
- A stand-in for the sound processor, which only answers (`hw/dsp.ts`).
- All graphics commands are parsed, but not drawn (`gx/parser.ts`).
- Waiting loops are skipped (`cpu/idle.ts`). Melee waits for the next picture
  in a way that no general rule finds, so its loop is in a table.

### What a fight costs

One fight and the next, 7 in a row, on an M4 (node, other programs running):

| | |
|---|---|
| Real instructions per field, without waiting | 4 to 5.5 million, 8.1 at most |
| Draw calls per field | about 4,700 |
| Time per instruction, once warm | 0.7 to 0.9 ns |
| Time per field, once warm | median 3.9 ms, 19 of 20 under 4.9 ms |
| The first two minutes | median 5 to 6 ms, 19 of 20 under 10 to 25 ms |
| Of that: graphics commands | 14 to 17% |
| Compiling | 20% in the first fight, 1 to 2% later |

The plan assumed 4 million instructions: about right, on the low side.

### On a phone

Pixel 7a (a mid-range phone of 2023) with GrapheneOS and its browser Vanadium
159, 12 minutes at normal speed, busy scenes only:

| | Pixel 7a | Limit |
|---|---|---|
| Median | 11.0 ms | |
| 19 of 20 fields, all 12 minutes | 14.8 ms | 12 ms |
| The same, minutes 3 to 12 | 14.1 to 14.8 ms | 12 ms |
| The same, minute 1 | 31.2 ms | 12 ms |
| Longest pause for compiling | 123 ms | |

- **A flagship was not measured.** It has to be 1.25 times as fast as this
  phone. In Geekbench 6 with one core, published results are 1,200 to 1,400 for
  the Pixel 7a and 3,500 to 3,900 for the flagships of 2025 and 2026: more
  than twice as fast. So we go on, and measure one when there is one.
- **No slowdown from heat.** The last minutes are as fast as the third.
- **This phone may have more to give.** On the M4, fields with 6 million
  instructions take a third longer than fields with 3.6 million. On the phone,
  both take 11 ms. Probably it lowers its clock when there is time left. This
  hasn't been tested.
- **The start is too slow.** In the first minute, compiling takes 12% of the
  time, in pauses of up to 123 ms. See "Open".
- Reading the disc, over Wi-Fi in this test, took 96 seconds in total, and the
  game stood still for them. They aren't in the times above, because a console
  doesn't wait for its drive. But a player would notice.

### What the graphics chip is sent

Per picture, in the first and the second fight (M4, 4,000 fields):

| | |
|---|---|
| Draw commands | 4,700 and 2,700 |
| The same, joined where nothing changes in between | 850 and 550 |
| Vertices | 71,000 and 46,000 |
| Triangles | 40,000 |
| Different settings of the pixel stages | 90 and 80 |
| Textures | 190 and 240 |
| Copies of the screen to memory | 6 and 5 |

### Is it right?

- Interpreter and compiler ran side by side for 1,500 fields, including the
  first fight. All of memory and all registers were the same.
- `tests/gamecube.spec.ts` tests the machine with small programs. Tests with
  the game itself stay on the computer that has the disc.
- Nobody has compared the fights with Dolphin yet. Without a picture, what is
  known is that the game goes from scene to scene as it should.

### Trying it

```sh
npm run build && GAMECUBE_DISC=<image> npx vite preview --host   # then http://<this computer>:4173/gamecube.html
```

Anyone in the same network can read the image while that is running. Or leave
`GAMECUBE_DISC` out, copy the image to the phone, and choose it there.

### Open

- The first fight stutters: 2,300 regions are compiled in it. Ideas:
  remember from the last time what gets hot, and compile it on another thread
  while the game starts.
- Movies are skipped in the measurement. They take up to 7.7 million
  instructions per picture.
- Graphics commands are parsed in TypeScript on the same thread. In stage 3
  that moves to another one.

## Stage 3

**Question:** can one scene be drawn at full speed? Drawing happens in a worker
of its own. The plan was to use WebGPU; it became WebGL 2 (see below).

### First: is it possible at all?

`webgpu.html` answers two questions before anything real is written: can a
worker on the phone use the graphics chip, and can the phone draw as much as
Melee sends? It draws a made-up picture with the numbers counted above: 850
batches or 4,250 single draw commands, 68,000 vertices, 60,000 triangles, 90
pipelines, 190 textures, 6 passes with a copy after each but the last. One
number is an assumption: that every pixel is drawn over 6 times.

It does so with WebGPU and with WebGL 2, because not every browser has WebGPU.
On the Pixel 7a used here, `requestAdapter()` returns null: Vanadium, the
browser of GrapheneOS, turns WebGPU off on purpose, for security
([its list of features](https://grapheneos.org/features)). That says nothing
about the phone's graphics chip, and nothing about flagships with Chrome.
Vanadium also turns the optimizing compiler of JavaScript and WebAssembly off,
unless it is allowed for a site; the speed pages now say so when it is off.

On an M4 (Brave, in a worker), at 60 pictures per second, none missed. Median
times per picture:

| | WebGPU: our commands | graphics chip | WebGL 2: our commands | graphics chip |
|---|---|---|---|---|
| Joined, 640 x 528 | 1.8 ms | 1.3 ms | 0.5 ms | 2.4 ms |
| Joined, 1280 x 1056 | 1.6 ms | 3.4 ms | 0.5 ms | 4.9 ms |
| Not joined, 640 x 528 | 1.7 ms | 1.4 ms | 0.6 ms | 2.4 ms |
| As fast as possible, joined, 640 x 528 | 531 per second | | 188 per second | |
| Compiling 90 | 1.8 s | | 1.0 s | |

"Our commands" looks better for WebGL than it is: the browser checks and
translates them later, in a process of its own. How much that costs only
shows in how many pictures are possible at most. The numbers of the last two
rows varied by a factor of two between runs, as other programs were running.

The same on the Pixel 7a, in Brave (which has WebGPU, unlike Vanadium):

| | WebGPU | WebGL 2 |
|---|---|---|
| Joined, 640 x 528 | 59.2 per second, 10 missed | 59.8, 1 missed |
| Joined, 1280 x 1056 | 59.8, 1 missed | 59.6, 3 missed |
| Not joined, 640 x 528 | **45.9, 209 missed** | 59.2, 11 missed |
| As fast as possible, in the same order | 133, 48, 40 per second | 109, 78, 69 per second |
| Our commands, joined, 640 x 528 | 2.7 ms, slowest 5% from 4.7 | 2.2 ms, slowest 5% from 5.6 |
| Compiling 90 | 1.0 s | 1.3 s |

**So the renderer uses WebGL 2.** It is fast enough, less sensitive to many
small draw commands, and works in more browsers. What this doesn't show is how
it goes together with the emulator, which keeps another core busy and warms
the phone.

Compiling is the weak spot. Without precautions, a new shader in the middle of
a fight is a visible stutter. But there aren't many: the first two fights need
128 different pairs of vertex and pixel shader, 79 of them in the first fight.
That is if settings of unused stages are ignored; else it looks like
thousands. Blending and depth settings make a few more WebGPU pipelines out of
them; those weren't counted.

WebGL 2 works on any page. Browsers offer WebGPU only to secure pages: an
address in the local network isn't one, but `localhost` is. So for WebGPU, a
phone needs a cable, and USB debugging:

```sh
npm run build && npx vite preview --host
adb reverse tcp:4173 tcp:4173   # the phone's localhost:4173 is now this computer's
```

Then open `http://localhost:4173/webgpu.html` on the phone.

### The renderer

Melee's title screen, demo fights and menus are drawn. How it goes from
commands to a picture:

| Where | What | File |
|---|---|---|
| Game's worker | follows the commands, joins what can be joined, collects matrices, constants and textures in a "picture" | `gx/parser.ts`, `gx/picture.ts` |
| | takes vertices apart, with WebAssembly generated for each format | `gx/vertices.ts` |
| Drawing worker | makes shader programs from the settings | `gx/shader.ts` |
| | decodes textures | `gx/texture.ts` |
| | draws with WebGL 2, in step with the screen | `web/gamecube/renderer.ts`, `render-worker.ts` |

What Melee's fights don't use isn't there: indirect textures, smaller versions
of textures for the distance, lines, logic operations. Missing although the
title screen uses it: depth from textures. The report of `gamecube.html` lists
what a game asked for in vain.

On an M4 (Brave, other programs running), in the first minute of fights:

| | |
|---|---|
| Time per field, with making the pictures | median 5.9 ms, 19 of 20 under 10.6 ms (first fights, much is compiled) |
| Of that, graphics commands | 27%; without drawing it was 10% |
| The same in node, once warm | 3.7 ms, 2.4 ms without drawing |
| Drawing worker | 0.6 ms per picture |
| Pictures later than a quarter of a field | 1.2%; once warm 0% |

Before vertices were taken apart by generated code, making the pictures took
5 ms per field instead of 1.3.

### On a phone, with drawing

Pixel 7a, Vanadium 159, 12 minutes, screen with 90 Hz:

| | |
|---|---|
| Time per field | median 12.0 ms, 19 of 20 under 16.4 ms |
| The same in minutes 9 to 12 | about 11.4 and 14 ms: no slowdown from heat |
| The same in minute 1 | 16.6 and 87.9 ms |
| Drawing worker | median 4.9 ms per picture, 19 of 20 under 7.1 ms |

To the eye, a steady 60 per second in fights and on the title screen, but the
first two minutes were rough, and each change between them stood still for a
few seconds. In total, over the 12 minutes:

| What it waited for | |
|---|---|
| 442 shader programs | 16.8 s |
| The disc, 151 times | 13.1 s |
| 2,961 KB of game code to compile | 7.1 s (on the M4, 1,870 KB of it come in the first minute) |

These don't explain it all, and measuring on the M4 showed why:

- **The emulated drive was much too slow.** It "moved its head" for 30 ms
  before each piece of 16 KB, also if that came right behind the last one. So
  loading a fight took 8.5 to 11.6 s of emulated time. Now a fight appears 0.3
  to 0.4 s after the change, as Melee loads it while the title is still shown.
- **Shaders stopped everything.** They are compiled in the background now, and
  what needs them is left out of the picture until they're ready. On the M4,
  that is up to 0.2 s.
- **The disc's file was asked twice.** If a piece was on its way but late, it
  was asked for again, while everything stood still. Now the game waits
  between two fields for what is on its way.
- **The number of late pictures was wrong.** It said 17%. But after one delay
  of about 0.1 s, it counted all pictures after it as late, too, though they
  moved evenly: in a simulation, 15% with 4 visible gaps in two minutes.

`gamecube.html` now reports how often the picture stood still, and what the
game's worker needed the time for.

**The second run** on the same phone, again 12 minutes, with the file on the
phone itself:

| | First run | Second run |
|---|---|---|
| Time per field | median 12.0 ms, 19 of 20 under 16.4 ms | 12.1 and 22.1 ms |
| The same in minutes 10 to 12 | about 11.4 and 14 ms | 11.3 to 11.9 and 14.1 to 14.8 ms |
| Waiting for the disc | 151 times, 13.1 s | **308 times, 27.0 s** |
| Everything waited for shaders | 442, 16.8 s | 489, 9.7 s |
| Picture stood still | not measured | 436 times, 48.2 s; 1.5 to 3.6 s in most minutes |

So the disc had become worse. A piece of 256 KB took about 90 ms, even from a
file on the phone. (Why is not known. On the M4, 20 waits took less than 0.1 s together.) And the game
was stopped at the next field after a command, although the emulated drive
needed the data only later. Slowing down the file on the M4 by 90 ms (`#slow=90`)
showed the same: 3.4 s of waiting in the first minute. Two changes brought that
down to 0.1 s:

- The game is stopped only before a field in which the drive will be done, and
  only if the data isn't there yet.
- The drive needs 100 ms for moving its head, about as long as a real one,
  instead of 30. The game goes on meanwhile, so nobody sees it. Fights appear
  0.8 to 0.9 s after a change of scene instead of 0.3 to 0.4 s.

**Compiling ahead.** A GameCube game has no list of shaders, as a PC game may
have. So we write one ourselves while it runs, and another one of the places in
its code that got hot, and keep both in the browser (`web/gamecube/remember.ts`).
The next time, everything on them is compiled before the game starts. WebGL
can't hand out compiled shaders, so keeping those is up to the browser. The
first minute on the M4 (probably in Low Power Mode, which makes it about 1.5
times slower):

| | First time | Second time |
|---|---|---|
| Shaders to compile while it runs | 147 | 0 |
| Draws left out, as their shader wasn't ready | 2,565 | 0 |
| Compiling game code while it runs | 2.1 s | 0.6 s |
| Before the start | | 3.6 s |

The game does exactly the same: over 2,400 fields, all of RAM was identical
every 300 fields, with and without.

**The third run**, 3 minutes, was much slower: 21.6 ms per field, 19 of 20 under
37.9 ms, and 3.4 to 4.1 ns per instruction instead of about 2.4 in minutes 2 and
3. The battery was at 22% at the start and 18% at the end. It wasn't the new
version: on the M4, both need the same number of processor instructions for
the same 3,000 fields (231 billion), and the browser as a whole the same
processor time (47 and 49 s in 40 s). So the phone was slower, perhaps to save
its battery; that isn't confirmed. What can be seen nevertheless:

- Pauses for the disc: 0.8 s in 3 minutes, after 7.8 s in the first 3 minutes
  of the second run, although a piece of the file took 124 ms.
- Vanadium doesn't offer KHR_parallel_shader_compile. So new shaders are made
  one per picture, and some things were missing for up to 3.8 s. There,
  compiling ahead matters most.

**The fourth run**, the same version a few minutes later, but on the charger,
was fast again. So it was the phone. It was also the first one with lists from
the run before. The first 3 minutes, compared with those of the second run:

| | Second run | Fourth run |
|---|---|---|
| Minute 1: time per field, 19 of 20 under | 21.7 ms, 58.3 ms | 14.6 ms, 26.3 ms |
| Minute 2 | 11.8, 18.8 | 12.7, 15.6 |
| Minute 3 | 11.7, 18.4 | 11.3, 14.0 |
| Picture stood still, minute 1 | 113 times, 15.0 s | 42 times, 4.5 s |
| Minute 2 | 28 times, 3.4 s | 9 times, 0.8 s |
| Minute 3 | 23 times, 2.6 s | 2 times, 0.2 s |

Before the start, it compiled for 9.5 s. After that, 27 of 247 shaders were
new, and 318 draws were left out (13,528 in the third run). What is left is
the first minute: of 5 s in pauses, 3.4 s are "the game itself", which includes
what the browser does with new WebAssembly code when it first runs. How much
that is wasn't measured.

Two runs of 12 minutes showed no slowdown from heat, so the page now stops
after 3 minutes, unless told otherwise.

### Is the picture right?

Yes, as far as Melee's demo fights show. Two emulators never show the same
moment of a game, but they can draw the same commands: `scripts/compare-gx.ts`
records what Melee sends to the graphics chip (`gx/log.ts`), in the file format
of Dolphin's FIFO player, and has both draw it. Dolphin does it twice, with its
Metal renderer and with its software renderer. Eleven moments from the title
screen and five fights, each pixel's largest difference in a colour, of 255:

| | Average | Pixels that differ by more than 40 |
|---|---|---|
| Ours to Dolphin with Metal | 1.7 to 3.7 | 0.1 to 1.0% |
| Ours to Dolphin's software renderer | 3.3 to 5.3 | 0.1 to 1.5% |
| Dolphin's two renderers to each other | 3.8 to 6.0 | 0.1 to 1.3% |

So on average ours is closer to each of them than they are to each other. What
is left are mostly edges, which are rounded differently. (This page used to
blame textures far away, too, for which there can be smaller versions,
"mipmaps". Melee doesn't use any in the scenes compared: see GAMECUBE.md.)

A mistake in the recorder looked like one in the renderer at first: a pole and
parts of some shadows were black in Dolphin. If something had changed in RAM,
the recorder stored all 4 KB around it, and so it replaced parts of the shadow
textures next to it with what was there before.

## Conclusion

**Viable.** Melee's fights run at full speed on a mid-range phone from 2023,
after a rough first minute, and look right. A flagship phone wasn't measured:
the Pixel 7a already does what was asked of one, so it was left out. What the
study didn't cover: sound, controls, saving, and a second game.
