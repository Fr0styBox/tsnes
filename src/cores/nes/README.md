# NES core

English | [日本語](README.ja.md)

A cycle-accurate model of the American and Japanese NES (NTSC, RP2A03G and
RP2C02G). Each memory access by the CPU takes one CPU cycle, and within it the
PPU advances three dots and the APU one cycle. The chips always move together
like this, so there is no scheduler, and no chip ever has to catch up with
another.

[docs/ARCHITECTURE.md](../../../docs/ARCHITECTURE.md) is a guided tour of this
core. This page is the overview.

## Where things are

| File | What it is |
|---|---|
| [nes.ts](nes.ts) | The console: connects the chips, runs frames, saves states |
| [bus.ts](bus.ts) | Memory map, timing, open bus, both kinds of DMA. **Start here.** |
| [cpu/cpu.ts](cpu/cpu.ts) | The 6502: all 256 opcodes, unofficial ones included, and interrupts |
| [cpu/trace.ts](cpu/trace.ts) | Logs in Nintendulator's format, for comparing with nestest |
| [ppu/ppu.ts](ppu/ppu.ts) | The picture, dot by dot |
| [apu/](apu/) | Five sound channels, frame counter, mixer |
| [cart/](cart/) | The iNES format, and one file per mapper |
| [cheats.ts](cheats.ts) | Game Genie and raw codes |

## Cartridges

| Mapper | Board | Known from |
|---|---|---|
| 0 | NROM | Super Mario Bros., Donkey Kong |
| 1 | MMC1 | Zelda, Metroid |
| 2 | UxROM | Mega Man, Castlevania |
| 3 | CNROM | Gradius |
| 4 | MMC3 | Super Mario Bros. 3 |
| 7 | AxROM | Battletoads |

That is roughly 85-90% of the licensed library.

## What it passes

All of this runs with `npm test`, after `npm run download-roms`.

| Suite | Result |
|---|---|
| [AccuracyCoin](https://github.com/100thCoin/AccuracyCoin) | 147/147 |
| nestest, compared with the golden log including cycle and PPU columns | 8,991/8,991 lines |
| instr_test-v5 | 16/16, and both combined ROMs |
| instr_timing, instr_misc | 2/2, 4/4 |
| branch_timing_tests, cpu_timing_test6 | 3/3, 1/1 |
| cpu_interrupts_v2 | 5/5 |
| cpu_dummy_reads, cpu_dummy_writes, cpu_exec_space | 1/1, 2/2, 2/2 |
| cpu_reset, apu_reset | 2/2, 6/6 |
| ppu_vbl_nmi, vbl_nmi_timing | 10/10, 7/7 |
| sprite_hit_tests, sprite_overflow_tests | 11/11, 5/5 |
| oam_read, oam_stress, ppu_open_bus, ppu_read_buffer | 1/1 each |
| blargg_ppu_tests | 5/5 |
| apu_test | 8/8 |
| mmc3_test | 5/5 (the sixth is for the MMC6, a different chip) |

Further tests check that two runs are identical, that a savestate leads to
exactly the same future, and that movies replay bit for bit.

Some timing constants were found by trying values against these ROMs, and
several only work together. The comments beside them name the ROM. Don't
change one without running all of the suites again.

## What is missing

- PAL and Dendy consoles.
- Other mappers, among them the MMC5 and the Japanese boards with extra sound
  channels, and the Famicom Disk System.
- Zapper, four-player adapters and other accessories.
