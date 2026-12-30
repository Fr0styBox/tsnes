# How the Game Boy Advance works: one frame through its emulator

English | [日本語](GBA.ja.md)

This document follows a game through one frame, a sixtieth of a second, and stops at
each piece of hardware that has something to do. Each section names the file that
implements it. The files explain the details in their comments.

The terms are those of [GBATEK](https://problemkaputt.de/gbatek.htm), the reference that
everybody uses. For the processor, ARM's data sheet for the ARM7TDMI is worth reading.

## The console in short

The Game Boy Advance (2001) is a 32-bit computer without an operating system. Nearly all
of it is on one chip: the processor, the picture, the sound, and 32 KB of fast memory. Its
clock makes 2^24 (16,777,216) cycles per second.

A game doesn't call functions to draw or to play a sound. It writes numbers to certain
addresses, and the hardware behind them reacts ([io.ts](../src/cores/gba/io.ts) lists them).
Four things run at the same time: the processor, the picture chip, the sound, and DMA,
which copies memory. The art of programming this console is to give each of them the right
work at the right moment.

## The rule for time: the bus knows

Where something is in memory decides how fast it is:

| Address | What | Width | Cycles |
|---|---|---|---|
| `03000000` | fast RAM, 32 KB | 32 bits | 1 |
| `02000000` | large RAM, 256 KB | 16 bits | 3 for each half |
| `06000000` | video memory, 96 KB | 16 bits | 1 for each half |
| `08000000` | cartridge | 16 bits | usually 4 for the first half, 2 for those that follow |

Take an ARM instruction, which has 32 bits. From fast RAM it is there in one cycle. From
the cartridge it comes in two halves, and takes four, even if the one before it was its
neighbor. That is why the processor has a second instruction set, Thumb, with 16 bits per
instruction, and why games copy their most important routines to fast RAM before using them.

This gives the core its most important rule:

> The processor counts nothing. It makes the same accesses to memory as the real one, in
> the same order. The bus knows what each of them costs, lets that much time pass, and only
> then hands over the value.

It is implemented in [bus.ts](../src/cores/gba/bus.ts), and the place to begin reading.

While time passes, the rest of the console has to move on. The NES core does that dot by
dot. Here, there would be too much to do: 280,896 cycles for each frame. But most things
that happen can be foreseen. So each part of the hardware has an alarm clock for the next
moment at which something happens that others can notice
([events.ts](../src/cores/gba/events.ts)). As long as none of them rings, letting time pass
costs one addition and one comparison.

## 1. The picture is finished: an interrupt

Our frame begins when the picture chip has drawn the last of its 160 lines. For the next 68
lines, 83,776 cycles, it draws nothing. This pause, V-blank, is when a game can change what
is on the screen without anybody seeing it half done.

The game has probably been asleep. To wake it up, the picture chip
([ppu.ts](../src/cores/gba/ppu/ppu.ts)) sends a request to the interrupt controller
([irq.ts](../src/cores/gba/irq.ts)), which passes it on if the game has asked for this kind.
Three cycles later, the processor notices.

What it does then is always the same. It switches to another mode, which has a stack pointer
of its own, remembers where it was, and jumps to address `18h`. That is in the BIOS, 16 KB of
ROM inside the console. The code there ([program.ts](../src/cores/gba/bios/program.ts)) saves
a few registers, and jumps to the address that the game has left at `03007FFC`. Now the
game's own handler is running.

## 2. Changing the screen: DMA

The handler has little time and much to copy: new positions for the sprites, new tiles, new
colors. A loop on the processor would spend most of its time fetching its own instructions.
So it leaves that to one of four DMA channels ([dma.ts](../src/cores/gba/dma.ts)). These only
read and write, and nothing else. There is only one bus, however, so the processor stands
still in the meantime.

All 128 sprites have 1 KB. DMA copies that from fast RAM in 512 cycles, plus two at the
beginning.

## 3. The game thinks: the processor

Then the game reads the buttons ([keypad.ts](../src/cores/gba/keypad.ts)), moves its
characters, and prepares the next picture. All of that is the work of the ARM7TDMI
([arm7tdmi.ts](../src/cores/gba/cpu/arm7tdmi.ts)).

It works on three instructions at once: one is executed, the next is decoded, and the one
after that is fetched. You can see that from the outside. A program that asks for its own
address (R15) gets one that is two instructions ahead. And a program that overwrites the
instruction right behind the current one still executes the old one, because that has been
fetched already. The core has this pipeline, too, so nothing of this needs special treatment.

The tables of instructions in [arm.ts](../src/cores/gba/cpu/arm.ts) and
[thumb.ts](../src/cores/gba/cpu/thumb.ts) have the bit patterns as the manual prints them.
Have it next to you when you read them.

Most of this code is in the cartridge, which is slow. But the processor doesn't need the
cartridge in every cycle, and when it doesn't, the console reads ahead: the prefetch buffer
([prefetch.ts](../src/cores/gba/prefetch.ts)) collects up to eight halves of instructions,
which are then there at once. How this works together with jumps, DMA and data from the
cartridge is among the most intricate things in this console, and 18 test ROMs are about
nothing else.

## 4. The picture: a line every 1232 cycles

After V-blank, the picture chip begins with the first line. A pixel takes four cycles. A
line has 240 of them, and a pause as long as 68 more.

**Backgrounds** ([background.ts](../src/cores/gba/ppu/background.ts)). A picture is put
together from tiles of 8x8 pixels. A map says which tile goes where. There can be four of
these backgrounds. Two can also be rotated and scaled: then the chip calculates for each
pixel which point of the background it shows. This is how the ground in racing games is made.

**Sprites** ([sprites.ts](../src/cores/gba/ppu/sprites.ts)). For these, the chip has to go
through a list of 128 and see which are on this line. That takes time, so it does it one line
ahead. If it isn't finished when the line begins, the last sprites are missing.

**Putting it together** ([compose.ts](../src/cores/gba/ppu/compose.ts)). For each pixel, the
chip looks for the first layer that isn't transparent there, and can mix it with the one
behind it: for glass, for shadows, or to fade to black. Windows can limit all of this to a part
of the screen.

The chip reads all of its data from a memory that the processor uses, too. Who gets it in
which cycle follows a fixed rhythm, which background.ts shows as a table. If both want it at
the same time, the processor waits.

### Drawing late, with the same result

Drawing every pixel in the very cycle in which the console does would be slow. And it isn't
necessary: nobody can tell when a pixel was drawn, unless something it depends on has changed
in between. So the core draws nothing at first. Only when the program is about to change a
register or the video memory, and at the end of a line, does it draw everything that was due
until then. If a game changes the scrolling in the middle of a line, the change appears at the
right pixel, and a game that leaves a line alone has it drawn in one go.

[gba-picture.spec.ts](../tests/gba-picture.spec.ts) proves that this makes no difference: it
gives two consoles the same random scenes, but one of them has to draw after every
instruction.

## 5. Between two lines: H-blank

In the pause after each line, a game can change something for the next one. If the
backgrounds are moved a little for each line, there are waves. If the angle changes, a floor
reaches to the horizon. A DMA channel can do this by itself. It waits for the pause, copies
the next numbers from a table into the registers, and waits again. The processor needn't
know.

## 6. Meanwhile: the sound

The sound can't wait for anybody. If a sample is late, one can hear it. So three parts work
together, without the processor ([fifo.ts](../src/cores/gba/apu/fifo.ts)):

- A **timer** ([timers.ts](../src/cores/gba/timers.ts)) overflows at a fixed rate, for example
  13,379 times a second. Each time, the next sample is played.
- A **buffer** holds 32 of them.
- When it is half empty, **DMA** gets 16 more from memory.

What is played there, the game has mixed itself, once per frame, from recordings of
instruments. In addition, there are four simple voices, which the Game Boy already had
([channels.ts](../src/cores/gba/apu/channels.ts)). They make their waves themselves, and need
nothing but a pitch and a volume.

The mixer ([apu.ts](../src/cores/gba/apu/apu.ts)) looks at the sum 32,768 times a second. What
happens in between is lost. That is part of how this console sounds, so it is imitated.

As with the picture, the core computes the sound only when something changes.

## 7. Done early: sleeping

A game is often done before the next V-blank. It could wait in a loop, but this is a console
with two AA batteries. So it calls the BIOS, with the instruction SWI
([bios.ts](../src/cores/gba/bios/bios.ts)), and that stops the processor until an interrupt
arrives. For the emulator this is a gift: with nothing to execute, it can go from one alarm
clock to the next.

Not every game is so considerate. Many do wait in a loop, and look at a variable until the
interrupt handler has changed it. That would be the most expensive way of doing nothing. But
if one pass through the loop has changed nothing at all, neither will the next, until an alarm
rings. So those passes can be skipped as well, without a difference of even one cycle
([waiting.ts](../src/cores/gba/waiting.ts)).

And with the next V-blank, everything begins again.

## The BIOS, written anew

The BIOS has about 40 functions: dividing (the processor can't), square roots, unpacking
data, calculating rotations, sleeping. The original belongs to Nintendo. So the core has its
own, in TypeScript. That is less simple than it sounds:

- On the console, an interrupt can come in the middle of a function. If a function here did
  all of its work at once, the music would stutter during each long one. So they work in
  small steps, and keep their progress only in the processor's registers, as the original
  does.
- They have to take as long as the original, because some programs measure that.
- Some games rely on what the BIOS leaves behind, in memory or on the data lines.

## Saves, and how a game finds them

There are several kinds of memory for saves, and each is a small lesson of its own:

- [sram.ts](../src/cores/gba/cart/sram.ts): plain memory with a battery.
- [flash.ts](../src/cores/gba/cart/flash.ts): needs no battery, but can only be erased in
  large pieces, and wants to hear a secret knock first.
- [eeprom.ts](../src/cores/gba/cart/eeprom.ts): a chip with eight pins. Everything goes over
  a single line, bit by bit.
- [rtc.ts](../src/cores/gba/cart/rtc.ts): not a memory but a clock, which some games have in
  addition.

The ROM doesn't say which of them it has. But Nintendo's library for each of them left its
name in the ROM, and [cart.ts](../src/cores/gba/cart/cart.ts) looks for that.

## How we know it is right

Others have written programs that check a console from within, and have run them on real
ones. The core's [README](../src/cores/gba/README.md) lists the results, and what is still
missing. There are three kinds:

- **Test vectors** for the processor: more than two million cases with the state before and
  after a single instruction.
- **Test ROMs** that measure. They start a timer, do something, stop it, and compare the
  number with that of a real console. Most of what is known about time comes from them.
- **Pictures**, for what can only be seen.

A good way to get to know the console is to break it. Change one number, run
`npx vitest run tests/gba`, and see who complains:

| Change | What happens |
|---|---|
| In [irq.ts](../src/cores/gba/irq.ts), `DELAY` from 3 to 2 | Interrupts come one cycle too early. 13 tests fail, among them many that seem to be about something else. |
| In [ppu.ts](../src/cores/gba/ppu/ppu.ts), `HBLANK` from 1007 to 960 | The pause begins right after the last pixel, as one would expect. Real consoles disagree: 10 tests fail. |
| In [multiplier.ts](../src/cores/gba/cpu/multiplier.ts), `return 1` to `return 2` | Multiplying by a small number is no longer faster. Only mGBA's timing tests notice. |
| In [dma.ts](../src/cores/gba/dma.ts), `SOUND_DELAY` from 1 to 3 | The samples for the sound arrive two cycles later. One group of tests was made for exactly this. |

The numbers in the code have comments that name the test behind them. The tests' sources are
next to the ROMs, in `roms/gba-tests/`, once you have run `npm run download-gba-tests`.
