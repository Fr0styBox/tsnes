/**
 * Have the voices of tests/zelda_golden.ts played by the original "Zelda" sound
 * program, on Dolphin's exact emulation of the DSP, and keep checksums of the
 * results for tests/gamecube-sound.spec.ts.
 *
 *   npx esbuild scripts/record-zelda-golden.ts --bundle --platform=node --format=esm --outfile=<somewhere>.mjs
 *   node <somewhere>.mjs /Applications/Dolphin.app <empty folder> <sound program> <output file>
 *
 * The sound program is Nintendo's, from a disc of your own (The Wind Waker's);
 * it isn't part of this repository and isn't put in the output. How it's run: see
 * dolphin.ts. What the main processor does: see dsp-talk.ts.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as A from "../src/cores/gamecube/bench/asm";
import { toDol } from "../tests/gekko_golden";
import { CASE, CASES_AT, COMMANDS, FRAMES, playCases, sumOf, TABLES_AT, VOICE_COUNT, whereDifferent, zeldaGolden } from "../tests/zelda_golden";
import { runOnDolphin } from "./dolphin";
import { Talk } from "./dsp-talk";

/** Where things are in RAM: this program, where it writes DONE at the end, the
 *  sound program, and the samples. */
const CODE = 0x80004000;
const FLAG = 0x80003f00;
const DONE = 0x600d600d;
const PROGRAM = 0x80300000;
const SOUNDS = 0x80200000;

const [app, folder, zeldaFile, output] = process.argv.slice(2);
const golden = zeldaGolden();
const zelda = readFileSync(zeldaFile);

/** Play all cases. The conversation is described in sound/zelda.ts. */
function program(): Uint8Array {
  const talk = new Talk();
  const commands = 29; // address of the current case's
  talk.fillAram(SOUNDS, golden.aram.length);
  talk.boot(PROGRAM, zelda.length, 0x12);
  talk.hear();
  /** A command: how many words, then the words. */
  const command = (words: number, offset: number): void => {
    talk.mailLoud(words);
    for (let i = 0; i < words; i++) talk.mailFrom(offset + 4 * i, commands);
  };
  talk.load(commands, CASES_AT + COMMANDS);
  talk.repeat(golden.cases.length, () => {
    command(5, 0);
    talk.hear();
    talk.hear();
    command(3, 20);
    for (let frame = 0; frame < FRAMES; frame++) {
      for (let bank = 0; bank < VOICE_COUNT / 16; bank++) {
        talk.mailLoud(0);
        talk.mail((bank << 16) | 0xffff); // all of these 16 voices are ready
      }
      talk.hear();
      talk.hear();
    }
    talk.hear();
    talk.mail(0xcdd10003); // go on
    talk.code.push(A.addi(commands, commands, CASE));
  });
  return talk.finish(FLAG, DONE);
}

const all = new Uint8Array(golden.cases.length * CASE);
golden.cases.forEach((c, i) => all.set(c.ram, CASE * i));
const dol = toDol({
  parts: [[CODE, program()], [SOUNDS, golden.aram], [PROGRAM, zelda], [TABLES_AT, golden.tables], [CASES_AT, all]],
  entry: CODE,
} as Parameters<typeof toDol>[0]);

// The DSP's instructions one by one (no "HLE", no compiler), in step with the
// processor.
const settings: [string, string][] = [["Core", "CPUCore = 1"], ["Core", "DSPHLE = False"], ["DSP", "EnableJIT = False"], ["DSP", "DSPThread = False"]];
const started = Date.now();
const results = await runOnDolphin({ app, folder, program: dol, settings, flag: FLAG, done: DONE }, (gdb) => gdb.read(CASES_AT, all.length));
console.log(`${golden.cases.length} cases, ${((Date.now() - started) / 1000).toFixed(1)} s`);
writeFileSync(join(folder, "results.bin"), results); // for finding out what is wrong

const theirs = golden.cases.map((_, i) => results.subarray(CASE * i, CASE * (i + 1)));
const ours = playCases(golden);
const different = golden.cases.flatMap((c, i) => (sumOf(ours[i]) === sumOf(theirs[i]) ? [] : [`${c.name}: ${whereDifferent(ours[i], theirs[i])[0]}`]));
console.log(different.length ? `DIFFERENT:\n${different.join("\n")}` : "ours does exactly the same");
writeFileSync(output, Buffer.from(Uint32Array.from(theirs.map(sumOf)).buffer));
