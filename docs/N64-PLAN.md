# N64 support — status and plan

## Status (2026-12-29): complete for the standard cartridge library

The second round of work (December 2026) finished the core and made it
fast. What there is now:

| Part | State |
|---|---|
| CPU | Interpreter and WebAssembly compiler. FPU exact to the last bit including exceptions; TLB, 64-bit addresses, user and supervisor mode. |
| RSP | Interpreter and compiler, complete. |
| RDP | Reference renderer and compiler, complete. Compared with angrylion's renderer: identical except for noise and one shift by a pixel (below). |
| VI | Antialiasing, dither and divot filters, gamma, interlacing, the black edge. |
| Boot | HLE of the PIF, all kinds of CIC; the 6105's challenge-response, and what its boot code leaves in memory. NTSC, PAL, MPAL. |
| Saves | 4 and 16 Kbit EEPROM, SRAM (also 96 KB), both kinds of FlashRAM, Controller Paks. By game code, changeable per game. |
| Controllers | Four, each with a Controller Pak or a Rumble Pak. |
| Sound | Stereo, at the game's own rate. |
| Host | A Web Worker, fast mode, `.tsm` movies for four players, GameShark codes. |

**Speed**, in milliseconds per frame (16.7 is full speed), measured with
Super Mario 64 in the castle grounds. "Slowest 5%" is what decides whether
it stutters:

| | Average | Slowest 5% | Target |
|---|---|---|---|
| Before (July 2026), title screen, M4 | 40-65 | | |
| Apple M4, node | 5.0 | 8 | 2.5 / 4 |
| Mid-range Android phone, before phase 7 | 10.0 | 26.4 | 10 / 15 |

Games differ. On the same M4, Ocarina of Time takes 2.9 (slowest 5%: 8.2),
Majora's Mask 4.6 (13.6) and Banjo-Tooie 7-10 (9-18), so Banjo-Tooie
probably needs fast mode on a phone.

The phone keeps up on average. Its slow frames are longer than one frame's
time, which the sound buffer has to bridge; the targets for the M4 were
guesses and turned out too strict for what the phone needs. No single
processor is the bottleneck any more: on the phone the RDP takes the most,
then the CPU, then the RSP.

**What is deliberately not exact**

- Time: a fixed cost per kind of instruction, no caches, no waiting for
  memory. DMA takes as long as on the console.
- The RDP's noise is a hash of the position, or movies would not replay.
- With two cycles per pixel, the RDP's alpha test looks at the next pixel's
  alpha. Here it is the same pixel's. In one scene of Banjo-Tooie that
  changes up to one pixel in 200.
- The VI's picture is shown at the resolution the game rendered at, not
  stretched to 640 dots, and is built once per field.
- In 32-bit kernel mode, loads and stores ignore the upper half of an
  address. The CPU would refuse one that isn't sign-extended.

**How it measures up.** nemu64-test (the successor of n64-systemtest) makes
4742 checks whose results were measured on consoles. All but 70 pass, with
compiled code and with the interpreters: 46 are about the caches, 7 about
repeat mode and the caches together, 17 about the upper half of addresses.
`tests/n64_systemtest.ts` has the list and fails if it changes. A second
version of the ROM also measures how long everything takes. Of that, 1215 of
1630 checks fail, which is the first point above.

**What is not verified**

- The boot code of the 6103 and 6106 chips may leave traces like the 6105's
  (`leftovers6105()` in `n64.ts`), which was compared with the real thing.
  No game with one of those was at hand.
- PAL and MPAL only by their timing and with made-up ROM headers, no real
  game.

**Where to look**: `src/cores/n64/n64.ts` is the way in.
[WEBASSEMBLY.md](WEBASSEMBLY.md) is about the compilers, `library.ts` lists
the games, `src/web/n64-server.ts` explains the worker.

---

# History

Everything from here on was written in July 2026 and is kept for the
reasoning behind the design. Its figures and open points are superseded by
the status above.

