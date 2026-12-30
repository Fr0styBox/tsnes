# GameCube core

English | [日本語](README.ja.md)

**Experimental.** A GameCube that runs Super Smash Bros. Melee and the beginning
of The Legend of Zelda: The Wind Waker at full speed on a phone. It is made to
run any game, but these two (both from the USA, Melee in version 1.02) are the
only games that have been tried so far. Free programs, among them Dolphin's tests for
the real console, check the rest.

## Three decisions behind it

### The processor is compiled

A game executes 4 to 6 million instructions for each of its 60 pictures per
second. So the code is translated to WebAssembly while the game runs, as in the
[N64 core](../n64/README.md). An interpreter defines what is right, and the
compiled code has to do exactly the same.

### The graphics card draws

The N64 core draws in software, pixel by pixel. That is out of reach here: the
GameCube draws 40,000 triangles per picture. So what the game sends to its
graphics chip is translated for WebGL 2. The picture therefore depends a little
on the device. The rest of the machine doesn't, because it never sees the
picture.

### Known sound programs are rebuilt, all others are executed

Games hand their sound to a second processor, the DSP, with a program that is on
their disc. Nearly all use one of two from Nintendo: AX, or what is known as the
"Zelda" program, in Nintendo's own games. Both exist in many versions. This core
recognizes Melee's and The Wind Waker's, and does what they do without executing
them (high-level emulation). That takes 0.1 ms per picture on an M4.

Any other program is executed (low-level emulation), and compiled to WebAssembly
like the main processor's. That takes 0.3 to 0.9 ms, but works for programs that
nobody here has ever seen.

## Where things are

| File | What it is |
|---|---|
| [gamecube.ts](gamecube.ts) | The console: connects the parts, and decides what happens when. **Start here.** |
| [boot.ts](boot.ts), [disc.ts](disc.ts) | From a disc image, or the file of a single program, to a running game |
| [memory.ts](memory.ts) | All memory in one block that compiled code can reach |
| [cpu/](cpu/) | Gekko, the processor: the interpreter, and which loops only wait |
| [jit/](jit/) | The compiler. Start with [cpu-code.ts](jit/cpu-code.ts). |
| [hw/](hw/) | Interrupts, video timing, disc drive, controllers, memory cards, clock |
| [sound/](sound/) | What the sound programs do. Start with [ax.ts](sound/ax.ts), or [zelda.ts](sound/zelda.ts) and [zelda-mixer.ts](sound/zelda-mixer.ts). |
| [dsp/](dsp/) | The sound processor, for all other sound programs. Start with [state.ts](dsp/state.ts) and [interpreter.ts](dsp/interpreter.ts). Its compiler is [code.ts](dsp/code.ts). |
| [gx/](gx/) | From graphics commands to a list of what to draw: [parser.ts](gx/parser.ts), [picture.ts](gx/picture.ts), [records.ts](gx/records.ts), [peek.ts](gx/peek.ts), [pixel.ts](gx/pixel.ts), [pokes.ts](gx/pokes.ts), [vertices.ts](gx/vertices.ts), [texture.ts](gx/texture.ts), [shader.ts](gx/shader.ts) |
| [cheats/](cheats/) | Gecko codes, and Action Replay codes with their cipher. Start with [cheats.ts](cheats/cheats.ts). |
| [card-files.ts](card-files.ts) | The files on a memory card |
| [bench/](bench/) | Programs and a player for measuring speed |

[docs/WEBASSEMBLY.md](../../../docs/WEBASSEMBLY.md) explains WebAssembly and how
code is generated. It describes the N64's compilers; this one works alike.

## In the browser

The files are in [src/web/gamecube/](../../web/gamecube/). Three threads share
the work:

| Thread | Does | Files |
|---|---|---|
| page | orders fields one by one, reads the controllers | `remote-gamecube.ts`, and `../emu-host.ts` for all consoles |
| game | runs the console, writes the sound where the audio thread finds it | `gamecube-server.ts`, `session.ts` |
| drawing | draws on the page's canvas | `render-worker.ts`, `renderer.ts` |

- **Pace.** A field can take 14 of its 16.7 ms on a phone. So the page doesn't
  wait for the next screen refresh, but orders a field as soon as the sound
  left to play goes down to 50 ms.
- **Shaders.** Each combination of the graphics chip's settings becomes a small
  program, and some browsers stop the drawing thread for half a second to
  compile one. The game goes on meanwhile, for up to 0.75 s, so that the sound
  doesn't break off. `Backlog` in `session.ts` tells such a pause from a device
  that is too slow.
- **Lists for the next time.** Which shaders and which parts of the code a game
  needed is kept in the browser ([remember.ts](../../web/gamecube/remember.ts)),
  and compiled before the next start. So the second start is much smoother than
  the first.
- **Discs** are too big to load as a whole. They are played from the file, or
  from a copy in the browser's private storage. On a Pixel 7a, reading 256 KB
  takes 67 ms from the file, and 0.1 ms from the copy.
