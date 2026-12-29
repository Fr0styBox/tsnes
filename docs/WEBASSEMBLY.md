# WebAssembly in tsnes: what it is for and how it is used

English | [日本語](WEBASSEMBLY.ja.md)

The NES and SNES cores are plain TypeScript, and fast enough. The N64 core
isn't: its three processors do far more work per frame than an interpreter
in JavaScript gets done in 1/60 of a second. So while a game runs, tsnes
translates the parts that matter to WebAssembly.

This page explains the idea and where to read on. The details are in the
comments of the files it links to; start with
[wasm.ts](../src/cores/n64/jit/wasm.ts), which explains the format itself.

## The problem with interpreters

An interpreter is a loop: fetch an instruction, work out what it is, do it.
For `addiu a0, a0, 4` the doing is one addition. Around it are a load to
fetch the instruction, some shifting and masking to take it apart, a jump
through a big `switch`, a load and a store for the register, and the
bookkeeping of the program counter. The addition is only a small part of the
work.

But programs spend their time in loops, and the same instruction means the
same thing every time. So do the fetching and decoding once, and write down
what is left as a program of its own. That is a **recompiler** (or "JIT",
just-in-time compiler). What it writes has to be something the browser can
run fast, and that is what WebAssembly is.

## A complete example

[wasm.ts](../src/cores/n64/jit/wasm.ts) is a small assembler. This makes a
function that adds up `count` numbers in memory, starting at address `from`:

```ts
const f = new Func([I32, I32], [I32]);   // (from, count) → sum
const [from, count] = [0, 1];            // parameters are locals 0 and 1
const sum = f.local(I32);                // locals start out as 0

const done = f.block();                  // leave this to stop
const again = f.loop();                  // jump here to repeat
f.get(count).op(Op.i32_eqz).brIf(done);  // if (count === 0) break
f.get(sum);                              // sum = sum + memory[from]
f.get(from).mem(Mem.i32_load, 0);
f.op(Op.i32_add).set(sum);
f.get(from).i32(4).op(Op.i32_add).set(from);
f.get(count).i32(1).op(Op.i32_sub).set(count);
f.br(again);                             // continue
f.end();
f.end();
f.get(sum);                              // what is on the stack is returned

const bytes = buildModule([], { total: f }, { pages: 1, shared: false });
```

and this runs it:

```ts
const memory = new WebAssembly.Memory({ initial: 1, maximum: 1 }); // in pages of 64 KB
new Int32Array(memory.buffer).set([10, 20, 30, 40]);

const module = new WebAssembly.Module(bytes);
const { total } = new WebAssembly.Instance(module, { env: { memory } }).exports;
total(0, 4); // 100
```

Three things to notice:

- **The memory belongs to us.** JavaScript writes the numbers through a
  typed array, and the function sees them, because both use the same bytes.
  Nothing is copied. That is how compiled code and the interpreter can take
  turns on the same machine ([memory.ts](../src/cores/n64/memory.ts)).
- **`f` is data.** An ordinary program would have the function written out.
  Ours can look at a game's code first and then decide what to emit.
- **There is no `goto`.** Jumps only go out of a `block` or back to the top
  of a `loop`. For a recompiler that is the hard part, see below.

## Four compilers

| What | Translates | Into | Worth reading for |
|---|---|---|---|
| [rsp.ts](../src/cores/n64/jit/rsp.ts) | the RSP's microcode, 4 KB at most | one function per program | SIMD, jump tables |
| [cpu-code.ts](../src/cores/n64/jit/cpu-code.ts), [cpu.ts](../src/cores/n64/jit/cpu.ts) | the game's own MIPS code | one function per function | control flow, calling through tables, code that changes |
| [rdp-code.ts](../src/cores/n64/jit/rdp-code.ts), [rdp.ts](../src/cores/n64/jit/rdp.ts) | drawing settings | one pixel loop per combination | specialization |
| [vi.ts](../src/cores/n64/jit/vi.ts) | nothing: it is written by hand | two functions per filter setting | SIMD on pictures |

They show three different reasons to generate code:

**Translating a program** (RSP and CPU). The input is machine code for
another processor. Registers of that processor become local variables, which
the browser's compiler can keep in registers of the real one.

**Specializing** (RDP). The input isn't a program but a hundred settings:
texture format, filtering, blending. A general pixel loop asks about each of
them at every pixel. One made for the settings in use has none of those
questions in it, only the arithmetic that is left.
[expr.ts](../src/cores/n64/jit/expr.ts) lets such code be written as
expressions.

**Reaching instructions JavaScript can't** (VI, and all the others). SIMD
instructions work on 16 bytes, eight 16-bit numbers or four 32-bit ones at
once. Nothing in JavaScript does that. The RSP's registers happen to be eight
16-bit numbers, so most of its vector instructions become a few of ours.

## Turning jumps into blocks and loops

Machine code jumps anywhere. Wasm insists that every jump goes to the edge of
something it is inside of. If the code is kept in its original order, two
rules cover nearly everything:

- a jump **forward** leaves a `block` that ends right before its target;
- a jump **backward** goes to the top of a `loop` that starts at its target.

```
      A                   block $c
      if x goto C           A
      B                     br_if $c (x)
   C: ...                   B
                          end
                          C ...
```

What remains are jumps into the middle of a loop from outside. A game does
that all the time: a function called from inside a loop returns to there.
Those enter the loop at its top with a number in a variable, and the first
thing in the loop is a jump table on that number. `arrange()` and
`writeGroup()` in [cpu-code.ts](../src/cores/n64/jit/cpu-code.ts) do this.

The RSP's compiler takes a simpler way, as it has one function for
everything: a single loop around all of the code, with one jump table for
every place that can be jumped to.

## Leaving and coming back

Calls between Wasm and JavaScript are cheap, but not free, and registers held
in local variables have to go back to memory first if the other side needs
them. So all of these compilers handle the common cases in Wasm and leave the
rare ones to JavaScript. A load from ordinary memory is a few instructions. A
load from a hardware register calls JavaScript. If an address isn't aligned,
the compiled code gives up, and the interpreter finishes the block.

Compiled functions also have to find each other, although each was compiled
at a different time. For that there is `WebAssembly.Table`: an array of
functions, which code can call by number. New ones are put in as they are
made, and removed when the game overwrites the code they came from.

## Memory that two threads share

The N64 runs in a Web Worker, a thread of its own, so that a slow frame
doesn't freeze the page and a busy page doesn't make the sound stutter
([n64-server.ts](../src/web/n64-server.ts) explains this in detail). Threads in
a browser normally share nothing: they send each other copies. Plugins on the
page want to read the game's RAM after every frame, though, and that is 8 MB.

Wasm memory can be made shareable, with one flag:

```ts
new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true });
```

Its `buffer` is then a `SharedArrayBuffer`. Posted to another thread, it
arrives as the same bytes, not a copy. Modules have to declare that they
expect such a memory (a flag byte of 3 instead of 1 in the import), but their
loads and stores are the same instructions, and run just as fast.

What sharing doesn't give is order. If one thread writes two values, another
may see the second one first, unless both use atomic operations. There are
two ways to live with that, and both are used here:

- **Take turns.** The page only reads RAM while the worker has nothing to do:
  between the message "frame done" and the next order. Messages count as
  synchronization, so everything written before one was sent is visible to
  whoever receives it.
- **Atomics.** The sound buffer is written and read at the same time, by two
  threads that never wait for each other. [audio-ring.ts](../src/web/audio-ring.ts)
  shows how little that takes: each side owns one position and publishes it
  with `Atomics.store` after the samples are in place.

Browsers only allow shared memory on pages that are "cross-origin isolated",
which takes two HTTP headers. GitHub Pages can't send them, so a service
worker adds them ([isolation.ts](../src/web/isolation.ts)). Where that fails,
everything is sent as messages instead.

## What it costs

Compiling takes time, during which nothing else happens. Browsers have more
than one compiler for this reason: a quick one, so that code can start, and a
thorough one that replaces its work later, on another thread. On our side:

- only code that has run often enough is compiled, as much of a game's code
  runs once;
- many functions go in one module, since each module costs something by
  itself;
- there is a limit per frame, so that a new scene doesn't cause a pause.

And generated code is harder to get right than code you can step through.

## How we know that it is right

For everything that is compiled there is an interpreter or a plain renderer
that does the same, written to be read rather than to be fast. It is also
what defines "correct": both must give the same bits, and stop at the same
instruction, or a recorded movie would play differently on another machine.
The tests run the two side by side, on test ROMs and on random programs:
[n64-rsp-jit.spec.ts](../tests/n64-rsp-jit.spec.ts),
[n64-cpu-jit.spec.ts](../tests/n64-cpu-jit.spec.ts),
[n64-cpu-jit-roms.spec.ts](../tests/n64-cpu-jit-roms.spec.ts),
[n64-rdp-jit.spec.ts](../tests/n64-rdp-jit.spec.ts).

Two things that Wasm leaves open would break that, and are dealt with where
they come up: which NaN an operation returns differs between processors, and
integer division traps in cases where the N64 has a defined result.

## Looking at generated code

Write a module's bytes to a file and use the
[WebAssembly Binary Toolkit](https://github.com/WebAssembly/wabt):

```sh
wasm2wat code.wasm        # as text, with the nesting visible
wasm-objdump -d code.wasm # with addresses and bytes
```

Browser developer tools list compiled modules among the sources and can set
breakpoints in them. If the bytes are invalid, `new WebAssembly.Module()`
says at which offset and why, and `wasm-objdump` shows what is there.

## When not to bother

Wasm isn't a faster JavaScript. Engines compile plain numeric JavaScript with
typed arrays very well, and tsnes uses nothing else for the NES and the
SNES. It pays off if you need what JavaScript lacks (SIMD, 64-bit
integers, exact types), or if the program you want to run isn't known until
it runs.