> **Status (2026-07-07):** N0-N1 complete. N0: `SystemId`/factory/host/
> video/input generalized, `src/cores/n64` skeleton, packed-analog pad
> words, GameShark parsing (`tests/n64.spec.ts`). N1: full VR4300
> interpreter (MIPS III, hi/lo-split 64-bit GPRs, COP0 + 32-entry TLB +
> Count/Compare timer, COP1 FPU with FR=0/1 register pairing), minimal
> bus (RDRAM, SP mem, VI beam counter), PIF-boot HLE (post-IPL3 GPR/
> Status/Cause.CE=3 state), VI scanout 16/32bpp with runtime resolution
> switch. Verified: no vr4300 SingleStepTests set exists — the net is
> krom's PeterLemon/N64 ROMs (`npm run download-n64-tests`, 159 images)
> scraped headlessly by verdict-column color scan; **91/91 CPU-suite
> tests green** (`tests/n64-cpu-roms.spec.ts`): every CPU/CP0/CP1
> family, LL/LLD/SC/SCD, COP0 Cause + timer IRQ, FPU compares pinned to
> IEEE truth tables. Bring-up journal: LLD must set LLAddr like LL;
> VI_CURRENT must sweep past half-line 512 (krom vsync waits poll
> ==0x200); hardware boots with Cause.CE=3. TIMINGNTSC ROMs excluded
> (cycle-exact, outside the game-accurate bar); n64-systemtest needs a
> Rust-nightly build — deferred (drop n64-systemtest.z64 into
> roms/n64-tests/ when built; ISViewer capture is already wired).
>
> **N2 complete (2026-07-07):** bus rewrite — MI interrupt fabric wired
> to CPU IP2 (mask set/clear bit pairs), VI interrupt scheduled by
> absolute beam cycle (ack via VI_CURRENT write), PI DMA (cart→RDRAM,
> instant + MI_PI, per the ordering-not-duration approximation), SI DMA
> + full PIF joybus (pads 0/1 with packed analog + absent-device flags,
> 4Kbit EEPROM read/write/id on channel 4, direct PIF-RAM control-byte
> trigger), AI two-slot DMA with DAC-rate-derived completion timing
> feeding a mono ring that drainSamples resamples to host rate,
> ISViewer debug-text capture, bus-owned savestates.
> `tests/n64-system.spec.ts`: 9/9 green incl. krom InterruptVI (counts
> 60 VI interrupts) and InputCPU (joybus-polled pad reflected on
> screen). Full matrix 1095 green.
>
> **N3 complete (2026-07-07):** RSP LLE (`src/cores/n64/rsp.ts`) —
> scalar core (4KB DMEM/IMEM wrap, no mult/div, PC-wrap + last-slot
> delay branches per krom IMEM test), SP DMA with count/skip strides,
> SP status/semaphore/signals from both CPU and MTC0 sides, DPC
> passthrough, and the full vector unit: 8-lane ops with 48-bit
> wrapping accumulators, saturation rules, VCO/VCC/VCE flag semantics
> (VCH/VCL/VCR verified), element broadcast selectors, VRCP/VRSQ
> reciprocal ROMs (generated, ares-matched), MFC2/MTC2/CFC2/CTC2, and
> all 22 load/store shuffles (LTV/STV transposes; "LWV" is a hardware
> hole that loads nothing — krom-pinned). Scheduling: bounded slices
> interleaved with the CPU via bus events (ordering-accurate).
> `tests/n64-rsp-roms.spec.ts`: 47/47 green (SORT + TransposeMatrix
> algorithm tests prove multi-op sequences). Excluded with rationale:
> six RESERVED-opcode ROMs pinning exotic accumulator behavior of
> garbage opcodes (we run them as VZERO, same as ares), DMAAlignment
> (N5), XBUS (needs RDP). Bring-up journal: VRND needs floor-division
> (not truncation) for negative accumulator shifts; FPUCompare ROMs
> render a 7x7 truth matrix whose counts derive from a 13/14/8/14
> unordered/less/equal/greater pair composition. Full matrix 1143
> green. Next: N4 RDP.
>
> **N4 complete (2026-07-07):** RDP LLE (`src/cores/n64/rdp/`) — DPC
> command consumption from RDRAM or DMEM (XBUS), all eight triangle
> types (edge walk + shade/texture/Z attribute stepping, perspective
> divide), fill/texture rectangles (fill/copy/1-cycle), TMEM with
> RGBA16/32, CI4/8 + quadricated TLUT, IA4/8/16, I4/8, the full
> two-cycle color combiner honoring the 1-cycle-uses-cycle-1-fields
> hardware quirk and the alpha-multiplier LOD_FRACTION mux, blender
> M1A source select + alpha-over (no coverage/AA — documented), 16-bit
> Z with Z_SOURCE_SEL prim depth for rectangles. Verified
> (`tests/n64-rdp-roms.spec.ts`): RDPTestCPU (DPC register semantics +
> rasterized rects), RSPXBUSRDP (RSP feeds RDP through DMEM, Z-tested
> blend rects), HelloWorldRDP 16/32bpp (TLUT text scenes asserted by
> color per row). Bring-up journal: blender only mixes with
> FORCE_BLEND (IMAGE_READ alone is AA coverage — treat opaque);
> texture-rect s/t are 10.5 with 5.10 deltas (accumulate in 10.10);
> CI4/CI8 format keys are (2<<2)|0 and (2<<2)|1. Full matrix 1146
> green.
>
> **N5/N6 (2026-07-07):** bring-up on the freely-downloadable corpus —
> N64NICCC (demoscene polygon streamer: thousands of shaded RDP
> triangles/frame) animates deterministically
> (`tests/n64-bringup.spec.ts`). Full parity suite green
> (`tests/n64-determinism.spec.ts`): fresh-run equivalence, savestate
> exact-future + byte-identical re-save, state into a fresh console,
> movie record/replay bit-identical INCLUDING the packed analog stick,
> .tsm round-trip of full 32-bit pad words. **Open:** the commercial
> boot ladder (SM64 → Mario Kart 64 → OoT) needs user-supplied ROMs in
> roms/n64/ — not downloadable. CIC variants beyond 6102, SRAM/Flash
> saves, and save-type detection also wait on real carts to test.
>
> **N7 (2026-07-07, partial):** bench probe added (`BENCH=1`, n64
> case). Numbers on this machine: NICCC ~10 fps ≈ 0.17x realtime;
> attribution: ~90% VR4300 interpreter (mostly the demo's vsync
> busy-wait at full interpreter cost), ~10% RDP rasterizer, RSP
> negligible. DataView RDRAM words + a KSEG-direct fetch fast path are
> in; the real escalations — Worker offload and the MIPS→JS block
> compiler with the interpreter as the determinism reference — remain
> open, as scoped. Per the approved plan, v1 ships "accurate,
> TAS-capable, slower than real-time".
>
> **N8 (2026-07-07):** docs updated — README N64 section,
> ARCHITECTURE.md multi-core note, PLUGINS.md 32-bit addressing.

