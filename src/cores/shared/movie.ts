/**
 * TAS movies: recording input, playing it back deterministically, and
 * re-recording.
 *
 * == How it works ==
 *
 * The ROM alone determines the power-on state, because the core is
 * deterministic (see nes.ts). So a recording only consists of the buttons of
 * each controller for each frame (one byte on the NES), plus an occasional
 * console command such as a reset. Feeding those to a fresh console repeats the
 * run bit for bit. The TAS features build on that:
 *
 * - frame advance: while paused, change the input and run a single frame;
 * - savestates while recording: save at some frame and try something out.
 *   Loading the state cuts the movie back to that frame. This is a "re-record",
 *   and published TASes say how many of them they took;
 * - playback that can be taken over at any point, to continue from there
 *   yourself.
 *
 * == FM2 ==
 *
 * We import and export .fm2, the text format of FCEUX, which is the common
 * format for NES TASes. The header consists of key-value lines. Each input
 * record is
 *
 *   |commands|RLDUTSBA|RLDUTSBA||
 *
 * one line per frame. commands is a bit field (1 = soft reset, 2 = power). Then
 * comes one 8-character field per port, in the order
 * Right/Left/Down/Up/sTart/Select/B/A, where '.' means released. Our own button
 * byte is A=1..Right=128 (controller.ts), so the two layouts have their bits in
 * opposite order.
 *
 * TAS（ツールアシストスピードラン）のムービー: 入力の記録、決定的な再生、録り
 * 直し。
 *
 * == しくみ ==
 *
 * コアは決定的なので（nes.ts を参照）、電源投入時の状態は ROM だけで決まる。
 * だから、記録するのは、フレームごとの各コントローラーのボタン（NES
 * （ファミコン）なら 1 バイト）と、ときどき入るリセットなどの操作だけでよい。
 * それを電源投入直後の本体に順に与えれば、1 ビットも違わず同じプレイが再現さ
 * れる。TAS の機能は、すべてこの上に作られている。
 *
 * - コマ送り: 一時停止したまま入力を変え、1 フレームだけ進める
 * - 記録中のステートセーブ: あるフレームで保存し、いろいろ試す。ステートを
 *   読み込むと、ムービーはそのフレームまで切り詰められる。これが「録り直し」
 *   （re-record）で、公開される TAS にはその回数が載る
 * - 再生の引き継ぎ: 再生中の好きなところから、自分で操作を続けられる
 *
 * == FM2 ==
 *
 * FCEUX のテキスト形式（.fm2）を読み書きできる。NES の TAS で広く使われている
 * 形式。ヘッダには「キー 値」の行が並ぶ。入力の記録は次の形で、
 *
 *   |commands|RLDUTSBA|RLDUTSBA||
 *
 * 1 フレームが 1 行になる。commands はビットの組（1 = ソフトリセット、2 = 電源
 * の入れ直し）。その後に、ポートごとに 8 文字の欄が続く。順番は右(R)/左(L)/下
 * (D)/上(U)/スタート(T)/セレクト(S)/B/A で、「.」は押されていないことを表す。
 * このエミュレーターのボタンのバイトは、A=1 から Right=128 まで
 * （controller.ts）なので、ビットの並びはちょうど逆になる。
 */

import { md5 } from "./util/md5";

/** Console commands attachable to a frame (FM2 bit values).
 *  フレームに付けられる、本体への操作（値は FM2 のビット）。 */
export const enum MovieCommand {
  None = 0,
  SoftReset = 1,
  Power = 2,
}

export interface MovieMeta {
  romFilename: string;
  /** MD5 of the ROM file, FM2-style ("base64:..." when exported).
   *  ROM ファイルの MD5。FM2 の形式（書き出すときは"base64:..."）。 */
  romChecksumMd5: string;
  rerecordCount: number;
  author: string;
  /** The console it was recorded on, as Machine.hardwareText puts it, where
   *  there is more than one: the N64's save memory and paks, which Game Boy, or
   *  the Game Boy Advance's save memory and BIOS. A game behaves differently on
   *  another one.
   *  記録したときのゲーム機の構成。Machine.hardwareText の形で入れる。構成が 1
   *  つではない機種にだけある。N64 ではセーブメモリとパック、ゲームボーイでは
   *  どちらの本体か、ゲームボーイアドバンスではセーブメモリと BIOS。構成が違う
   *  と、ゲームの動作も変わる。 */
  hardware?: string;
}

