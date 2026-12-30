# tsnes plugins

English | [日本語](PLUGINS.ja.md)

Plugins are programs that you write and that run alongside the emulator: memory
watchers, randomizer auto-trackers, TAS bots, practice tools. Each plugin gets a
panel in a column beside the screen, can draw over the game, and has a small,
stable API to work with the running console.

They are written in TypeScript, so your editor knows the whole API, and mistakes
show up before the game runs. The page itself loads JavaScript, which one command
makes out of it. Writing JavaScript directly works, too.

**Only load code you trust.** Plugins run as normal JavaScript of the page and
may do anything the page may, much like Lua scripts in desktop emulators.

## Writing a plugin

Make a file in `plugins/`, for example `plugins/my-tracker.ts`:

```ts
import type { Plugin } from "./tsnes";

export default {
  name: "My Tracker",            // required, also the storage namespace
  description: "what it does",   // optional tooltip

  setup(api) {                   // switched on: build your panel here
    let most = 0;                // new each time it is switched on
    const text = api.ui.el("div", { className: "plugin-big" });
    api.ui.panel.append(text);

    return {
      onFrame() {
        most = Math.max(most, api.mem.read(0x075e));
        text.textContent = `most coins: ${most}`;
      },
    };
  },
} satisfies Plugin;
```

[tsnes.ts](../plugins/tsnes.ts) next to it has the types of the whole API, with
a comment on everything. `satisfies Plugin` is what checks your object, and also
what tells TypeScript the type of `api`.

`setup` returns the hooks, which are functions that the emulator calls. All of
them are optional:

| | |
|---|---|
| `onRomLoad()` | A ROM was loaded, or loaded again. Also called right after `setup` if one is running. |
| `onFrame()` | After **every** emulated frame: about 60 times per second, more in fast-forward. |
| `onStateLoad()` | The player loaded a savestate, so memory has changed without a frame. |
| `onDraw(g, width, height)` | A picture is shown, and you can [draw over it](#drawing-over-the-game). |

Keep state in variables inside `setup`. Each time the plugin is switched on,
`setup` runs again with an empty panel, so nothing is left over from before.
`setup` may be async. No hook is called until it is done.

If a plugin throws an exception, or returns a hook that doesn't exist (`onframe`),
it is disabled and its card shows the error, and the emulator keeps running.

### Trying it out

With `npm run dev`, open **Plugins** and click your plugin among the examples.
Every file in `plugins/` is in that list. When you save the file, the new version
replaces the old one, and the game goes on where it is. A TypeScript mistake
doesn't stop this: your editor shows it, and so does `npm run build`.

### Giving it to others

```sh
npm run build-plugin -- plugins/my-tracker.ts
```

checks the types and writes `dist/plugins/my-tracker.js`: one file, with
everything in it that the plugin imports. If there is a mistake, nothing is
written. A second argument chooses another folder. The code isn't minified, so
that people can read it before they run it.

They open the file with **Plugins → Load .js…**. Such plugins are kept in
IndexedDB and load again with the page. For a new version, open the new file: it
replaces the plugin of the same name.

Your plugin doesn't have to be in this repository. `tsnes.ts` imports nothing, so
you can copy it into a project of your own and compile with any tool that makes
an ES module. In plain JavaScript, leave out the `import` and `satisfies Plugin`.

### Plugins for version 1

Older plugins have `onLoad`, `onFrame` and so on directly in the exported object,
and get `api` as the argument of each. They still work. To move one to version 2:

- `onLoad(api)` becomes `setup(api)`, which returns the other hooks. These no
  longer get `api`, because they can use the one from `setup`.
- What was in `this` becomes a variable in `setup`.
- What was in `onUnload` goes into `api.onCleanup(() => ...)`. The panel is
  emptied for you.
- On the N64, `mem.read16` now has the console's byte order (see below).

**On the GameCube**, plugins can't read the game's memory yet: `mem.read`
returns 0. `mem.write` and `gfx` don't work either. Everything else does. As on
the N64, `cheats`, `emu.reset` and `state.load` take effect just before the next
frame.

## The API (v2)

### Emulator state
```js
api.system()     // "nes" | "snes" | "n64" | "gamecube" | "gameboy" | "gba", or null without a game
api.frame()      // frames since power-on
api.romName(); api.romHash(); api.isPaused()
```

### Memory (reading never disturbs the emulation)
```js
api.mem.read(0x075A)          // side-effect-free CPU bus peek
api.mem.read16(addr)          // two bytes as one number, unsigned
api.mem.read32(addr)          // four bytes
api.mem.readRange(addr, len)  // Uint8Array
api.mem.write(addr, value)    // RAM / battery SRAM only
```
`read16` and `read32` use the byte order of the console's CPU: the low byte comes
first, except on the N64 and GameCube, where it is the high byte.

Addresses are whatever the system's CPU sees: 16-bit on NES, 24-bit on
SNES (`0x7E0010` is WRAM, `0x7EF340` is where ALTTP keeps its copy of the save),
32-bit on N64. There, the virtual addresses in KSEG0 and KSEG1 that GameShark
lists use (`0x8033B21E`) also work, and are mapped to RDRAM. The Game Boy has 16
bits. The Color has more RAM than fits, in banks, so you may put the number of a
bank in front: `0x3D123` is `$D123` in bank 3 of work RAM, and `0x18000` is the
beginning of the second bank of video memory. A plain `0xD123` is what the game
sees at the moment. The Game Boy Advance has 32 bits: `0x02000000` is the large
RAM, `0x03000000` the fast one inside the chip, and `0x06000000` video memory.

Reads take the same way as those of a debugger: reading $2002 from a plugin
never clears the vblank flag, and reading $4016 doesn't clock the controller.
You can only write to work RAM and the cartridge's save RAM (NES: $0000-$1FFF
and $6000-$7FFF; SNES: WRAM and SRAM; N64: RDRAM; Game Boy: work RAM, HRAM and
the cartridge's RAM; Game Boy Advance: both kinds of RAM, and saves if they are in
SRAM). Registers and ROM can't be written from here, on purpose. Use cheats for
patches.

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
the Game Boy and Game Boy Advance. On the N64, pad words have the analog stick in
the upper half, as signed bytes (x in bits 16-23, y in 24-31, up is positive,
about 84 is full tilt).
These inputs are applied **before the movie is recorded**, so if a bot plays
while you record, the result is a valid .fm2.