Decision (2026-07-06): third core in this repo, same shape as the SNES
decision — `src/cores/n64` behind the existing `Machine` interface, so
TAS, savestates, cheats, plugins and the web shell come for free. Two
N64-specific decisions up front:

- **LLE, not HLE.** The RSP executes real microcode and the RDP is a
  software rasterizer. HLE (interpreting F3DEX display lists on the
  host, rendering via WebGL) is faster but per-ucode-hacky, breaks
  headless node tests, and can't be deterministic to the bit. LLE fits
  every rule this repo lives by (DOM-free core, determinism, tests
  that scrape memory/framebuffers) and doubles as the "written to be
  read" guide to how the RCP actually works. HLE is an explicit
  non-goal.
- **Accuracy bar is "game-accurate", not cycle-accurate.** Nobody has
  cycle-certified an N64 emulator the way nestest certifies a NES CPU;
  even ares approximates RDRAM timing. The bar, per layer:
  **exact and test-enforced** — CPU architectural state (every MIPS III
  instruction, exceptions, TLB, FPU incl. FCR31 quirks; n64-systemtest
  pins these), RSP architectural state (microcode depends on exact
  fixed-point/flag behavior), RDP pixel output for the implemented
  feature subset (krom ROM hashes), and determinism within our own
  model (same ROM + same inputs ⇒ bit-identical, always — TAS replay
  is exact on this emulator even where timing approximates).
  **approximate and documented at the site** — memory/DMA timing
  (fixed average access costs, coarse DMA durations; correct ordering,
  not exact cycle counts), CPU pipeline stalls, VI filtering.
  Practical consequence: games depending on architectural correctness
  (the overwhelming majority) work; games racing exact bus timing may
  drift from console behavior — the same tier as mainstream N64
  emulators, and the same kind of declared scope as the SNES scanline
  renderer.

## Scope

v1 targets the **standard-cartridge library**: no 64DD, no Transfer/
Rumble Pak peripherals beyond detection, NTSC first. Boot is HLE'd
past the PIF/IPL (CIC detected from the ROM, post-IPL3 register state
synthesized — universal emulator practice). Save types: EEPROM
(4k/16k), SRAM, FlashRAM. Expansion Pak (8MB RDRAM) supported from the
start — OoT runs in 4MB but much of the library wants 8.

Feature parity is the bar, same as SNES: savestates, determinism, TAS
with re-records (now including an analog stick), cheats (GameShark),
plugins, gamepads.

**Performance is the honest headline risk** (see Risks): a VR4300 at
93.75 MHz plus an LLE RSP plus a software RDP is roughly an order of
magnitude beyond the SNES core. The plan treats "runs correct but slow"
as a legitimate v1 milestone state, with a dedicated perf milestone
(Worker offload + a MIPS→JS block compiler) rather than a contingency
footnote.

