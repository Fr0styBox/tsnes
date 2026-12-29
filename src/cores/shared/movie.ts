/**
 * TAS movies: input recording, deterministic playback, re-records.
 *
 * == The model ==
 *
 * A movie is breathtakingly simple: the power-on state is implied by the
 * ROM (the core is deterministic — see nes.ts), so a recording is just
 * ONE BYTE PER CONTROLLER PER FRAME plus the occasional console command
 * (reset press). Replaying those bytes against a fresh console replays
 * the run bit-for-bit. Everything TAS-y is built on that:
 *
 *  - frame advance — run exactly one frame while paused, tweak input;
 *  - savestates while recording — bookmark a frame, try something, and
 *    on load the movie TRUNCATES back to that frame ("re-record"; the
 *    rerecord counter is the badge of suffering on published TASes);
 *  - playback that can be taken over at any point ("playing back your
 *    own past, then seizing the controls").
 *
 * == FM2 ==
 *
 * We import/export FCEUX's .fm2 text format, the lingua franca of NES
 * TASing. Header is key-value lines; each input record is
 *
 *   |commands|RLDUTSBA|RLDUTSBA||
 *
 * one line per frame: commands is a bit field (1 = soft reset, 2 =
 * power), then one 8-char field per port in Right/Left/Down/Up/
 * sTart/Select/B/A order, '.' meaning released. Our internal button
 * byte is A=1..Right=128 (controller.ts), so the two layouts are
 * exact bit-reverses of each other.
 */

import { md5 } from "./util/md5";

/** Console commands attachable to a frame (FM2 bit values). */
export const enum MovieCommand {
  None = 0,
  SoftReset = 1,
  Power = 2,
}

export interface MovieMeta {
  romFilename: string;
  /** MD5 of the ROM file, FM2-style ("base64:..." when exported). */
  romChecksumMd5: string;
  rerecordCount: number;
  author: string;
  /** The console it was recorded on, as Machine.hardwareText puts it, where
   *  there is more than one: the N64's save memory and paks, or which Game Boy.
   *  A game behaves differently on another one. */
  hardware?: string;
}

export class Movie {
  /** Per-frame pad words, exactly as setButtons takes them: 8 bits on the
   *  NES and Game Boy, 12 on the SNES, 32 on the N64 (buttons + analog
   *  stick). One list for each of four players; on most consoles two or three
   *  stay at 0. */
  readonly pads: readonly number[][] = [[], [], [], []];
  /** Sparse frame → command map (resets mid-movie). */
  commands = new Map<number, number>();
  meta: MovieMeta = {
    romFilename: "",
    romChecksumMd5: "",
    rerecordCount: 0,
    author: "",
  };

  get length(): number {
    return this.pads[0].length;
  }

  /** `words`: one per player. Missing ones count as 0. */
  setFrame(frame: number, words: readonly number[], cmd = MovieCommand.None): void {
    // Unsigned, full width: the N64's stick Y sign sits in bit 31.
    this.pads.forEach((pad, player) => (pad[frame] = (words[player] ?? 0) >>> 0));
    if (cmd !== MovieCommand.None) this.commands.set(frame, cmd);
    else this.commands.delete(frame);
  }

  /** Drop everything from `frame` on — the re-record primitive. */
  truncateFrom(frame: number): void {
    for (const pad of this.pads) pad.length = Math.min(pad.length, frame);
    for (const f of [...this.commands.keys()]) {
      if (f >= frame) this.commands.delete(f);
    }
  }
}

// ---- FM2 serialization -------------------------------------------------------

/** FM2 button-column order, leftmost first. */
const FM2_ORDER = "RLDUTSBA";
/** Bit value (our layout) for each FM2 column. R=0x80 ... A=0x01. */
const FM2_BITS = [0x80, 0x40, 0x20, 0x10, 0x08, 0x04, 0x02, 0x01];

function buttonsToFm2(b: number): string {
  let s = "";
  for (let i = 0; i < 8; i++) {
    s += b & FM2_BITS[i] ? FM2_ORDER[i] : ".";
  }
  return s;
}

function fm2ToButtons(field: string): number {
  let b = 0;
  for (let i = 0; i < 8 && i < field.length; i++) {
    // FCEUX treats anything but '.' and ' ' as pressed.
    if (field[i] !== "." && field[i] !== " ") b |= FM2_BITS[i];
  }
  return b;
}

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  // btoa exists in browsers; Buffer in node. Support both hosts.
  return typeof btoa === "function"
    ? btoa(bin)
    : Buffer.from(bytes).toString("base64");
}

/** Compute the FM2 romChecksum field for a ROM file's bytes. */
export function fm2Checksum(romBytes: Uint8Array): string {
  return `base64:${toBase64(md5(romBytes))}`;
}

export function exportFm2(movie: Movie): string {
  const m = movie.meta;
  const lines = [
    "version 3",
    "emuVersion 20500",
    `rerecordCount ${m.rerecordCount}`,
    "palFlag 0",
    `romFilename ${m.romFilename.replace(/\.nes$/i, "")}`,
    `romChecksum ${m.romChecksumMd5}`,
    `guid ${pseudoGuid(movie)}`,
    "fourscore 0",
    "microphone 0",
    "port0 1", // 1 = standard gamepad
    "port1 1",
    "port2 0",
    "FDS 0",
    "NewPPU 0",
    `comment author ${m.author || "tsnes"}`,
  ];
  for (let f = 0; f < movie.length; f++) {
    const cmd = movie.commands.get(f) ?? 0;
    lines.push(
      `|${cmd}|${buttonsToFm2(movie.pads[0][f])}|${buttonsToFm2(movie.pads[1][f])}||`,
    );
  }
  return lines.join("\n") + "\n";
}