### Drawing over the game
```js
onDraw(g, width, height) {
  g.strokeStyle = "lime";
  g.strokeRect(x + 0.5, y + 0.5, 16, 16);   // around a sprite at (x, y)
}
```
`g` is the [2D context](https://developer.mozilla.org/docs/Web/API/CanvasRenderingContext2D)
of a canvas that lies over the game and belongs to your plugin alone. It is empty
each time, so there is nothing to erase. Its unit is one pixel of the game, and
(0, 0) is the top left corner of the picture, whatever its size on the page and
whichever filter is on. `width` and `height` are the picture's size: 256x240 on
the NES, where the page usually hides the top and bottom 8 rows, 160x144 on the
Game Boy, and 240x160 on the Game Boy Advance. On the SNES and N64, the size
depends on the game's video mode and can change. Lines and text are drawn with
the display's own pixels, so they are sharp.

`onDraw` comes after `onFrame`, and you can read memory in it. While the game is
paused, it is also called after a click in your panel, so a checkbox for the
drawing works right away. One thing to know: savestates of the NES, SNES and Game
Boy Advance don't contain the picture. If the player loads one while the game is
paused, the old picture stays until the next frame, while memory, and what you
draw from it, is already that of the state.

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
`onStateLoad` isn't called for your own `state.load`, only when the player loads
a state.

### Cheats
```js
const i = api.cheats.add("GOSSIP", "label");   // Game Genie or "AAAA:VV" / "AAAA?CC:VV"
api.cheats.add("D0339EA8 0020 8133B176 4240"); // N64: GameShark, one code or several
api.cheats.add("0109A2C0");                    // Game Boy: GameShark, or Game Genie "ABC-DEF-GHI"
api.cheats.add("82025BC4 FFFF");               // Game Boy Advance: CodeBreaker, GameShark, Action Replay or "AAAAAAAA:VV"
api.cheats.add("0445BF28 000003E7");           // GameCube: Gecko, or Action Replay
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
api.ui.el("div", {className: "plugin-kv"}, "text", other)   // makes an element
api.ui.log("msg")                     // appendable log area (capped)
```
`el` takes the element's properties, then any number of texts and elements to put
inside. `style` is CSS as text: `{ style: "margin-top:6px" }`.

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
TypeScript can't know what is in the storage. `api.storage.get<number[]>("key")`
only says what you expect, so check it if it matters.

## Recipes

**Tracker** (see [smb-tracker.ts](../plugins/smb-tracker.ts)):
read what you need from the game's RAM in `onFrame` and show it in the panel.
Update the DOM only every tenth frame (`api.frame() % 10`). A large example of
the same is [alttp-tracker.ts](../plugins/alttp-tracker.ts); see
[below](#the-alttp-tracker).

**Hitboxes** (also in [smb-tracker.ts](../plugins/smb-tracker.ts)): read the
corners from RAM in `onDraw` and draw a rectangle for each. If the game stores
positions in the level instead, subtract the position of the camera.

**Reading the game's graphics** (`api.gfx`, SNES): a plugin can show the game's
own art without including any. The game decompresses its tile sheets into VRAM
(ALTTP's HUD sheet is at word $7000, so char C is at word `$7000 + C*8`, 2bpp),
and CGRAM has the current palette. Pixels read through `api.gfx.vram` and `cgram`
always match the ROM that is loaded.

**Memory watch** (see [memory-watch.ts](../plugins/memory-watch.ts)):
a list of addresses kept in `api.storage`. Values flash when they change.

**Bot / TAS automation** (see [input-bot.ts](../plugins/input-bot.ts)):
decide on a pad byte for each frame and pass it to `setNext`. A bot that searches
puts each attempt between `state.save()` and `state.load()`, and reads the result
from RAM.

## The ALTTP tracker

[alttp-tracker.ts](../plugins/alttp-tracker.ts) auto-tracks the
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
do it every 10th frame). `onDraw` runs once per picture that is shown, so less
often in fast-forward.