export class Movie {
  /** Per-frame pad words, exactly as setButtons takes them: 8 bits on the
   *  NES and Game Boy, 10 on the Game Boy Advance, 12 on the SNES, 32 on the
   *  N64 (buttons + analog stick). One list for each of four players; on most
   *  consoles two or three stay at 0.
   *  フレームごとのパッドの値。setButtons に渡すものと同じで、NES とゲーム
   *  ボーイは 8 ビット、ゲームボーイアドバンスは 10 ビット、SNES（スーパー
   *  ファミコン）は 12 ビット、N64 は 32 ビット（ボタンと 3D スティック）。4 人分
   *  のリストがあり、ほとんどの機種では 2 つか 3 つが 0 のまま。 */
  readonly pads: readonly number[][] = [[], [], [], []];
  /** The same for what doesn't fit into one word: on the GameCube, the C stick and how far
   *  the shoulder buttons are pressed. 0 on all other consoles.
   *  1 ワードに入りきらない分。ゲームキューブの C スティックと、L・R ボタンの押し込み量。ほか
   *  のゲーム機では 0。 */
  readonly more: readonly number[][] = [[], [], [], []];
  /** Sparse frame → command map (resets mid-movie).
   *  フレーム → 操作。操作のあるフレームだけが入る（途中のリセットなど）。 */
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

  /** `words`: one per player. Missing ones count as 0.
   *  `words`: プレイヤーごとに 1 つ。足りない分は 0 とみなす。 */
  setFrame(frame: number, words: readonly number[], cmd = MovieCommand.None, more: readonly number[] = []): void {
    // Unsigned, full width: the N64's stick Y sign sits in bit 31.
    // 符号なしで、全ビットを残す。N64 のスティックの Y 方向の符号は、ビット 31
    // にある。
    this.pads.forEach((pad, player) => (pad[frame] = (words[player] ?? 0) >>> 0));
    this.more.forEach((pad, player) => (pad[frame] = (more[player] ?? 0) >>> 0));
    if (cmd !== MovieCommand.None) this.commands.set(frame, cmd);
    else this.commands.delete(frame);
  }

  /** Drop everything from `frame` on. This is what a re-record does.
   *  `frame` 以降をすべて捨てる。録り直しのときに使う。 */
  truncateFrom(frame: number): void {
    for (const pad of [...this.pads, ...this.more]) pad.length = Math.min(pad.length, frame);
    for (const f of [...this.commands.keys()]) {
      if (f >= frame) this.commands.delete(f);
    }
  }
}

// ---- FM2 serialization / FM2 の読み書き --------------------------------------

/** FM2 button-column order, leftmost first. / FM2 のボタンの列の順番。左端から。 */
const FM2_ORDER = "RLDUTSBA";
/** Bit value (our layout) for each FM2 column. R=0x80 ... A=0x01.
 *  FM2 の各列に対応する、このエミュレーターでのビット値。R=0x80 ... A=0x01。 */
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
    // FCEUX は、'.'と' '以外の文字をすべて「押されている」とみなす。
    if (field[i] !== "." && field[i] !== " ") b |= FM2_BITS[i];
  }
  return b;
}

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  // btoa exists in browsers; Buffer in node. Support both hosts.
  // btoa はブラウザに、Buffer は node にある。どちらでも動くようにする。
  return typeof btoa === "function"
    ? btoa(bin)
    : Buffer.from(bytes).toString("base64");
}

/** Compute the FM2 romChecksum field for a ROM file's bytes.
 *  ROM ファイルのバイト列から、FM2 の romChecksum の値を計算する。 */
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
    "port0 1", // 1 = standard gamepad / 1 = 標準のパッド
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
 * A GUID derived from the content of the movie. The real FCEUX generates a
 * random one, but the core has to be deterministic (no Math.random). A hash of
 * the content is also more useful, because identical movies get the same GUID.
 *
 * ムービーの内容から作る GUID。本物の FCEUX は乱数で作るが、コアは決定的
 * でなければならない（Math.random は使わない）。内容のハッシュなら、同じ
 * ムービーは同じ GUID になるので、そのほうが便利でもある。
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

