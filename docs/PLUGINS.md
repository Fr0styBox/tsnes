# tsnes plugins

English | [日本語](PLUGINS.ja.md)

Plugins are user-supplied JavaScript that runs alongside the emulator:
memory watchers, randomizer auto-trackers, TAS bots, practice tools.
Each plugin gets a panel in a column beside the screen, and a small, stable
API to work with the running console.

**Only load code you trust.** Plugins run as normal JavaScript of the page and
may do anything the page may, much like Lua scripts in desktop emulators.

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
are kept in IndexedDB and load again with the page. The bundled examples are
read from `public/plugins/` each time, so they stay current. If a plugin throws
an exception, it is disabled and its card shows the error, and the emulator
keeps running.

**On the GameCube**, plugins can't read the game's memory yet: `mem.read`
returns 0. `mem.write`, `gfx`, `tas`, `state` and `cheats` don't work either.
Counting frames, pressing buttons and controlling the emulator do.

## The API (v1)

### Emulator state
```js
api.frame()      // frames since power-on
api.romName(); api.romHash(); api.isPaused()
```

### Memory (reading never disturbs the emulation)
```js
api.mem.read(0x075A)          // side-effect-free CPU bus peek
api.mem.read16(addr)          // little-endian word
api.mem.readRange(addr, len)  // Uint8Array
api.mem.write(addr, value)    // RAM / battery SRAM only
```
Addresses are whatever the system's CPU sees: 16-bit on NES, 24-bit on
SNES (`0x7E0010` is WRAM, `0x7EF340` is where ALTTP keeps its copy of the save),
32-bit on N64. There, the virtual addresses in KSEG0 and KSEG1 that GameShark
lists use (`0x8033B21E`) also work, and are mapped to RDRAM. The Game Boy has 16
bits. The Color has more RAM than fits, in banks, so you may put the number of a
bank in front: `0x3D123` is `$D123` in bank 3 of work RAM, and `0x18000` is the
beginning of the second bank of video memory. A plain `0xD123` is what the game
sees at the moment.

Reads take the same way as those of a debugger: reading $2002 from a plugin
never clears the vblank flag, and reading $4016 doesn't clock the controller.
You can only write to work RAM and the cartridge's save RAM (NES: $0000-$1FFF
and $6000-$7FFF; SNES: WRAM and SRAM; N64: RDRAM; Game Boy: work RAM, HRAM and
the cartridge's RAM). Registers and ROM can't be written from here, on purpose.
Use cheats for patches.

**On the N64**, which runs on a thread of its own, the console stands still
while your `onFrame` runs, and reads are as immediate as anywhere. Changes
(`mem.write`, `cheats`, `emu.reset`, `state.load`) are made just before the
next frame. So after `state.load(h)`, look at RAM in the next `onFrame`, not
right away. Hardware registers read as 0.

### Input (pressing buttons)
```js
api.input.get(0)                          // current pad byte
api.input.setNext(0, B.Right | B.A)       // one-shot: applies to the NEXT frame
const B = api.input.BUTTON                // A,B,Select,Start,Up,Down,Left,Right bits
```
`setNext` counts for one frame. To hold a button, call it in every `onFrame`. The first
argument is the player, counted from 0: two of them, four on the N64, or one on
the Game Boy. On the N64, pad words have the analog stick in the upper half, as
signed bytes (x in bits 16-23, y in 24-31, up is positive, about 84 is full
tilt).
These inputs are applied **before the movie is recorded**, so if a bot plays
while you record, the result is a valid .fm2.

### Graphics: the game's own tiles (SNES)
```js
api.gfx.available           // true on SNES with a ROM, false otherwise
api.gfx.vram(0x7000)        // a VRAM word (two bitplane bytes)
api.gfx.cgram(index)        // a CGRAM palette entry (BGR555)
```
This is what is in the PPU's VRAM and CGRAM right now, read-only. The game
decompresses its tiles into VRAM, so a tracker can show the game's real art (see
"Reading the game's graphics" below). `available` is false on the other
consoles, so check it, and show text instead. On the Game Boy, `api.mem.read`
reaches video memory anyway, from `$8000` to `$9FFF`.

### TAS
```js
api.tas.mode()        // "idle" | "recording" | "playing"
api.tas.movieFrame(); api.tas.movieLength(); api.tas.rerecords()
api.tas.record()      // start recording from power-on
api.tas.stop()
api.tas.playFm2(text); api.tas.exportFm2()
```

### Savestates (in memory, and they know the movie position)
```js
const h = api.state.save();   // snapshot + movie position
api.state.load(h);            // restore; during recording this is a re-record
```
This is what a search for the best inputs is made of: save, try inputs for N
frames, look at RAM, load, and repeat. The movie stays consistent the whole time.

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
api.ui.panel                          // your own DOM element, for anything you like
api.ui.el("div", {className: "plugin-kv"}, "text")   // makes an element
api.ui.log("msg")                     // appendable log area (capped)
```
`api.ui.compact` is true in the phone UI, where the panel is a small
fixed box (about 300×370 px) used by touch: fit inside it, and don't rely
on hover or right-click.

The stylesheet has classes for plugins to use: `plugin-kv`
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
read what you need from the game's RAM in `onFrame` and show it in the panel.
Update the DOM only every tenth frame (`api.frame() % 10`). A large example of
the same is [alttp-tracker.js](../public/plugins/alttp-tracker.js); see
[below](#the-alttp-tracker).

**Reading the game's graphics** (`api.gfx`, SNES): a plugin can show the game's
own art without including any. The game decompresses its tile sheets into VRAM
(ALTTP's HUD sheet is at word $7000, so char C is at word `$7000 + C*8`, 2bpp),
and CGRAM has the current palette. Pixels read through `api.gfx.vram` and `cgram`
always match the ROM that is loaded.

**Memory watch** (see [memory-watch.js](../public/plugins/memory-watch.js)):
a list of addresses kept in `api.storage`. Values flash when they change.

**Bot / TAS automation** (see [input-bot.js](../public/plugins/input-bot.js)):
decide on a pad byte for each frame and pass it to `setNext`. A bot that searches
puts each attempt between `state.save()` and `state.load()`, and reads the result
from RAM.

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

The parts that turn the save data into the tracker's model are exported as pure
functions, and tests/plugins-alttp.spec.ts tests them. tests/alttp-rom.spec.ts checks every
address against a real seed when one sits in the repo root.

## Speed

`onFrame` runs on the main thread once per **emulated** frame, which is about 60
times per second normally, and several hundred while fast-forwarding. Do little
in it: read only the bytes you need, and change the DOM less often (the examples
do it every 10th frame). A plugin that throws an exception is disabled. Enable it
again on its card once the script is fixed.
