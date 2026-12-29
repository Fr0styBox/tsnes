# How the Game Boy works: a tour through its emulator

English | [日本語](GAMEBOY.ja.md)

This is a guide to the [Game Boy core](../src/cores/gameboy/README.md), in the
order in which the code runs. Each section names the file it is about. The
details are in the comments there; here is the overview, and the reasons.

It helps to have read the [tour of the NES](ARCHITECTURE.md) first, because
the Game Boy is best understood as its successor. The same company built it
six years later, with the same ideas about tiles, sprites and cartridges, for a
machine that had to run on four batteries. Where the two differ, that is
usually why. You can also start here: nothing below depends on it.

The usual reference is the [Pan Docs](https://gbdev.io/pandocs/). The code
uses the same names for registers.

|  | NES (1983) | Game Boy (1989) | Game Boy Color (1998) |
|---|---|---|---|
| CPU | 6502, 1.8 million accesses a second | SM83, 1.05 million | the same, or twice as fast |
| Work RAM | 2 KB | 8 KB | 32 KB |
| Video memory | 2 KB, and 8 KB in the cartridge | 8 KB | 16 KB |
| Picture | 256 x 240 on a TV set | 160 x 144 on an LCD | the same |
| Colours | 25 at a time | 4 shades | 56 at a time, out of 32,768 |
| Sprites | 64, up to 8 in a line | 40, up to 10 in a line | the same |
| Sound | 5 voices | 4 voices, stereo | the same |

There is one core for both Game Boys. The Color contains everything that the
first one has, oddities included, since it had to run the old games. So its
additions are single conditions, `if (this.color)`, at the place where the
hardware was changed.

## The one rule

([bus.ts](../src/cores/gameboy/bus.ts))

The clock runs at 4,194,304 Hz, a power of two. The CPU does everything in
steps of four clocks, the *machine cycles* or M-cycles. In each of them it
reads a byte, writes a byte, or is busy with itself. For the emulator, these
are three functions:

> Every M-cycle of the CPU is one call of `read()`, `write()` or `idle()`. Each
> call first moves everything else along by four clocks, then does its work.

That is the same rule as in the NES core, with one addition: a 6502 uses the bus
in every single cycle, this CPU doesn't, hence `idle()`.

Take the instruction `LDH A,($44)`, which asks for the line that the PPU is
working on:

```
M-cycle     1            2            3
CPU         read $F0     read $44     read $FF44
            (opcode)     (operand)    (the register LY)
PPU         4 dots       4 dots       4 dots
timer       4 clocks     4 clocks     4 clocks
sound       4 clocks     4 clocks     4 clocks
OAM DMA     1 byte       1 byte       1 byte       if one is running
```

By the third M-cycle, twelve clocks have passed for everybody, so LY has the
value it would have on the real console at that moment. Nobody has to work
out how long the instruction takes, and there is no scheduler. If the CPU makes
the right calls in the right order, the timing is right.

## Switching on

([model.ts](../src/cores/gameboy/model.ts),
[cart/header.ts](../src/cores/gameboy/cart/header.ts))

A NES jumps right into the cartridge. A Game Boy first runs a program of its
own, the *boot ROM*. It scrolls the logo down, plays two notes and
checks the cartridge. The logo comes from the cartridge, not from the
console, and the boot ROM refuses to go on if it isn't exactly right. That was
meant to keep out games without a licence: to sell one, you had to copy a
trademark.

The boot ROM belongs to Nintendo, so it isn't part of this emulator. Instead,
`skipBootRom()` puts everything into the state it leaves behind. Programs can
notice more of that than you would think. The register A tells them which
console they are on, the timer has a certain value, and the PPU is at a certain
line.

Every cartridge describes itself in a *header*: title, size, which chips it
has, and whether it knows about the Color. NES files need a header that
somebody added later, because NES cartridges don't say any of this.

## The CPU

([cpu/cpu.ts](../src/cores/gameboy/cpu/cpu.ts))

It is often called a Z80, but it is a relative at best: an Intel 8080 with some
of the Z80's instructions, made by Sharp and called SM83.

If you know the 6502, the big difference is where the data lives. The 6502 has
three registers and very fast access to the first 256 bytes of memory, so
programs keep everything there. The SM83 has seven registers of 8 bits, and six
of them also work as three pairs of 16 bits: BC, DE and HL. Programs
keep addresses in the pairs, and most instructions can say `(HL)`, "the byte
that HL points to", wherever they can name a register.

The opcodes follow a plan. Written in octal, the digits say which operation and
which registers, and that is why `execute()` handles half of them in a few
lines. The comment at the top of the file explains how.

Some things that a 6502 doesn't have:

- **HALT** stops it until an interrupt is requested. A NES game waits for the
  next picture in a loop. Here that would eat batteries, so games sleep. In a
  typical one, the CPU is off for a good part of the time.
- **Interrupts have addresses.** There are five kinds, and each one jumps to an
  address of its own ([interrupts.ts](../src/cores/gameboy/interrupts.ts)). On
  the NES, everything except VBlank shares one address, and the program has to
  find out who called.
- **EI works one instruction late.** So `EI, RET` at the end of a handler gets
  back safely before the next interrupt can come.
- **HALT has a flaw.** With interrupts switched off and one already waiting, it
  doesn't sleep, and the byte after it is read twice. See `halt()`.

## Where the clocks go

([timer.ts](../src/cores/gameboy/timer.ts))

A counter of 16 bits goes up with every clock. Its upper half can be read as
the register DIV. The programmable timer, the sound's rhythm and the link
cable all watch a bit of this one counter, and move whenever it goes from 1 to
0.

This looks like a small detail, but it's a good example of how hardware
explains itself. Writing to DIV clears the counter. If the watched bit happened
to be 1, that is a change from 1 to 0, so the timer ticks once too often. An
emulator could have a special case for this, and for a dozen others like it.
Built like the original, with a counter and an edge, it needs none.

## The cartridge

([cart/mapper.ts](../src/cores/gameboy/cart/mapper.ts))

The CPU can see 32 KB of ROM at a time, and nearly every game is bigger. As on
the NES, a chip on the cartridge switches between banks, and as there, the
program talks to it by writing to ROM, which has no other use. On the Game
Boy these chips are called MBC, for "memory bank controller". There are only
a handful of them, compared with hundreds of boards for the NES, and one
reason is that they have less to do: graphics don't come from the cartridge
directly, so there is nothing to switch for the PPU.

Three are worth reading:

- [MBC1](../src/cores/gameboy/cart/mappers/mbc1.ts), the first one, has too few
  pins and makes compromises that games had to work around.
- [MBC3](../src/cores/gameboy/cart/mappers/mbc3.ts) has a clock with a battery,
  for day and night in Pokémon. It shows what an emulator does about real
  time when it must also be able to repeat a game exactly.
- [MBC5](../src/cores/gameboy/cart/mappers/mbc5.ts) is what you get when you
  design it again, knowing all that. It can also shake.

## The picture

([ppu/registers.ts](../src/cores/gameboy/ppu/registers.ts),
[ppu/ppu.ts](../src/cores/gameboy/ppu/ppu.ts),
[ppu/pipeline.ts](../src/cores/gameboy/ppu/pipeline.ts))

### Made of tiles, in RAM

Like the NES, this console can't store a whole picture. A screen of 160 x 144
dots with two bits each would take 5,760 bytes, and more importantly, the
CPU would never manage to fill it. So the picture is made of tiles of 8 x 8
dots, and a map says which tile goes where.

On the NES, the tiles are usually in a ROM on the cartridge, wired directly to
the PPU. Here they are in RAM, and the program copies them there. That costs
time, but the cartridge needs fewer wires and chips.

There are three layers: the *background*, which scrolls; the *window*, which
doesn't, and usually has the score; and the *sprites*. The window is what NES
games had to create by changing the scrolling at the right moment.

### A timetable

An LCD doesn't need a beam to travel back, so the PPU could draw whenever it
likes. But it works like a TV set all the same, line by line, with pauses in
between, because the program needs these pauses. While the PPU uses its memory,
the CPU can't.

```
line 0-143   | mode 2: find sprites | mode 3: draw | mode 0: rest |
             0                      80        252 or later      456 clocks

line 144-153 | mode 1: VBlank, ten lines of rest                  |
```

`Ppu.clock()` is one step of this timetable. The register STAT shows the mode,
and can request an interrupt when one begins, or when a certain line is
reached. On the NES, a program that wants to change something at line 100 has
to watch sprite 0, count clocks, or have a chip in the cartridge that counts
lines.

### A line, dot by dot

There is no picture in memory at any time. The LCD takes one dot per clock,
and two units work together to have the next one ready:

- The **fetcher** gets tiles from video memory, eight dots at a time. It
  needs six clocks for that.
- The **shifter** hands out one dot per clock.

The fetcher is a little faster, so normally it waits. But when a sprite comes
up, the shifter stops and the fetcher gets the sprite's dots first. The same
happens where the window begins. The LCD just waits. That is why mode 3 has no
fixed length: a line with ten sprites takes longer, and the rest that follows
is shorter.

The NES works differently. Its sprites are fetched during the pause between two
lines, and every line takes equally long, because a TV set doesn't wait.

`Pipeline.clock()` does one clock of this. If a program changes a register while
a line is being drawn, the change shows from about the next dot on, as on the
console.

### See it for yourself

This program inverts the palette, over and over, as fast as it can. Save it as
`hello.ts` in the main folder of the repository and run `npx vite-node hello.ts`:

```ts
import { GameBoy } from "./src/cores/gameboy/gameboy";
import { makeRom } from "./tests/gameboy_helpers";

const gb = new GameBoy(makeRom({
  program: [
    0xf0, 0x47, // LDH A,($47)    the background's palette, BGP
    0x2f, //       CPL            swap light and dark
    0xe0, 0x47, // LDH ($47),A
    0x18, 0xf9, // JR -7          and again, for ever
  ],
}));
gb.setShades("grey");
gb.runFrame();
gb.runFrame();

for (let y = 0; y < 12; y++) {
  const line = gb.framebuffer.subarray(y * 160, (y + 1) * 160);
  console.log([...line].filter((_, x) => x % 2).map((dot) => (dot === 0xffffffff ? "." : "#")).join(""));
}
```

It prints the first twelve lines of the screen, every other dot:

```
###############...................#####################...................######
......#####################...................#####################.............
..................#####################...................#####################.
###########...................#####################...................##########
..#####################...................#####################.................
..............#####################...................#####################.....
#######...................#####################...................##############
###################...................#####################...................##
..........#####################...................#####################.........
###...................#####################...................##################
###############...................#####################...................######
......#####################...................#####################.............
```

The stripes show how long the loop takes: ten M-cycles (3 + 1 + 3 + 3), which
is 40 clocks. The PPU draws one dot per clock, so each stripe is about 40
dots wide. A line takes 456 clocks. That is not a multiple of the 80 that a
light and a dark stripe take together, so every line begins at another point
of the pattern.

The dark stripes are slightly wider. That isn't a mistake: when the first Game
Boy's palette is changed in the middle of a line, for one dot the old and the
new value are both on the wires, and a 1 in either makes it dark.

Things to try:

- Put a `NOP` (`0x00`) in front of the jump, which then has to go back one byte
  further (`0xf8`). The loop takes one M-cycle more, and each stripe gets four
  dots wider.
- Run it on a Color, with `"color"` as a second argument after `makeRom(...)`.
  Now dark and light stripes are equally wide. The Color switches cleanly.

## Copying sprites, and why HRAM exists

(`stepOamDma()` in [bus.ts](../src/cores/gameboy/bus.ts))

The table of sprites, OAM, can only be written in VBlank and HBlank, so games
prepare it in work RAM and have it copied: 160 bytes by *DMA*, one per M-cycle.

On the NES, the CPU is stopped during such a copy. Here it goes on, but the DMA
is using the bus, and on the first Game Boy, cartridge and work RAM are both on
that one. So the CPU can't even get its next instruction. The only memory it
can always use is 127 bytes inside the chip, *HRAM*. So every game copies a
small routine there when it starts. It begins the DMA and then waits in a loop
until the bus is free again.

What if a program ignores this? Then two chips drive the same wires, and what
the CPU reads is the byte that the DMA is just moving. The code does the same.
(On the Color, work RAM has a bus of its own, so there is less in the way.)

## The bug in the sprite table

([ppu/oam-bug.ts](../src/cores/gameboy/ppu/oam-bug.ts))

On the first Game Boy, the instruction `INC DE` can destroy sprites. It has
nothing to do with memory; it only adds 1 to a register. But the circuit that
counts sits right on the address wires, so the number appears there. If it
looks like an address in OAM while the PPU is searching it, OAM answers to both
at once, and two rows of the table get mixed.

It is worth reading as an example of a bug in silicon: small, reproducible,
and completely logical once you know the wiring.

## The sound

([apu/apu.ts](../src/cores/gameboy/apu/apu.ts),
[apu/channels.ts](../src/cores/gameboy/apu/channels.ts))

Four voices: two that beep, one that plays a wave of 32 samples which the
program provides, and one for noise. A program sets pitch and volume and
starts a voice, and the hardware does the rest: fade out, slide up or down,
stop after a while.

Every voice is a chain of counters. A fast one gives the pitch; when it reaches
zero, the voice moves on to the next piece of its wave. Slow ones change the
volume, or end the note. The slow ones get their beat from the counter behind DIV,
which is why writing to DIV disturbs music.

Each voice can be put on the left, the right, or both. The console's speaker
plays both together, so you only hear it with headphones.

## What the Color added

Everything so far applies to both consoles. This is what is new, and where:

| New | Where |
|---|---|
| **Double speed.** The CPU, the timer and OAM DMA run twice as fast, picture and sound don't. A program asks for it in KEY1 and executes STOP. | `tick()` and `stop()` in [bus.ts](../src/cores/gameboy/bus.ts) |
| **Colour palettes**, eight for the background and eight for sprites. They are in a memory that the CPU reaches only through two registers. | [ppu/palette.ts](../src/cores/gameboy/ppu/palette.ts) |
| **Attributes** for each place in a map: palette, mirroring, priority. They are in a second bank of video memory, at the same address as the tile's number. The fetcher reads both, and needs no extra time for it. | [ppu/pipeline.ts](../src/cores/gameboy/ppu/pipeline.ts) |
| **More work RAM**, seven banks of 4 KB that take turns at $D000. | `wramAddress()` in [bus.ts](../src/cores/gameboy/bus.ts) |
| **DMA to video memory**, all at once or 16 bytes in each HBlank. This one does stop the CPU. | `copyBlock()` in [bus.ts](../src/cores/gameboy/bus.ts) |
| **Another order of sprites.** Where two overlap, the first Game Boy shows the one further left. The Color shows the one that comes first in the table. | `placeObject()` in [ppu/pipeline.ts](../src/cores/gameboy/ppu/pipeline.ts) |
| **Fewer bugs.** No OAM bug, and starting the wave voice again no longer damages its samples. | [ppu/oam-bug.ts](../src/cores/gameboy/ppu/oam-bug.ts), [apu/channels.ts](../src/cores/gameboy/apu/channels.ts) |

An **old game** on a Color gets colours, too. The boot ROM recognizes some of
Nintendo's own games by their titles and picks a palette for each; all others
get a standard one
([old-game-colors.ts](../src/cores/gameboy/old-game-colors.ts)). After that, most
of what is new is locked away, and the console behaves like its predecessor.

## A frame in the life of a game

All of it together. Most games do something like this, 59.7 times a second:

1. The PPU finishes line 143 and requests the **VBlank interrupt**. The CPU
   wakes up from HALT and jumps to $0040.
2. The handler calls the routine in **HRAM**, which copies the sprites.
3. While there is still time, it copies new tiles and parts of the map to
   **video memory**, and sets the scrolling for the top of the picture. VBlank
   takes 1,140 M-cycles, and the DMA has used 160 of them.
4. It counts up a number in RAM, so that the main program knows, and returns.
5. The main program reads the **buttons**, moves everything, works out what
   comes next for the music, and prepares the sprites in work RAM. The PPU has
   long begun to draw the next picture.
6. At a certain line, a **STAT interrupt** may come, to change the scrolling
   for the rest of the screen.
7. When all is done, the program executes **HALT** and sleeps until step 1.

In the emulator, `GameBoy.runFrame()` executes instructions until the PPU has
finished a picture. Everything above happens by itself.

## Knowing that it's right

There are many test ROMs for the Game Boy, written by people who measured what
real ones do. They are a good way to learn as well: each asks one precise
question, and most come with their source code. The
[core's README](../src/cores/gameboy/README.md#what-it-passes) says how many pass.
Roughly from easy to hard:

- **SM83 vectors**: a thousand random cases for each opcode, with everything
  that happens on the bus. If one fails, you know exactly which instruction,
  and what is wrong with it.
- **blargg's ROMs** test one part of the console each, and print in plain text
  what they found.
- **Mooneye** looks at the timing of everything, and at the cartridges' chips.
- **The acid tests** draw a face if everything about tiles, window and sprites
  is right. If not, the README of the test says what each mistake in the face
  means.
- **Mealybug Tearoom** changes registers in the middle of a line, and has
  pictures of what comes out on real consoles.
- **GBMicrotest, AGE, SameSuite** and **Gambatte** ask about single clocks.

The best way to understand a piece of this machine is to break it. Change a
constant in [ppu/pipeline.ts](../src/cores/gameboy/ppu/pipeline.ts), run
`npx vitest run tests/gameboy-roms`, and see who complains.
