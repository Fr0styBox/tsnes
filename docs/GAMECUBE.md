# The GameCube core

[GAMECUBE-POC.md](GAMECUBE-POC.md) showed that a phone is fast enough. This is
about making a complete system of it, in this order:

| Step | | State |
|---|---|---|
| 1 | Sound in Melee | **built**, equal to the original program; to be heard on a phone |
| 2 | In the app: disc, controls, touch, rumble | |
| 3 | Memory cards, missing graphics, a smooth first minute; then live | |
| 4 | Wind Waker | |
| 5 | Save states, movies, cheats | |

Until step 3 is done, everything is on the page `gamecube.html`, which isn't
linked from the app.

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

### Not built

- The filter for old "Dolby Surround" receivers (AX command 8). Such sound is
  only mixed without it.
- Music that plays straight from the disc, without the DSP. Melee has none.
- Other versions of AX than Melee's.

## Pauses in the first minute

Found while looking for gaps in the sound; to be fixed in step 3. Times are
for an M4, on which a field may take 48 ms before it's heard.

- Field 327 of Melee: the game changes a number format (GQR), and all code
  that relies on it is compiled again: 90 ms, and 60 ms two fields later.
- Field 1100, when the first fight begins: 23 thousand instructions are
  compiled in one field: 70 ms.

Both also happen when code is compiled ahead.

## Tools

| | |
|---|---|
| `scripts/disassemble-dsp.ts` | a DSP program as readable text |
| `scripts/record-ax-golden.ts` | AX on Dolphin, for the tests |
| `scripts/record-gekko-golden.ts` | the processor on Dolphin, for the tests |
| `scripts/compare-gx.ts` | pictures next to Dolphin's |
