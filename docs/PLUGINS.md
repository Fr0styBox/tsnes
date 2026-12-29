# tsnes plugins

Plugins are user-supplied JavaScript that runs alongside the emulator:
memory watchers, randomizer auto-trackers, TAS bots, practice tools.
Each plugin gets a panel in a column beside the screen and a small,
stable API into the running console.

**Trust model:** plugins execute as ordinary page JavaScript with full
page privileges — the same deal as Lua scripts in desktop emulators.
Load only code you trust.

## Anatomy

A plugin is an ES module whose default export is an object:

```js
export default {
  name: "My Tracker",            // required, also the storage namespace
  description: "what it does",   // optional tooltip

  onLoad(api)    {},  // activated: build your panel here
  onRomLoad(api) {},  // a ROM was (re)loaded (also fires on activate if one is running)
  onFrame(api)   {},  // after EVERY emulated frame (~60/s; more in fast-forward)
  onUnload(api)  {},  // disabled or removed: tidy up
};
```

Load it via **Plugins → Load .js…** (or click an example). Plugins
persist in IndexedDB and reload with the page (the bundled examples are
re-read from `public/plugins/`, so they stay current); a thrown exception
disables the plugin and shows the error on its card — the emulator
keeps running.

## The API (v1)

### Emulator state
```js
api.frame()      // frames since power-on
api.romName(); api.romHash(); api.isPaused()
```

