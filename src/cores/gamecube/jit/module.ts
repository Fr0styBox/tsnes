/**
 * WebAssembly modules for compiled code, and how one compiled function finds
 * another. (The format itself is explained in ../../n64/jit/wasm.ts, whose
 * module builder this one is a variant of.)
 *
 * == Calling through a table ==
 *
 * Code is compiled bit by bit, a module at a time, and thrown away when it
 * is no longer true. A function in one module can't refer to one that is
 * compiled later, so all calls go through a table: an array of functions
 * that all modules share. That is as fast as the table's declaration allows.
 * `call_indirect` promises to fail in an orderly way if anything is wrong,
 * and what can't be ruled out in advance is checked at each call:
 *
 *   Is the index within the table?   The size is fixed. An index that is a
 *                                    constant is then checked when compiling.
 *   Is it a function with the        The usual table takes any function. This
 *   right parameters?                one is declared for one type only.
 *   Is there anything at all?        Its type is `(ref $region)`, a reference
 *                                    that can't be null, rather than `(ref
 *                                    null $region)`.
 *
 * The last two are "typed function references", in browsers since 2023
 * (Chrome 119, Firefox 120) and 2024 (Safari 18.2). A table that can't have
 * null needs something else for its empty places: a function that says that
 * there is nothing. See `nowhere` in cpu.ts.
 */

import { I32, type ImportedFunc, type ValType } from "../../n64/jit/wasm";
import { Code } from "./ops";

/**
 * What all compiled code looks like: (entry, depth, left) → (pc, left).
 *
 *   entry   where to start in the function
 *   depth   how many of these are waiting for others to return
 *   left    cycles until it's time to stop
 *   pc      where to go on, with flags (cpu-code.ts)
 *
 * WebAssembly functions can have several results, and return them in
 * registers. `left` changes all the time and every function needs it, so
 * handing it around is better than storing and loading it.
 */
export const REGION_PARAMS: readonly ValType[] = [I32, I32, I32];
export const REGION_RESULTS: readonly ValType[] = [I32, I32];
/** Its number among the types of every module. */
export const REGION_TYPE = 0;

/** Size of the table. */
export const SLOTS = 1 << 16;

interface Contents {
  readonly imports: readonly ImportedFunc[];
  /** Functions, exported under their names. */
  readonly funcs: Readonly<Record<string, Code>>;
  readonly memory: { readonly pages: number; readonly shared: boolean };
  /** Make the table, filled with the function of this name. Otherwise, use
   *  the one that is there. */
  readonly makeTable?: string;
  readonly hints?: boolean;
}

export function buildModule({ imports, funcs, memory, makeTable, hints }: Contents): Uint8Array<ArrayBuffer> {
  const out = new Code([], []);
  const names = Object.keys(funcs);
  const defs = Object.values(funcs);
  const bodies = defs.map((d) => d.encode());
  const name = (f: Code, s: string): Code => {
    const b = new TextEncoder().encode(s);
    return f.u(b.length).op(...b);
  };
  const section = (id: number, fill: (f: Code) => unknown): void => {
    const f = new Code([], []);
    fill(f);
    out.byte(id).u(f.size).append(f.content);
  };
  // (ref $region), then: has a maximum, minimum, maximum.
  const tableType = (f: Code): Code => f.op(0x64).s(REGION_TYPE).byte(0x01).u(SLOTS).u(SLOTS);

  out.op(0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00); // "\0asm", version 1
  const types = [{ params: REGION_PARAMS, results: REGION_RESULTS }, ...imports, ...defs];
  section(1, (f) => {
    f.u(types.length);
    for (const t of types) f.byte(0x60).u(t.params.length).op(...t.params).u(t.results.length).op(...t.results);
  });
  section(2, (f) => {
    f.u(imports.length + (makeTable ? 1 : 2));
    name(name(f, "env"), "memory").op(0x02, memory.shared ? 0x03 : 0x01).u(memory.pages).u(memory.pages);
    if (!makeTable) tableType(name(name(f, "env"), "table").byte(0x01));
    imports.forEach((imp, i) => name(name(f, "env"), imp.name).byte(0x00).u(1 + i));
  });
  section(3, (f) => {
    f.u(defs.length);
    defs.forEach((_, i) => f.u(1 + imports.length + i));
  });
  if (makeTable) {
    // One table, with a first value for all places: ref.func, end.
    section(4, (f) => tableType(f.u(1).op(0x40, 0x00)).byte(0xd2).u(imports.length + names.indexOf(makeTable)).byte(0x0b));
  }
  section(7, (f) => {
    f.u(defs.length + (makeTable ? 1 : 0));
    names.forEach((n, i) => name(f, n).byte(0x00).u(imports.length + i));
    if (makeTable) name(f, "table").op(0x01, 0x00);
  });
  if (hints) section(0, (f) => branchHints(name(f, "metadata.code.branch_hint"), defs, bodies, imports.length));
  section(10, (f) => {
    f.u(defs.length);
    for (const b of bodies) f.append(b);
  });
  return out.content.slice();
}

/**
 * Say which jumps are unlikely (Code.unlikely()).
 *
 * The browser's compiler puts code in memory in the order it was written,
 * and the processor reads it ahead in that order. Special cases in between
 * cost room in the instruction cache even if they never happen. With a hint,
 * the compiler moves them behind the end of the function.
 *
 * Hints are in a "custom section", which is how WebAssembly is extended:
 * whoever doesn't know its name skips it. It must come before the code, and
 * lists for each function the position of each jump, from the start of the
 * function's body, and 0 for unlikely or 1 for likely.
 *
 * `imported` is how many functions the module imports; they come first in
 * the numbering.
 */
function branchHints(f: Code, funcs: readonly Code[], bodies: readonly Uint8Array[], imported: number): void {
  f.u(funcs.filter((d) => d.rare.length > 0).length);
  funcs.forEach((d, i) => {
    if (d.rare.length === 0) return;
    // A body is: size, declarations of locals, code, end.
    const all = bodies[i];
    let size = 1;
    while (all[size - 1] & 0x80) size++;
    const locals = all.length - size - d.size - 1;
    f.u(imported + i).u(d.rare.length);
    for (const at of d.rare) f.u(locals + at).u(1).byte(0);
  });
}