- **Save states** have two parts: what the console knows (42 MB, nearly all of it
  memory), and images that only the graphics chip has, because the game copied
  them from the screen. On an M4, the console is copied in 10 ms, and the game goes on. A
  worker of its own ([pack.ts](../../web/gamecube/pack.ts)) compresses both: to
  5 MB for Melee, and 19 MB for The Wind Waker.

## What it covers

- **Discs**: `.iso`, `.gcm` and `.ciso`. Dolphin can convert compressed formats
  to `.iso`.
- **Programs without a disc** (`.dol`), as people write them for the console at home.
- **Controllers**: four, with both sticks, shoulder buttons that feel how far
  they are pressed, and rumble. Keyboard, gamepads and touch.
- **Memory cards**: each game has a card of its own, with 251 blocks. Cards
  (`.raw`) and single saves (`.gci`) can be exchanged with Dolphin.
- **Save states**, and **movies**. A movie begins when the console is switched on,
  always with an empty memory card and the clock at the same time, as games look at
  both.
- **Cheats**: Gecko codes, except for the types F2 to F6 of its later versions. Action
  Replay codes, encrypted or not.
- **Settings for the picture**, all off by default: the filters that every console
  has, smoother edges (anti-aliasing, with 4 samples per pixel), and the chip's own
  filter against flickering. The last one is what a television showed. It makes the
  picture softer, and without it, it's sharper than it ever was on the console.
- **Graphics**: all that the chip can do, except for what is listed at the end. That
  includes all formats of vertices and textures, matrices for each vertex, 8 lights,
  bumps, mipmaps, 16 colour stages, indirect textures, fog, blending, logic operations,
  lines and points, copies of the screen and of its depth, and depth from textures. The
  processor can read and write single pixels of the screen, and draw whole pictures
  without the graphics chip.

## What it passes

All of this runs with `npm test`. Nothing has to be downloaded.

| Test | Result |
|---|---|
| 173 processor instructions with 120 random inputs each, against Dolphin's interpreter | 22 of 20,760 results differ, for known reasons (below) |
| Compiled code against the interpreter, on random programs | identical |
| AX: every format, loop, pitch and volume ramp, against the original program on Dolphin's exact DSP | identical, except for voices that go through the pitch filters (below): there, the difference is below -30 dB |
| The Zelda program: the same, and its filters, echoes and chorus | identical |
| The sound processor: every instruction and 1,500 short programs, against Dolphin's interpreter | identical, interpreted and compiled |
| Memory cards, disc, controllers, graphics commands | small programs of our own |
| Save states and movies: going back, in another console too, and interpreted instead of compiled | identical |
| Cheats: every type of code, and a published encrypted code with its known result | as documented |

These need Dolphin for comparison, and most of them a disc, so they are run by hand:

- **Every setting of the graphics chip.** [test-gx.ts](../../../scripts/test-gx.ts)
  has both emulators draw 1,988 small pictures, which use the chip's features one by one
  and in combination ([all-scenes.ts](../../../scripts/gx/all-scenes.ts)). It needs no
  disc. Dolphin has two renderers, one for the graphics card, and one in software. In
  1,267 pictures, ours is the same as both, apart from rounding. In 710, those two differ, and
  ours is the same as one of them, in 9 it's between them, and 2 are different: a copy of the
  screen at half size, in a format with few colours. The core's own answers for single
  pixels are right in all of them except the copies of the screen (below), and in 7
  where a graphics card rounds the corners of triangles.
  With the filter against flickering switched on in both, the smoothed copies are the same
  as well.
- **Pictures of games.** [compare-gx.ts](../../../scripts/compare-gx.ts) records what
  a game sends to the graphics chip and has both emulators draw it. In 13
  moments from Melee's fights, menus and Classic mode, the average difference to
  Dolphin's normal renderer is 0.0 to 0.8 of 255. In 12 of The Wind Waker, from the title
  to the first island, it's 0.0 to 0.6, and 2.0 in one view of the sea (see "Fog" below).
  Dolphin's own two renderers differ from each other by 1 to 6.
- **Free programs.** GC Controller Test 1.2, SuDokuL 1.5, Trogdor Reburninated 2.4,
  Swiss r2191, not64 (20260410) and the 240p Test Suite run. Apart from the first, which
  draws its text with the processor, their pictures were compared as well: the difference
  is 0.0 to 0.5.
