# N64 core

English | [日本語](README.ja.md)

An N64 emulated at the level of its chips, for the standard cartridge library.
It is fast enough for a phone because all three processors are translated to
WebAssembly while the game runs.

## Two decisions behind it

### LLE, not HLE

Many N64 emulators recognize the graphics program a game uses and replace it
with calls to the graphics card (high-level emulation). That is fast, but
needs special cases for individual games, and the picture depends on the
graphics card.

This core does what the console does (low-level emulation). The RSP runs the
game's own microcode, and the RDP draws triangles in software, pixel by pixel.
So there are no per-game hacks, everything can be tested without a browser,
and a movie plays back bit for bit on any machine.

### Game-accurate, not cycle-accurate

What is **exact**, and enforced by tests:

- what every CPU instruction does, including exceptions, the TLB and the FPU
  to the last bit;
- the RSP;
- the RDP's pixels, except for the points listed below;
- that the same ROM and input always give the same result, whether code is
  interpreted or compiled.

What is **approximate**:

- Each kind of CPU instruction has a fixed cost. There are no caches, and no
  waiting for memory. DMA takes about as long as on the console.

Games need the first list to be right. Hardly any depends on the second, and
test ROMs that measure exact cycle counts are left out for that reason.

## Where things are

| File | What it is |
|---|---|
| [n64.ts](n64.ts) | The console: connects the chips, does what the boot code would, runs frames. **Start here.** |
| [bus.ts](bus.ts) | Memory map, registers, DMA, and the event loop that decides what happens when |
| [memory.ts](memory.ts) | All memory in one block that compiled code can reach |
| [cpu/](cpu/) | The VR4300: interpreter, FPU, and the rule for where blocks of code end |
| [rsp.ts](rsp.ts) | The vector processor for 3D and sound: interpreter |
| [rdp/](rdp/) | The rasterizer: a reference renderer, written to be read |
| [vi.ts](vi.ts), [ai.ts](ai.ts) | Picture and sound output |
| [pif.ts](pif.ts) | Controllers, Controller Pak, Rumble Pak, EEPROM, the security chip's challenge |
| [cart.ts](cart.ts), [library.ts](library.ts) | ROM, SRAM and FlashRAM, and the list of which game has what |
| [times.ts](times.ts) | How long each processor takes, for the performance monitor |
| [jit/](jit/) | The compilers. [docs/WEBASSEMBLY.md](../../../docs/WEBASSEMBLY.md) explains them. |

In the browser the core runs on a thread of its own:
[n64-server.ts](../../web/n64-server.ts) and
[remote-n64.ts](../../web/remote-n64.ts). Adding `?threads=off` to the address
runs it on the page instead, which helps when looking for bugs.

## What it covers

- **CPU**: all of MIPS III, 64-bit addresses, user and supervisor mode.
- **Picture**: antialiasing, all texture formats, mipmaps, depth, the blender,
  and the video chip's filters. NTSC, PAL and MPAL.
- **Cartridges**: every kind of security chip. EEPROM, SRAM and FlashRAM,
  chosen from a list of games and changeable in the settings.
- **Controllers**: four, each with a Controller Pak or a Rumble Pak. 8 MB of
  RAM, as if the Expansion Pak were always there.
- **Fast mode**, optional: leaves out pictures when a device can't keep up.
  Off by default, as the default is to be exact.

## What it passes

All of this runs with `npm test`, after `npm run download-n64-tests`.

| Suite | Result |
|---|---|
| PeterLemon's CPU test ROMs | 91/91 |
| PeterLemon's RSP test ROMs | 47/47 |
| [nemu64-test](https://github.com/thelemmy/nemu64-test), whose expected results were measured on consoles | 4,672 of 4,742 checks |
| PeterLemon's RDP demos | same memory contents as when they were last compared with angrylion's renderer |
| Compiled code against the interpreters | identical, on test ROMs and random programs |

The 70 checks that fail are listed in
[tests/n64_systemtest.ts](../../../tests/n64_systemtest.ts), and the test fails
if that list changes. 46 are about caches, 7 about caches together with repeat
mode, and 17 about the upper half of addresses.

Super Mario 64, Ocarina of Time, Majora's Mask and Banjo-Tooie have been
played from switching on into the game.

## Speed

Milliseconds per frame, where 16.7 is full speed. Measured in December 2026.
The slowest 5% decide whether a game stutters.

| | Average | Slowest 5% |
|---|---|---|
| Super Mario 64, castle grounds, Apple M4 | 5.0 | 8 |
| The same on a mid-range Android phone | 10.0 | 26.4 |
| Ocarina of Time, Apple M4 | 2.9 | 8.2 |
| Majora's Mask, Apple M4 | 4.6 | 13.6 |
| Banjo-Tooie, Apple M4 | 7-10 | 9-18 |

The phone keeps up on average, and the sound buffer covers its slow frames.
Banjo-Tooie probably needs fast mode there.

## What is deliberately different

- The RDP's noise is computed from the position on the screen. Real noise
  would make movies impossible to replay.
- When the RDP takes two cycles per pixel, its alpha test looks at the next
  pixel's alpha. Here it is the same pixel's. In one scene of Banjo-Tooie that
  changes up to one pixel in 200.
- The picture has the resolution the game rendered at. A console stretches it
  to 640 dots.
- With 32-bit addresses, loads and stores ignore the upper half of an address.
  The real CPU would refuse one that isn't sign-extended.

## What is missing or untested

- The Transfer Pak and the 64DD.
- PAL and MPAL were only tested with made-up ROM headers, not with a game.
- The boot code of a cartridge leaves traces in memory, and some games rely on
  them. Those of the 6105 security chip were compared with what its real boot
  code leaves. The 6103 and 6106 may leave some, too; no game with one of those
  was at hand.