// ---- Recording / playback session / 記録と再生のセッション --------------------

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
 *
 * ムービーを、ホストのフレームごとのループにつなぐ。ホストは、エミュレートする
 * 1 フレームごとに、次のどちらか 1 つを呼ぶ。
 *
 *   記録中:  movieSession.record(live)  その時の入力を渡す
 *   再生中:  movieSession.play()        → 使うべき入力が返る
 *
 * ステートセーブとの連携: ホストは、記録中に保存するステートに `frameIndex` を
 * 添えておき、読み込んだ後に `rewindTo(frame)` を呼ぶ。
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

  /** Recording: persist this frame's live inputs and advance.
   *  記録中: このフレームの入力を保存して、次へ進む。 */
  record(pads: readonly number[], cmd = MovieCommand.None, more: readonly number[] = []): void {
    this.movie.setFrame(this.frameIndex, pads, cmd, more);
    this.frameIndex++;
  }

  /** Playback: produce the recorded inputs for the next frame, or null
   *  when the movie ends (host then hands control back to the player).
   *  再生中: 次のフレームの、記録された入力を返す。ムービーが終わっていれば
   *  null（ホストはプレイヤーに操作を返す）。 */
  play(): { pads: number[]; more: number[]; cmd: number } | null {
    if (this.frameIndex >= this.movie.length) return null;
    const f = this.frameIndex++;
    const { pads, more, commands } = this.movie;
    return { pads: pads.map((pad) => pad[f]), more: more.map((pad) => pad[f]), cmd: commands.get(f) ?? 0 };
  }

  /**
   * A savestate was loaded during a session. While recording, this is a
   * re-record: everything after the saved frame is dropped. During playback it
   * only moves the position.
   *
   * セッションの途中でステートが読み込まれた。記録中なら録り直しで、保存した
   * フレームより後の記録は捨てる。再生中なら、再生位置が移るだけ。
   */
  rewindTo(frame: number): void {
    this.frameIndex = frame;
    if (this.mode === "recording") {
      this.movie.truncateFrom(frame);
      this.movie.meta.rerecordCount++;
    }
  }
}

// ---- The native .tsm movie format / 独自のムービー形式（.tsm） -------------
// FM2 is for exchanging NES movies with other programs. For the other systems
// (and as a format for archiving that describes itself) we use similar text,
// with the pads in hex:
//
//   tsm 1
//   system snes
//   rerecordCount 12
//   romFilename smw
//   |0|0080|0000|
//
// One line per frame: |commands|p1hex|p2hex|, and |p3hex|p4hex| behind that if
// anybody used the third or fourth controller. A GameCube controller has two
// numbers of 8 digits (cores/gamecube/pad.ts). They stand together, without
// anything in between. N64 and Game Boy Advance movies also have a line about
// the hardware, unless they are from before there was a choice:
//
//   hardware save=sram paks=rumble,none,none,none
//   hardware saves=flash128 bios=own
//
// FM2 は、NES のムービーをほかのプログラムとやり取りするためのもの。ほかの機種
// では（また、それだけで内容がわかる保存用の形式としても）、パッドの値を 16
// 進数で書く、似た形のテキストを使う。
//
//   tsm 1
//   system snes
//   rerecordCount 12
//   romFilename smw
//   |0|0080|0000|
//
// 1 フレームが 1 行: |commands|p1hex|p2hex|。3 つ目か 4 つ目のコントローラーが
// 使われていれば、その後に|p3hex|p4hex|が続く。ゲームキューブのコントローラーの値は
// 8 桁の数 2 つからなり（cores/gamecube/pad.ts）、間に何も入れずに続けて書く。N64 と
// ゲームボーイアドバンスのムービーには、ハードウェアの構成を表す行もある（構成を選べ
// なかった頃のものにはない）。
//
//   hardware save=sram paks=rumble,none,none,none
//   hardware saves=flash128 bios=own

export function exportTsm(movie: Movie, system: string): string {
  const m = movie.meta;
  const lines = [
    "tsm 1",
    `system ${system}`,
    `rerecordCount ${m.rerecordCount}`,
    `romFilename ${m.romFilename}`,
  ];
  if (m.hardware) lines.push(`hardware ${m.hardware}`);
  const any = (lists: readonly number[][]): boolean => lists.some((pad) => pad.some((word) => word !== 0));
  const used = any([...movie.pads.slice(2), ...movie.more.slice(2)]) ? 4 : 2;
  const wide = any(movie.more);
  const hex = (word: number, digits: number): string => word.toString(16).padStart(digits, "0");
  for (let f = 0; f < movie.length; f++) {
    const words = movie.pads.slice(0, used).map((pad, i) => (wide ? hex(pad[f], 8) + hex(movie.more[i][f], 8) : hex(pad[f], 4)));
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
      const fields = parts.slice(2, 6);
      const words = fields.map((word) => parseInt(word.slice(0, 8) || "0", 16));
      const more = fields.map((word) => parseInt(word.slice(8) || "0", 16));
      movie.setFrame(frame++, words, Number(parts[1] ?? "0"), more);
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