## Milestones

| # | Deliverable | Verification |
|---|---|---|
| N0 | **Plumbing**: `SystemId` gains `"n64"`; factory sniffs .z64/.n64/.v64 magic (0x80371240 in all three byte orders, normalized to big-endian at load); `Machine` gains per-frame-queryable output resolution + nominal fps (VI modes change size at runtime; host re-`configure()`s video on change and drops the hard-coded `NTSC_FPS` fallback); N64 pad tables incl. packed analog | existing NES+SNES test matrix stays green |
| N1 | **VR4300 CPU**: full MIPS III interpreter — 64-bit GPRs as hi/lo `Uint32Array` pairs (no BigInt in hot paths), loads/stores, branches + delay slots, MULT/DIV, COP0 (exceptions, interrupts, Count/Compare, 32-entry TLB), COP1 FPU (single/double via `Math.fround`/`Float64Array`, FCR31 rounding + cause/flag bits, unimplemented-op quirks) | JSON vector suite if one exists for vr4300 (check SingleStepTests org at impl time); otherwise Dillonb `n64-tests` + the CPU/exception/TLB sections of `n64-systemtest`, scraped headlessly via ISViewer |
| N2 | **System bus**: KSEG0/1 + TLB-mapped access, 4/8MB RDRAM, MI interrupt fabric, PI (cart DMA), SI (PIF RAM, joybus protocol: pads with analog, EEPROM, pak detect), AI (DMA + programmable sample rate), VI (registers, per-line timing, vblank IRQ, 16/32bpp scanout to the framebuffer), RI stubs; HLE PIF boot with CIC detect | `n64-systemtest` MI/SI/PI/VI/TLB sections pass; a libdragon homebrew boots to its first frame |
| N3 | **RSP (LLE)**: scalar unit (R4000-minus-multiply subset), vector unit — 32×128-bit registers, 48-bit accumulator lanes, VCO/VCC/VCE flags, the full VMULF…VNXOR opcode space — DMEM/IMEM, SP DMA + status/semaphore, task interrupts | PeterLemon/N64 RSP ROMs render PASS tables; audio-ucode output sample hashes match a captured-good baseline |
| N4 | **RDP (LLE software rasterizer)**: command decode from XBUS/RDRAM, edge-walked triangles with shade/texture/Z coefficients, TMEM + texture formats (RGBA16/32, CI4/8, IA, I), color combiner, blender, Z-buffer, fill/copy modes, sync interrupts; coverage/AA reduced-precision at first | PeterLemon/N64 RDP feature ROMs by framebuffer hash against captured baselines (angrylion as the off-line reference) |
| N5 | **Bring-up**: save-type detection (game-code table + heuristic), boot ladder libdragon demo → Super Mario 64 → Mario Kart 64 → Zelda OoT | games playable end-to-end |
| N6 | **Feature parity**: savestates (RDRAM dominates — ~5-9MB), determinism specs, TAS (movie words carry 16 buttons + signed X/Y stick), GameShark cheat dialect (80/81 writes, D0/D1 conditionals as freeze-style), plugin `peek` over the 32-bit physical map, input defaults + remap incl. keyboard-as-full-tilt and gamepad analog passthrough | determinism/movie/cheat specs green for N64; manual game pass |
| N7 | **Performance**: N64 bench probe; move `runFrame()` into a Worker (framebuffer/audio via SharedArrayBuffer, `peek`/plugin traffic via a command port — the Machine contract grows an async-host mode); MIPS→JS basic-block compiler with the interpreter kept as the deterministic reference and fallback | bench ×realtime numbers; determinism spec passes interpreter-vs-compiled |
| N8 | Docs: N64 section in ARCHITECTURE.md, README, PLUGINS.md address-space notes | docs match code |

N1–N4 are strictly ordered only where they must be (bus before RSP/RDP
DMA); CPU vectors and RSP work can proceed in parallel once N0 lands.

## Test strategy

- **CPU**: no TomHarte-grade vr4300 vector set is confirmed to exist —
  verify at N1 start. Primary net regardless: **n64-systemtest**
  (lemmy-64) — thousands of self-checking cases for exceptions, TLB,
  COP0/COP1 edge cases, reporting over ISViewer (a memory-mapped debug
  channel — trivially scraped headlessly, our blargg-equivalent), plus
  Dillonb's `n64-tests`. If vectors are needed, generate them from ares
  and check the generator into `scripts/`.