### Memory — reads never disturb emulation
```js
api.mem.read(0x075A)          // side-effect-free CPU bus peek
api.mem.read16(addr)          // little-endian word
api.mem.readRange(addr, len)  // Uint8Array
api.mem.write(addr, value)    // RAM / battery SRAM only
```
Addresses are whatever the system's CPU sees: 16-bit on NES, 24-bit on
SNES (`0x7E0010` is WRAM, `0x7EF340` is ALTTP's save mirror), 32-bit on
N64 — KSEG0/KSEG1 virtual addresses straight off a GameShark list
(`0x8033B21E`) are accepted and mapped to RDRAM. The Game Boy has 16 bits.
The Color has more RAM than fits, in banks, so you may put the number of a bank
in front: `0x3D123` is `$D123` in bank 3 of work RAM, and `0x18000` is the
beginning of the second bank of video memory. A plain `0xD123` is what the game
sees at the moment.

Reads use the same peek path as the debugger: polling $2002 from a plugin
will never clear a vblank flag, reading $4016 won't clock the controller.
Writes are confined to work RAM and cartridge save RAM (NES: $0000-$1FFF and
$6000-$7FFF; SNES: WRAM and SRAM; N64: RDRAM; Game Boy: work RAM, HRAM and the
cartridge's RAM). Registers and ROM are deliberately untouchable from here;
use cheats for patches.

**On the N64**, which runs on a thread of its own, the console stands still
while your `onFrame` runs, and reads are as immediate as anywhere. Changes
(`mem.write`, `cheats`, `emu.reset`, `state.load`) are made just before the
next frame. So after `state.load(h)`, look at RAM in the next `onFrame`, not
right away. Hardware registers read as 0.

### Input — drive the game
```js
api.input.get(0)                          // current pad byte
api.input.setNext(0, B.Right | B.A)       // one-shot: applies to the NEXT frame
const B = api.input.BUTTON                // A,B,Select,Start,Up,Down,Left,Right bits
```
`setNext` is consumed once; re-assert it every `onFrame` to hold. The first
argument is the player, counted from 0: two of them, four on the N64, or one on
the Game Boy. On the N64, pad words have the analog stick in the upper half, as
signed bytes (x in bits 16-23, y in 24-31, up is positive, about 84 is full
tilt).
Overrides are applied **before movie recording**, so a bot driving the
game while you record produces a legitimate .fm2.

### Graphics — the game's own tiles (SNES)
```js
api.gfx.available           // true on SNES with a ROM, false otherwise
api.gfx.vram(0x7000)        // a VRAM word (two bitplane bytes)
api.gfx.cgram(index)        // a CGRAM palette entry (BGR555)
```
Read-only views into the PPU's live VRAM and CGRAM. Because the game
decompresses its own tiles into VRAM, a tracker can render the game's
real art — see the icon recipe below. `available` is false on the
other consoles, so guard on it and fall back to text. On the Game Boy,
`api.mem.read` reaches video memory anyway, from `$8000` to `$9FFF`.

### TAS
```js
api.tas.mode()        // "idle" | "recording" | "playing"
api.tas.movieFrame(); api.tas.movieLength(); api.tas.rerecords()
api.tas.record()      // start recording from power-on
api.tas.stop()
api.tas.playFm2(text); api.tas.exportFm2()
```

### Savestates — instant, in-memory, movie-aware
```js
const h = api.state.save();   // snapshot + movie position
api.state.load(h);            // restore; during recording this is a re-record
```
This is the TAS-search primitive: save, try inputs for N frames,
measure RAM, load, repeat — the movie stays consistent throughout.

### Cheats
```js
const i = api.cheats.add("GOSSIP", "label");   // Game Genie or "AAAA:VV" / "AAAA?CC:VV"
api.cheats.add("D0339EA8 0020 8133B176 4240"); // N64: GameShark, one code or several
api.cheats.add("0109A2C0");                    // Game Boy: GameShark, or Game Genie "ABC-DEF-GHI"
api.cheats.toggle(i, false); api.cheats.removeAt(i); api.cheats.list()
```

### Emulator control
```js
api.emu.pause(); api.emu.resume(); api.emu.frameAdvance()
api.emu.setSpeed(8); api.emu.reset()
```

### Panel UI
```js
api.ui.panel                          // your own DOM element — do anything
api.ui.el("div", {className: "plugin-kv"}, "text")   // tiny builder
api.ui.log("msg")                     // appendable log area (capped)
```
`api.ui.compact` is true in the phone UI, where the panel is a small
fixed box (about 300×370 px) used by touch: fit inside it, and don't rely
on hover or right-click.

The stylesheet ships helper classes for plugin UIs: `plugin-kv`
(label/value grid), `plugin-big`, `plugin-log`. If your panel has text
inputs, call `e.stopPropagation()` on their keydown so typing doesn't
hit the emulator's hotkeys.

### Persistence & cleanup
```js
api.storage.get("key"); api.storage.set("key", value)  // per-plugin JSON kv
api.onCleanup(() => clearInterval(timer))              // runs on disable/remove
```

## Recipes

**Tracker** (see [smb-tracker.js](../public/plugins/smb-tracker.js)):
read your game's RAM map in `onFrame`, render to the panel, throttle
DOM updates with `api.frame() % 10`. The full-size version of the
pattern is [alttp-tracker.js](../public/plugins/alttp-tracker.js); see
[below](#the-alttp-tracker).

**Reading the game's graphics** (`api.gfx`, SNES): a plugin can also
render the game's own art instead of linking any — the game
decompresses its tile sheets into VRAM (ALTTP's HUD sheet lands at word
$7000, char C → word `$7000 + C*8`, 2bpp), and CGRAM holds the live
palette. Reading them via `api.gfx.vram`/`cgram` gets pixels that match
whatever ROM is loaded.

**Memory watch** (see [memory-watch.js](../public/plugins/memory-watch.js)):
a watch list persisted with `api.storage`, values flashed on change.

**Bot / TAS automation** (see [input-bot.js](../public/plugins/input-bot.js)):
decide a pad byte per frame and `setNext` it. For search bots, wrap
attempts in `state.save()`/`state.load()` and read the outcome from RAM.

## The ALTTP tracker

[alttp-tracker.js](../public/plugins/alttp-tracker.js) auto-tracks the
standard A Link to the Past randomizer (not inverted, entrance or door
shuffle), modelled on EmoSaru's official EmoTracker pack: same item
grid, map squares, colors and overworld logic. Dungeon logic is the
randomizer's own, chest by chest.

All of its pictures (item icons, prizes, chests, both world maps) are
decoded from the ROM when it loads (`decodeArt`), so the tracker ships
no game art. If the graphics aren't where the
randomizer normally keeps them, the tiles fall back to text.

| | left click | right click |
|---|---|---|
| item | next stage | previous stage |
| medallion | have / don't have | mark it for MM, TR or both |
| dungeon | prize won / not | change which prize it holds |
| small key / big key | one more / have it | one fewer / don't |
| map square | pin it | clear it / back to automatic |
| chest in a pinned card | one fewer left | one more left |

In the phone UI, hold for a right click. Tapping near a square opens its
card, which has the chests plus Pin and Clear buttons.

When the ROM says small or big keys are shuffled out of their dungeons,
the Items panel switches to EmoTracker's keysanity layout: a smaller item
grid beside one row per dungeon with its prize, small keys and big key.
Keys show how many of each dungeon's small keys you have *found*, so
using one doesn't lower the count. In these seeds a locked door counts
as open only once you hold its key.

A dungeon's square is orange when some of its closed chests are in logic
and some aren't; its card says how many ("3 of 6 in logic", counting
every chest and boss drop). Where keys stay in their dungeon, a chest is
in logic only if you could reach it wherever the seed put them: with no
lamp, Eastern Palace's big chest isn't, as its key may be past the dark
room.

Square colors: green available, yellow possible but out of logic, orange
partly available, blue visible only, red out of reach. An item you click
stays that way until the game itself changes it, and has a yellow dot
meanwhile; **Reset clicks** goes back to pure auto-tracking. **Pop out** moves the
tracker to its own window.

It doesn't spoil the seed: medallion requirements appear once you've
stood at that dungeon's entrance, and prizes follow the seed's own map
rules. Dungeon counts leave out maps, compasses and keys, and fall back
to counting every location if those are shuffled out of their dungeons.

The save → model layers are pure exports with their own spec
(tests/plugins-alttp.spec.ts). tests/alttp-rom.spec.ts checks every
address against a real seed when one sits in the repo root.

## Frame-rate notes

`onFrame` runs on the main thread once per **emulated** frame — that's
~60/s normally and several hundred/s during fast-forward. Keep it lean:
read the handful of bytes you need, and batch DOM writes (the examples
throttle to every 10th frame). A plugin that throws is auto-disabled;
re-enable it from its card after fixing the script.