- **Tests for the real console.** The Dolphin project has
  [programs](https://github.com/dolphin-emu/hwtests) that contain what a real console
  answered. Compiled with devkitPPC, they run here as well. All results are right for loads,
  carries, rotations, special registers, and in the graphics chip for colour stages
  (63,554), light (65,536), and which pixels a triangle covers (519). So are those for the
  conversion to integers and the estimate of 1 / x, but these tests have billions of inputs, and
  were stopped after 0.1 and 3.0 billion. For clipping, 12 of 16 are; the other 4 expect a pixel outside of the
  shape that they draw, and Dolphin doesn't draw it either. The tests for the flags in FPSCR,
  for rounding to singles, for tiny numbers, for NaNs and for moving halves of a pair have
  errors, all for the reasons below.
- **Saves.** Dolphin's Melee continued a save made here, and the other way
  round.
- **Original sound programs.** AX and the Zelda program, run by our sound
  processor on the inputs of the tests above, left exactly the same in memory as
  on Dolphin (18 MB). Both games also run with them.
- **The whole game.** Interpreter and compiler gave the same memory and sound
  over the first 1,500 fields of Melee, and the same memory over the first 1,200
  of The Wind Waker.
- **Save states of whole games.** After loading one, memory, sound and pictures of
  both games are the same as the first time, also in another console. In the browser,
  the pixels on the screen are.

Melee has been played on a phone: matches, and Classic mode from start to end.
The Wind Waker has been played on a phone from the start to the first island, and
on a computer also with saving and loading.

## Speed

Milliseconds for one field of Melee's demo fights, where 16.7 is full speed.
Measured in December 2026.

| | Typical | Slowest 5% from |
|---|---|---|
| Apple M4 | 2.7 | 3.9 |
| Pixel 7a (2023), after the first minute | 12.0 | 15.5 |

The Wind Waker needs more: on its first island, a field takes 3.7 on average on
the M4. It shows a new picture every second field. The Pixel 7a runs it at about
60 fields per second, with a few short pauses. The time per field hasn't been
measured there.

The first minute is slower, most of all when a game is started for the first
time, because everything has to be compiled. **The browser must be allowed to
optimize JavaScript.** Vanadium, the browser of GrapheneOS, does that only for
sites where the user allows it. Without it, the processor is more than ten
times slower.

Two pages measure this on any device: `gekko.html` (the processor alone) and
`gamecube.html` (a real game). They aren't linked from the app.

## What is deliberately different

- **Processor.** Multiply-add rounds twice, so in rare cases the last bit
  differs. Numbers below 2^-126 aren't made zero. Doing it right would cost
  much time, and no game is known to notice. Results are always rounded to the
  nearest number, and arithmetic doesn't report anything in FPSCR. When halves of a pair
  of numbers are only moved, they aren't rounded, even if they are more precise than
  the real registers' halves can be.
- **Addresses** are translated in the one fixed way that games use. There are no
  page tables.
- **Timing.** Every instruction counts as one cycle: the real processor
  sometimes does two at once, and sometimes waits for memory. The disc drive
  takes about as long as a real one. Memory cards are faster.
- **Cheats** are executed by the emulator, once per field. The real devices hook
  themselves into the game's program, and get their turn once per picture.
- **Waiting loops are skipped.** A general rule finds most of them. Melee's is
  too complicated for it, so its address is in a list ([idle.ts](cpu/idle.ts)).
- **The pitch filters** of AX use a table from the console's ROM, which
  can't be included. [filters.ts](sound/filters.ts) calculates one of its own.
- **Reading pixels.** Games can ask how far away a pixel of the unfinished
  picture is, for example whether something hides the sun, or which colour it has. The
  graphics card can't answer that, or games would run differently on each one. So the
  core calculates such a pixel itself, from everything that was drawn so far
  ([peek.ts](gx/peek.ts), [pixel.ts](gx/pixel.ts)). It doesn't know textures that are
  copies of the screen: they count as transparent.
- **Writing pixels.** What the processor writes to the chip's screen is drawn as small
  rectangles ([pokes.ts](gx/pokes.ts)). There is room for 50,000 of them per picture.
- **Copies of the screen** stay on the graphics card. A game that looks at them
  with the processor would find something old in memory.
- **Logic operations.** The triangles of one draw are combined with what was there
  before it, and don't see each other where they overlap.
- **Switched off clipping.** The chip can draw what is too near or too far. Here, such
  corners are moved to the limit, so depths in between are a little different.
- **Fog** can depend on the direction, with a table for how much more there is
  at the sides of the picture. We use it as the console's documentation says. Dolphin
  calculates in another way, so there the sea in The Wind Waker looks slightly different.
- **The font in the console's ROM** can't be included. Programs that write with it show no
  text.

## What is missing

- Plugins can't read the game's memory.
- **Videos**: a movie can't be made into a video file, because the pictures stay on the
  graphics chip and never reach the page as pixels.
- **Sound**: music that the disc drive plays by itself, and routines in the sound
  processor's ROM that are only used for talking to a Game Boy Advance.
- **Graphics**: the mode in which a game asks for smoothed edges, with three samples
  per pixel. Such pictures are drawn like all others, with the player's setting.
- **European games** with 50 fields per second: the pace is made for 60.
- The second memory card slot exists here, but not in the app.