- **RSP/RDP**: PeterLemon/N64 feature ROMs (krom) — per-instruction
  RSP tests and per-feature RDP tests that render golden-value tables;
  compared by framebuffer hash like the PeterLemon SNES suite.
- **System**: n64-systemtest again (MI/SI/PI/VI/DMA sections).
- **Determinism/TAS/savestate**: same spec patterns as
  `tests/snes-determinism.spec.ts`, run against the N64 core.
- **Downloads**: `scripts/download-n64-tests.sh` (npm run
  `download-n64-tests`) fetching krom ROMs + n64-systemtest release +
  Dillonb tests into `roms/n64-tests/`, idempotent + parallel like the
  existing scripts; all gitignored.

## Architecture notes

- **Timing atom**: the CPU cycle, as always — but N64 v1 uses
  *approximate* memory timing (fixed RDRAM/ROM access costs, coarse
  DMA duration) rather than the NES's exact 1-access-1-cycle truth.
  RCP runs on its own 62.5MHz clock, caught up from the CPU via the
  same sync-closure pattern the SNES uses for the APU
  (`src/cores/snes/snes.ts` constructor). Documented at the site.
- **64-bit without BigInt**: GPRs live in paired `Uint32Array`s
  (hi/lo). The overwhelmingly common 32-bit ops touch only `lo` +
  sign-extend into `hi`; true 64-bit ops (DADD, DSLL, 64-bit
  loads/stores) compose the halves manually. BigInt only in cold paths
  (disassembler, statusText).
- **FPU**: JS numbers *are* IEEE-754 doubles, so double ops are nearly
  free; singles need `Math.fround` discipline. N64 FCR31 quirks
  (unimplemented-operation on denormals, cause-bit accumulation) are
  where emulators historically get caught — n64-systemtest covers them.
- **VI as the frame atom**: `runFrame()` = one VI frame (vblank to
  vblank). VI decides output size per-frame (256/320/640 wide,
  240/480 tall); this is why N0 makes resolution queryable rather than
  fixed. VI filtering (AA/divot) starts as plain scanout.
- **RDP hidden bits**: real hardware keeps 9-bit RDRAM (coverage in
  the 9th bit). Model as a parallel `Uint8Array` shadow over the
  framebuffer region — needed for correct AA/blender behavior later,
  cheap to carry from the start.
- **Input**: `setButtons` packs 14 buttons + signed 8-bit stick X/Y
  into one ≤30-bit number (the interface and the movie store are
  already plain numbers ≥16 bits wide). `buttonTable()` exposes the
  button bits; stick bytes documented in the pad module.
- **Savestates**: `STATE_VERSION` bump; N64 states are multi-MB
  (RDRAM + TMEM + RSP mem + framebuffer shadow). Fine for the existing
  envelope format — slot UI just gets bigger blobs.
- **Cheats**: shared engine, new GameShark parser (`80XXXXXX YYYY`
  writes as RAM freezes, `D0` conditionals evaluated per-frame).
- **Plugins**: same API; `mem.read` takes 32-bit addresses
  (KSEG0-style `0x80xxxxxx` accepted and masked to physical).
  `gfxView()` returns null in v1 (N64 has no CGRAM/VRAM analog worth
  faking; a TMEM view can come later if a tracker wants it).

## Risks

- **Performance (the big one)**: this is ~10× SNES, and real-time in
  an interpreter on the main thread is *not expected*. Mitigations in
  order: typed-array discipline (free), Worker offload (keeps UI
  responsive regardless of core speed), block compiler emitting JS
  functions per MIPS basic block (the historically proven JS path to
  N64 speed). If after N7 SM64 still isn't real-time on a desktop, v1
  ships as "accurate, TAS-capable, slower than real-time" — the
  headless/TAS/test value doesn't depend on 60fps.
- **RDP correctness scope**: a full angrylion-exact RDP is a
  multi-year artifact. v1 targets the feature subset the boot-ladder
  games exercise, certified by krom ROM hashes; exotic blender/AA
  paths land incrementally. Accept "compatible, not certified" like
  the SNES PPU decision.
- **No vector suite for the CPU**: unlike 65816/SPC700 we may not get
  cycle-by-cycle JSON vectors. n64-systemtest is state-of-the-art but
  coarser; budget extra debugging time in N1/N2 and lean on ares
  trace-diffing when a game diverges.
- **Analog input through digital-first plumbing**: the input/movie
  path assumes button bitmasks. Packing the stick into the word keeps
  every shared layer untouched, but UI remap and gamepad calibration
  need real design in N6, not an afterthought.
