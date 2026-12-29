/**
 * Run a small program of ours on Dolphin and look at the memory afterwards.
 * For recording what the original hardware's software does, to compare our
 * own with it. Dolphin is only run here; none of its code is used.
 *
 * Dolphin gets a settings folder of its own, so that nobody's own settings
 * matter or change. Its debugger interface, made for GDB, is used to start
 * the program and to read memory when it's done.
 *
 * GDB's protocol is text over a socket: `$command#checksum`, where the
 * checksum is the sum of the characters, and the other side answers `+` for
 * "received" and then with its own `$...#..`. Needed here: `?` for "why did you
 * stop?", which is how to begin, `c` to go on, the byte 3 to interrupt,
 * `maddress,length` to read memory as hex digits, `p40` for a register.
 *
 * Nobody tells us when the program is done. It writes a certain number to a
 * certain address then, and we stop it every second to look.
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { join, resolve } from "node:path";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export interface Run {
  /** The app. */
  app: string;
  /** Where to put its settings and the program. */
  folder: string;
  program: Uint8Array;
  /** Lines for its settings: [section, line], besides those that are always
   *  needed. */
  settings: [string, string][];
  /** The program is done when this address has this value. */
  flag: number;
  done: number;
  /** How long to wait for that, at most. 60 if it isn't given. */
  seconds?: number;
}

/** One end of the conversation. */
export class Debugger {
  /** Text that has arrived and wasn't used yet. */
  private received = "";
  /** Wakes up who waits for more. */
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
  /** The next answer, without what is around it. Waits at most `ms`. */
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
  /** Send a command that has an answer. */
  async ask(command: string): Promise<string> {
    this.send(command);
    return this.answer(5000);
  }
  /** Let the program run. The answer only comes when it stops again. */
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
  /** Read memory, 1 KB at a time. The program has to be stopped. */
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

/** Run it to the end, then let `look` read what it needs. */
export async function runOnDolphin<T>(run: Run, look: (gdb: Debugger) => Promise<T>): Promise<T> {
  const work = resolve(run.folder);
  const socketPath = join(work, "gdb.sock");
  rmSync(socketPath, { force: true }); // left behind by an earlier run
  mkdirSync(join(work, "user", "Config"), { recursive: true });
  writeFileSync(join(work, "test.dol"), run.program);
  // Ask nothing, draw nothing, make no sound, and open the debugger's socket.
  const lines: [string, string][] = [
    ["Analytics", "Enabled = False"], ["Analytics", "PermissionAsked = True"], ["AutoUpdate", "UpdateTrack ="],
    ["Core", "GFXBackend = Null"], ["DSP", "Backend = No Audio Output"], ["General", `GDBSocket = ${socketPath}`],
    ["Interface", "ConfirmStop = False"], ["Interface", "UsePanicHandlers = False"], ...run.settings,
  ];
  // The file wants the lines of a section together, below its name.
  const sections = [...new Set(lines.map(([section]) => section))];
  const text = sections.map((name) => `[${name}]\n${lines.filter(([s]) => s === name).map(([, line]) => `${line}\n`).join("")}`).join("");
  writeFileSync(join(work, "user", "Config", "Dolphin.ini"), text);

  const dolphin = spawn(join(run.app, "Contents/MacOS/Dolphin"), ["-u", join(work, "user"), "-b", "-e", join(work, "test.dol")], {
    stdio: ["ignore", "inherit", "inherit"],
  });
  try {
    // With a socket set, Dolphin waits for a debugger before it runs anything.
    for (let i = 0; !existsSync(socketPath); i++) {
      if (i > 100 || dolphin.exitCode !== null) throw new Error("Dolphin didn't open its debugger socket");
      await sleep(200);
    }
    await sleep(300);
    const socket = createConnection(socketPath);
    await new Promise<void>((ok, fail) => socket.once("connect", ok).once("error", fail));
    const gdb = new Debugger(socket);
    await gdb.ask("?");
    const start = Date.now();
    for (;;) {
      gdb.goOn();
      await sleep(1000);
      await gdb.interrupt();
      if ((await gdb.read(run.flag, 4)).readUInt32BE(0) === run.done) break;
      if (Date.now() - start > 1000 * (run.seconds ?? 60)) throw new Error(`not done; pc ${await gdb.ask("p40")}`);
    }
    const result = await look(gdb);
    socket.destroy();
    return result;
  } finally {
    dolphin.kill();
  }
}
