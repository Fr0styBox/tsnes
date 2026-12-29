# The GameCube core

[GAMECUBE-POC.md](GAMECUBE-POC.md) showed that a phone is fast enough. This is
about making a complete system of it, in this order:

| Step | | State |
|---|---|---|
| 1 | Sound in Melee | **built**, equal to the original program; the measured run on a phone has to be repeated (see "On a phone") |
| 2 | In the app: disc, controls, touch, rumble | **built**; a match was played on a phone, with sound |
| 3 | Memory cards, missing graphics, a smooth first minute; then live | memory cards, mipmaps, shorter pauses **built** |
| 4 | Wind Waker | |
| 5 | Save states, movies, cheats | |

Until step 3 is done, this is only on the branch and its preview. The page
`gamecube.html` measures one game, played by the program, and isn't linked from
the app.

## Sound

Start reading with `src/cores/gamecube/sound/ax.ts`.

Games hand their sound to a second processor, the DSP, with a program that is
nearly always Nintendo's "AX". We don't emulate the DSP. We do what AX does,
in TypeScript: `ax.ts` (lists, buses, voices), `samples.ts` (unpacking),
`filters.ts` (pitch), `mixes.ts` (which voice goes where), and `rate.ts` (to
the browser's rate). `hw/dsp.ts` recognizes the program by its checksum. One
it doesn't know stays silent, and the page says so.

### Is it right?

`scripts/record-ax-golden.ts` lets the original AX play made-up voices on
Dolphin, which emulates the DSP exactly: every format, pitch, bus and ramp,
loops and ends in every place, 730 lists. Ours leaves **exactly the same
memory** behind if both have the same table for the filters. That table is in
the console's ROM, so what we use is calculated, and Dolphin has a free
replacement as well. With ours, the difference is at most -35 dB for noise,
the hardest case. `tests/gamecube-sound.spec.ts` checks all of it.

Melee itself, with the same buttons pressed in both: the menus' sounds are
the same as Dolphin's (correlation 1.0000, difference -49 dB). Demo fights are
random and differ.

Compiled and interpreted code give the same sound, sample for sample.

### What it costs

On an Apple M4, per field: 0.11 ms, slowest 5% from 0.25 ms. That is less than
before in total, as voices that have ended aren't mixed any more.

### The clock

The speaker sets the pace (`web/gamecube/sound-out.ts`): a field starts when 50
ms of sound are left. Pictures follow the same clock, but are shown earlier
than their sound, so that the controls feel quick.

If nothing is played for 300 ms although enough is waiting, the sound is off,
as during a phone call, and the computer's clock takes over. "Although enough is
waiting" is the important part: after a gap, the audio thread waits for 40 ms of
sound before it starts again. The first version took that for "off", threw away
what was waiting before every field, and so there were never 40 ms again. One
gap at a bad moment, and the test page stayed silent. (The app has a clock of
its own, which didn't do this.)

### Not built

- The filter for old "Dolby Surround" receivers (AX command 8). Such sound is
  only mixed without it.
- Music that plays straight from the disc, without the DSP. Melee has none.
- Other versions of AX than Melee's.

## In the app

### Threads

The NES and SNES run in the page, the N64 in a worker. The GameCube has two
workers, and the page does neither the emulating nor the drawing:

| Thread | Does | Files in `src/web/gamecube/` |
|---|---|---|
| page | orders fields, one by one; reads the controls | `remote-gamecube.ts`, and `../emu-host.ts` for all systems |
| game | emulates; writes sound where the audio thread finds it | `gamecube-worker.ts`, `gamecube-server.ts`, `session.ts` |
| drawing | draws on the page's canvas, which it was given | `render-worker.ts`, `renderer.ts` |

Pictures go from the game's worker to the drawing one directly. The page never
has the pixels. Whatever needs them (picture filters, screenshots by plugins)
doesn't work yet.

### When does a field start?

For other systems the page looks at each screen refresh whether a frame is
needed. Here one can take 14 of its 16.7 ms on a phone, and waiting for the
next refresh would waste time it doesn't have. So `orderPunctually()` in
`emu-host.ts` sets an alarm for the moment when the sound left to play goes
down to 50 ms, or more if recent fields were slow. Two fields at most are under
way at once.

Each order says when its field should have begun. The drawing worker shows the
picture 1.8 fields after that, whether it was quick or slow to make, so they
come evenly.

### When drawing is held up

Some browsers can't compile a shader in the background. Vanadium on the Pixel
7a is one, and there the drawing worker stood still for up to 670 ms each time.
The game used to wait as well, as no more than two pictures may be on their
way, and so the sound broke off.

Now the game may go on for up to 45 pictures (0.75 s) if drawing is only held
up, and drawing catches up afterwards. `Backlog` in `session.ts` tells that from
drawing that is always too slow: after being held up, the pile shrinks. If it
doesn't for 1.2 s, or gets full twice, the old limit is back for 10 seconds.
Pictures that pile up are copied into arrays of the right size first, 2.6 MB
instead of 7.4 in Melee's fights.

On an M4, with a pause of 680 ms put into every 300th picture on purpose: five
gaps in the sound in 30 s before, one now, and that one is at the start.

### Discs

A disc has up to 1.4 GB, too much to load and store like a cartridge. It's
played straight from the file, which has to be picked again after the page was
closed. Or, if the player ticks "keep on this device", from a copy in the
browser's private file storage (`discs.ts`). Only games with a copy can be
continued from the start page.

The app recommends the copy, as it's also much faster. On the Pixel 7a, 256 KB
take 67 ms from the file, and while a game runs 122 ms (slowest 5%: 1.3 s). From
the copy they take 0.1 ms. Making it runs at 39 MB per second, about 37 seconds
for Melee.

### Controls

A controller's state is two 32-bit numbers (`src/cores/gamecube/pad.ts`):
buttons and the main stick, then the C stick and how far L and R are pressed.
Zero means untouched.

| | Keyboard | Gamepad |
|---|---|---|
| Stick | arrows; left Shift to tilt it less | left stick |
| C stick | I J K L | right stick |
| D-pad | T F G H | D-pad |
| A, B | X, Z | lower, left |
| X, Y | C, S | right, upper |
| L, R | Q, W | triggers |
| Z | D | shoulder buttons |
| Start | Enter | Start |

### Not built

`MachineHandle.lacks` lists what a console can't do, and the app hides the
buttons for it. For the GameCube: save states, movies, cheats, picture filters,
and the tools that measure a game's speed. Also:

- Fast-forward reaches 240 fields per second at most, on a screen with 60
  refreshes, as the drawing worker doesn't draw more than four pictures in each.
  Melee's opening got to 176 on an M4.
- European games with 50 fields per second would be shown at the wrong times:
  `FIELD` in `render-worker.ts` and `FIELD_CYCLES` in `session.ts` assume 59.94.

## Memory cards

| | |
|---|---|
| `hw/exi.ts` | the serial line that cards and the clock are on |
| `hw/card.ts` | a card: a flash chip that is erased by sectors and programmed by pages |
| `hw/settings.ts` | the chip with the clock and the console's settings |
| `card-files.ts` | what Nintendo's library makes of a card: directory, files, checksums |
| `web/cards.tsx`, `web/gamecube/card-import.ts` | the screen for moving saves in and out |

In the app, each game has a card of its own in slot A, though on the console
all games share one. A new card has 2 MB (251 blocks) and is already formatted.
Whole cards (`.raw`) and single saves (`.gci`) can be exchanged with Dolphin.
The game's worker sends the page a copy of the card when nothing has changed on
it for half a second, and the page stores it like a battery save. If the page is
closed within that half second, the save is lost, but never half of it.

Tried with Melee in both directions: Dolphin's Melee continued a save made
here, and ours continued it after that. `tests/gamecube-card.spec.ts` checks the
rest, at the registers.

The clock shows the player's local time in the app. On the test page and in
tests it always starts at the same moment, because games use it for their random
numbers.

### Not built

- Slot B in the app. The core has it.
- Cards in Japanese encoding: a Japanese game would call them damaged.
- Cards are written faster than on the console, about 0.2 ms per page.

## Graphics

What the study had, and since then:

- **Smaller versions of textures** (mipmaps), with their limits and bias. Melee
  asks for none in the first 6,000 fields. To test them anyway, they were
  switched on by force in two recordings, for all textures: the difference to
  Dolphin's Metal renderer is 1.3 to 1.9 of 255, and 29 to 33 without them.
- **Depth from textures.** Before a fight against a team in Classic mode, Melee
  draws a figure once, copies its colours and its depth into two textures, and
  then puts that picture on the screen several times. With the depth, the
  copies cover each other as real figures would, and what is empty is far
  away. Without it, it was black and covered everything. Difference to Dolphin
  now: 1.3 of 255.
- **Fewer draws.** Sparks and smoke are single squares, and each has a colour of
  its own. Such constants are now in a table, and each vertex says which entry it
  uses, as with matrices. What was set and taken back doesn't separate draws any
  more, and the renderer doesn't set what is already set.

| Melee | Draws before | Now | Until drawn, M4 |
|---|---|---|---|
| Master Hand explodes | 1,319 | 580 | 3.1 to 2.2 ms |
| Demo fight, field 1310 | 343 | 319 | 1.7 ms, as before |
| Demo fight, field 3300 | 492 | 425 | 1.8 to 1.7 ms |

On a Pixel 7a, the whole fade to white after Master Hand was slow. The game's
part isn't heavier there than in other fights, so it was probably the drawing;
it hasn't been played again there since. What still separates draws are mostly
textures: with several at a time in one draw, 94 would remain in that scene.

Known to be missing, and seen in Melee's demo fights:

- More than two texture coordinates per vertex (fields 1090 to 2289 of the test
  page's run). The differences to Dolphin are small there.

`scripts/compare-gx.ts` lists what a moment needs and we don't draw.

## Speed of movies

Melee's opening movie is the heaviest thing seen so far: 7.2 million
instructions for each of its 30 pictures per second, all in one field, and
hardly any in the next. On an M4, such a field takes 5.7 ms. It was 9 ms until
the compiler learned `dcbz` (clears 32 bytes; 14,000 per field) and `stfiwx`
(stores a float that was turned into an integer; 1,600 per field).

## Pauses in the first minute

From the second start on, the hot code of the last time is compiled before the
game begins (`compileAhead` in `jit/cpu.ts`). There were long pauses all the
same, for two reasons:

- V8, the engine in Chrome, translates a WebAssembly function only when it's
  called for the first time. When the first fight began, that happened to
  hundreds of them at once. Now each is called once ahead of time, in a way
  that does nothing.
- At field 326, Melee changes a number format (GQR), and all code that relied on
  it was thrown away. Now such code is set aside for when the format returns,
  and the version for the format that comes later is also made ahead.

The first 3,000 fields of a second start, on an M4 in node:

| | Before | Now |
|---|---|---|
| Longest field | 105 ms | 29 ms |
| Fields above 16 ms | 11 | 5 |
| Preparation | 0.6 s | 1.0 s |

What is left are the first pictures of the opening movie (fields 326 to 350),
until V8 has optimized what they need. The very first start of a game has
nothing to go by, and still has 47 fields above 16 ms, up to 82 ms after the
first one.

## On a phone

Pixel 7a, Vanadium, three minutes of the test page from a file, 2026-12-29, not
the first start:

| Minute | Median | Slowest 5% from | Pictures late |
|---|---|---|---|
| 1 | 12.3 ms | 20.5 ms | 20.5% |
| 2 | 11.9 ms | 15.6 ms | 17.4% |
| 3 | 12.0 ms | 15.4 ms | 11.1% |

62 pauses of more than 50 ms came from the disc's file (1.6 s in total),
drawing (2.2 s, mostly 70 new shaders), the game itself (1.9 s), and code to
compile (0.3 s).

This run doesn't count for step 1: the sound was gone after the first demo fight
began (see "The clock"). The goal is no gap in the sound after the first minute,
and 19 of 20 fields below 15 ms. What was changed since: the clock, the game
goes on while a shader is compiled, and the test page can use the copy of the
disc that the app made. The time per field is still slightly above the goal.

## Tools

| | |
|---|---|
| `scripts/disassemble-dsp.ts` | a DSP program as readable text |
| `scripts/record-ax-golden.ts` | AX on Dolphin, for the tests |
| `scripts/record-gekko-golden.ts` | the processor on Dolphin, for the tests |
| `scripts/compare-gx.ts` | pictures next to Dolphin's; also of recordings made elsewhere |
