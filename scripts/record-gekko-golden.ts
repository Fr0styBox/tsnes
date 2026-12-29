/**
 * Run the processor test program (tests/gekko_golden.ts) on Dolphin, and
 * keep what it calculated for tests/gekko-golden.spec.ts.
 *
 *   npx esbuild scripts/record-gekko-golden.ts --bundle --platform=node --format=esm --outfile=<somewhere>.mjs
 *   node <somewhere>.mjs /Applications/Dolphin.app <empty folder> <output file> [lines per instruction] [FPSCR]
 *
 * Dolphin gets a settings folder of its own in the empty folder, so that
 * nobody's own settings matter or change. All results stay there as
 * results.bin; the output file only has a check number per line. Its debugger interface, made for
 * GDB, is used to start the program and to read memory when it's done.
 *
 * GDB's protocol is text over a socket: `$command#checksum`, where the
 * checksum is the sum of the characters, and the other side answers `+` for
 * "received" and then with its own `$...#..`. Needed here: `c` to go on, the
 * byte 3 to interrupt, `maddress,length` to read memory as hex digits.
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { join, resolve } from "node:path";
import { DONE, FLAG, goldenProgram, LINE, RESULTS, summaries, toDol } from "../tests/gekko_golden";

const [app, folder, output, each = "24", fpscr = "0", core = "0"] = process.argv.slice(2);
const work = resolve(folder);
const socketPath = join(work, "gdb.sock");
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const golden = goldenProgram(Number(each), Number(fpscr));
rmSync(socketPath, { force: true }); // left behind by an earlier run
mkdirSync(join(work, "user", "Config"), { recursive: true });
writeFileSync(join(work, "test.dol"), toDol(golden));
writeFileSync(join(work, "user", "Config", "Dolphin.ini"), `[Analytics]
Enabled = False
PermissionAsked = True
[AutoUpdate]
UpdateTrack =
[Core]
CPUCore = ${core}
GFXBackend = Null
AccurateNaNs = True
[DSP]
Backend = No Audio Output
[General]
GDBSocket = ${socketPath}
[Interface]
ConfirmStop = False
UsePanicHandlers = False
`);

/** One end of the conversation. */
class Debugger {
  private received = "";
  private waiting: (() => void) | null = null;
  constructor(private readonly socket: Socket) {
    socket.setEncoding("latin1");
    socket.on("data", (d) => {
      this.received += d;
      this.waiting?.();
    });
  }
  private send(command: string): void {
    const sum = [...command].reduce((n, c) => n + c.charCodeAt(0), 0) & 255;
    this.socket.write(`$${command}#${sum.toString(16).padStart(2, "0")}`);
  }
  private async answer(ms: number): Promise<string> {
    const end = Date.now() + ms;
    for (;;) {
      const m = /\$([^#]*)#[0-9a-f]{2}/i.exec(this.received);
      if (m) {
        this.received = this.received.slice(m.index + m[0].length);
        this.socket.write("+");
        return m[1];
      }
      const rest = end - Date.now();
      if (rest <= 0) throw new Error(`Dolphin doesn't answer; so far: "${this.received.slice(0, 200)}"`);
      await Promise.race([new Promise<void>((r) => (this.waiting = r)), sleep(rest)]);
    }
  }
  async ask(command: string): Promise<string> {
    this.send(command);
    return this.answer(5000);
  }
  goOn(): void {
    this.send("c");
  }
  /** Dolphin reports the stop twice, with an empty message in between: wait
   *  for the first, give the rest time to arrive, and forget it all. */
  async interrupt(): Promise<void> {
    this.socket.write("\x03");
    await this.answer(5000);
    await sleep(300);
    this.received = "";
    this.socket.write("+");
  }
  async read(address: number, length: number): Promise<Buffer> {
    const parts: Buffer[] = [];
    for (let at = 0; at < length; at += 1024) {
      const n = Math.min(1024, length - at);
      const hex = await this.ask(`m${(address + at).toString(16)},${n.toString(16)}`);
      const bytes = Buffer.from(hex, "hex");
      if (bytes.length !== n) throw new Error(`reading ${(address + at).toString(16)}: "${hex.slice(0, 40)}"`);
      parts.push(bytes);
    }
    return Buffer.concat(parts);
  }
}

const dolphin = spawn(join(app, "Contents/MacOS/Dolphin"), ["-u", join(work, "user"), "-b", "-e", join(work, "test.dol")], {
  stdio: ["ignore", "inherit", "inherit"],
});
try {
  for (let i = 0; !existsSync(socketPath); i++) {
    if (i > 100 || dolphin.exitCode !== null) throw new Error("Dolphin didn't open its debugger socket");
    await sleep(200);
  }
  await sleep(300);
  const socket = createConnection(socketPath);
  await new Promise<void>((ok, fail) => socket.once("connect", ok).once("error", fail));
  const gdb = new Debugger(socket);
  console.log("connected:", await gdb.ask("?"));
  const start = Date.now();
  for (;;) {
    gdb.goOn();
    await sleep(1000);
    await gdb.interrupt();
    if ((await gdb.read(FLAG, 4)).readUInt32BE(0) === DONE) break;
    if (Date.now() - start > 60_000) throw new Error(`not done; pc ${await gdb.ask("p40")}`);
  }
  const results = await gdb.read(RESULTS, golden.lines * LINE);
  writeFileSync(join(work, "results.bin"), results); // all of it, for finding out what is wrong
  writeFileSync(output, summaries(golden, (at) => results.readUInt32BE(at)));
  console.log(`${golden.lines} results`);
  socket.destroy();
} finally {
  dolphin.kill();
}