/**
 * GUID derived from the movie content. Real FCEUX generates a random
 * one; the core is deterministic by contract (no Math.random), and a
 * content hash is actually more useful — identical movies collide.
 */
function pseudoGuid(movie: Movie): string {
  const bytes = new Uint8Array(movie.length * 2 + 16);
  for (let f = 0; f < movie.length; f++) {
    bytes[f * 2] = movie.pads[0][f];
    bytes[f * 2 + 1] = movie.pads[1][f];
  }
  const h = md5(bytes);
  const hex = [...h].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function importFm2(text: string): Movie {
  const movie = new Movie();
  let frame = 0;
  for (const raw of text.split(/\r?\n/)) {
    if (raw.startsWith("|")) {
      // |commands|port0|port1|port2|
      const parts = raw.split("|");
      const cmd = Number(parts[1] || "0");
      movie.setFrame(frame, [fm2ToButtons(parts[2] ?? ""), fm2ToButtons(parts[3] ?? "")], cmd);
      frame++;
    } else if (raw.includes(" ")) {
      const key = raw.slice(0, raw.indexOf(" "));
      const value = raw.slice(raw.indexOf(" ") + 1);
      if (key === "rerecordCount") movie.meta.rerecordCount = Number(value) || 0;
      else if (key === "romFilename") movie.meta.romFilename = value;
      else if (key === "romChecksum") movie.meta.romChecksumMd5 = value;
    }
  }
  return movie;
}

// ---- Recording / playback session ---------------------------------------------

export type MovieMode = "idle" | "recording" | "playing";

/**
 * Drives a Movie against the host's frame loop. The host calls exactly
 * one of these per emulated frame:
 *
 *   recording:  movieSession.record(live)  with the inputs being applied
 *   playing:    movieSession.play()        → inputs to apply
 *
 * Savestate integration: the host stores `frameIndex` with any state
 * saved while recording, and calls `rewindTo(frame)` after loading one.
 */
export class MovieSession {
  mode: MovieMode = "idle";
  movie = new Movie();
  frameIndex = 0;

  startRecording(meta: Partial<MovieMeta>): void {
    this.movie = new Movie();
    Object.assign(this.movie.meta, meta);
    this.frameIndex = 0;
    this.mode = "recording";
  }

  startPlayback(movie: Movie): void {
    this.movie = movie;
    this.frameIndex = 0;
    this.mode = "playing";
  }

  stop(): void {
    this.mode = "idle";
  }

  /** Recording: persist this frame's live inputs and advance. */
  record(pads: readonly number[], cmd = MovieCommand.None): void {
    this.movie.setFrame(this.frameIndex, pads, cmd);
    this.frameIndex++;
  }

  /** Playback: produce the recorded inputs for the next frame, or null
   *  when the movie ends (host then hands control back to the player). */
  play(): { pads: number[]; cmd: number } | null {
    if (this.frameIndex >= this.movie.length) return null;
    const f = this.frameIndex++;
    return { pads: this.movie.pads.map((pad) => pad[f]), cmd: this.movie.commands.get(f) ?? 0 };
  }

  /**
   * A savestate was loaded mid-session. While recording this is a
   * re-record: history past the bookmark is abandoned. During playback
   * it's just a seek.
   */
  rewindTo(frame: number): void {
    this.frameIndex = frame;
    if (this.mode === "recording") {
      this.movie.truncateFrom(frame);
      this.movie.meta.rerecordCount++;
    }
  }
}

// ---- The native .tsm movie format ------------------------------------------
//
// FM2 carries NES interop; for other systems (and as a self-describing
// archival format) we use a similar text shape with the pads in hex:
//
//   tsm 1
//   system snes
//   rerecordCount 12
//   romFilename smw
//   |0|0080|0000|
//
// One line per frame: |commands|p1hex|p2hex|, and |p3hex|p4hex| behind that if
// anybody used the third or fourth controller. N64 movies also have a line
// about the hardware, unless they are from before there was a choice:
//
//   hardware save=sram paks=rumble,none,none,none

export function exportTsm(movie: Movie, system: string): string {
  const m = movie.meta;
  const lines = [
    "tsm 1",
    `system ${system}`,
    `rerecordCount ${m.rerecordCount}`,
    `romFilename ${m.romFilename}`,
  ];
  if (m.hardware) lines.push(`hardware ${m.hardware}`);
  const used = movie.pads.slice(2).some((pad) => pad.some((word) => word !== 0)) ? 4 : 2;
  for (let f = 0; f < movie.length; f++) {
    const words = movie.pads.slice(0, used).map((pad) => pad[f].toString(16).padStart(4, "0"));
    lines.push(`|${movie.commands.get(f) ?? 0}|${words.join("|")}|`);
  }
  return lines.join("\n") + "\n";
}

export function importTsm(text: string): { movie: Movie; system: string } {
  const movie = new Movie();
  let system = "nes";
  let frame = 0;
  for (const raw of text.split(/\r?\n/)) {
    if (raw.startsWith("|")) {
      const parts = raw.split("|");
      const words = parts.slice(2, 6).map((word) => parseInt(word || "0", 16));
      movie.setFrame(frame++, words, Number(parts[1] ?? "0"));
    } else if (raw.startsWith("hardware ")) movie.meta.hardware = raw.slice(9).trim();
    else if (raw.startsWith("system ")) system = raw.slice(7).trim();
    else if (raw.startsWith("rerecordCount ")) {
      movie.meta.rerecordCount = Number(raw.slice(14)) || 0;
    } else if (raw.startsWith("romFilename ")) {
      movie.meta.romFilename = raw.slice(12).trim();
    }
  }
  return { movie, system };
}
