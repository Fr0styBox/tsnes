/**
 * The emulation host: owns the running console and the loop that runs it in
 * real time.
 *
 * == Pacing ==
 *
 * The NES produces 60.0988 video frames/s and 1789773 audio cycles/s. The
 * display refreshes at 60/120/144 Hz, and the audio device consumes 48 kHz as
 * measured by its own crystal. We can't be locked to both, so we follow the
 * audio: a skipped video frame is invisible, but an audio underrun is heard as
 * a crackle. On every display tick (requestAnimationFrame) the loop looks at
 * how much audio is still waiting to be played, and runs one frame, or two when
 * the buffer is low, or none when it is full. The buffer level serves as the
 * clock, so drift never accumulates. How full it is kept depends on how long
 * frames take here; see AUDIO_LOW.
 *
 * Before audio is unlocked (autoplay policy: it needs a user gesture), and
 * during fast-forward, where we outrun the speaker on purpose, a plain time
 * accumulator paces us instead.
 *
 * == Two kinds of console ==
 *
 * The NES, SNES, Game Boy and Game Boy Advance run right here, inside the
 * display tick. The N64 runs in a worker (n64-server.ts says why and how), so for
 * it the loop only orders frames, and they come back when they are done. The
 * pacing is the same; frames on order count as audio that is already there. Two
 * may be on order at a time, so that the worker can go straight on to the next
 * one after a slow frame. With plugins it is one: they expect the console to
 * stand still while they look at it, and their input to be in the very next
 * frame.
 *
 * The GameCube also runs in a worker, but draws in another one, straight to the
 * screen (gamecube/remote-gamecube.ts). So its frames have no reason to wait
 * for the display's tick. Each is ordered at the moment when the sound needs
 * it: see orderPunctually(). Less sound has to be waiting that way, so one
 * hears and sees earlier what one does.
 *
 * エミュレーションのホスト。動いているゲーム機を持ち、それを実時間で動かす
 * ループを受け持つ。
 *
 * == 速度の調整 ==
 *
 * NES は映像を毎秒 60.0988 フレーム、音声を毎秒 1789773 サイクル分作る。一方、
 * ディスプレイは 60/120/144 Hz で更新され、音声デバイスは自分の水晶振動子を基準
 * に 48 kHz で音を消費する。両方に同時に合わせることはできないので、音のほうに
 * 合わせる。映像が 1 フレーム抜けても見た目にはわからないが、音のバッファ切れは
 * プツッというノイズになって聞こえるからだ。そこでループは、画面の更新
 * （requestAnimationFrame）のたびに、再生待ちの音がどれだけ残っているかを
 * 調べる。通常は 1 フレーム、残りが少なければ 2 フレーム実行し、たまりすぎてい
 * れば何も実行しない。バッファの残量そのものを時計として使うので、ずれは蓄積
 * しない。どのくらいためておくかは、この端末で 1 フレームにかかる時間で決まる。
 * AUDIO_LOW を参照。
 *
 * 音を出せるようになる前（ブラウザの自動再生の制限で、ユーザーの操作が必要）
 * と、わざと再生より速く進める早送りの間は、代わりに経過時間を積算して速度を
 * 決める。
 *
 * == 2 種類のゲーム機 ==
 *
 * NES、SNES、ゲームボーイ、ゲームボーイアドバンスは、画面の更新の処理の中で、
 * このスレッドで直接動く。N64 はワーカーで動く（理由と仕組みは n64-server.ts を
 * 参照）ので、ループはフレームを依頼するだけで、できあがると結果が返ってくる。
 * 速度の決め方は同じで、依頼中のフレームは、すでに音があるものとして数える。同時
 * に依頼できるのは 2 フレームまで。遅いフレームの後でも、ワーカーが待たずに次へ
 * 進めるようにするためだ。プラグインが動いているときは 1 フレームだけにする。
 * プラグインは、調べている間はゲーム機が止まっていて、自分の入力がすぐ次の
 * フレームに反映されることを前提にしているからだ。
 *
 * ゲームキューブもワーカーで動くが、描画はさらに別のワーカーが画面に直接行う
 * （gamecube/remote-gamecube.ts）。そのため、フレームを画面の更新に合わせて待つ
 * 理由がない。音が必要になる時点で 1 フレームずつ依頼する（orderPunctually()を
 * 参照）。こうすると、ためておく音が少なくて済み、操作の結果が早く画面と音に
 * 表れる。
 */

import { createMachine, gameName, parseHardware, romSystem, type SystemFiles } from "../cores/factory";
import type { Shades } from "../cores/gameboy/ppu/palette";
import { isOriginalBios } from "../cores/gba/hardware";
import {
  type Feature, type HardwareChoice, type Machine, type MachineHandle, type Player, PLAYERS, PORTS,
} from "../cores/machine";
import {
  exportFm2,
  exportTsm,
  fm2Checksum,
  importFm2,
  importTsm,
  Movie,
  MovieCommand,
  MovieSession,
} from "../cores/shared/movie";
import { AudioPlayer } from "./audio";
import { describeSpeed, measureSpeed } from "./benchmark";
import { download } from "./download";
import { VideoExporter, videoSize } from "./export/exporter";
import { isMonitorMode, Monitor, type MonitorMode } from "./monitor";
import { DEFAULT_BINDINGS, Input, restoreBindings, type AllBindings } from "./input";
import { isUsed, type PadState, playersIn, type ShownInputs } from "./input-viewer";
import type { FrameReply } from "./n64-server";
import type { DiscInfo } from "./gamecube/discs";
import { RemoteGameCube } from "./gamecube/remote-gamecube";
import type { Look } from "./gamecube/renderer";
import type { GameSource } from "./gamecube/session";
import { InputOverrides, type PluginHostBridge } from "./plugins/api";
import type { PictureArea } from "./plugins/overlay";
import { RemoteN64, WorkerFailure } from "./remote-n64";
import { Rumble } from "./rumble";
import { GAMECUBE_SETTINGS, GBA_BIOS, sha256Hex, Storage } from "./storage";
import { Video } from "./video";
import { type FilterId, isFilterFor, type Screen } from "./filters";

// Frame rate comes from the machine (Machine.nominalFps): 60.0988 for
// NES/SNES, 60 or in European games 50 for the N64, 59.73 for the Game Boy and
// the Game Boy Advance.
// フレームレートはゲーム機から得る（Machine.nominalFps）。NES と SNES は
// 60.0988、N64 は 60、ヨーロッパ版のゲームでは 50、ゲームボーイとゲームボーイ
// アドバンスは 59.73。

/**
 * Hysteresis band for the audio buffer, in seconds. While the buffer level is
 * inside the band, the loop runs one emulated frame per display tick, which
 * gives the smoothest motion. It only corrects (with 2 frames, or 0) when drift
 * takes the level out of the band. On a 60 Hz display the NES's 60.0988 fps
 * drains ~1.6 ms/s, so there is a double frame about every 10 s, instead of
 * constant switching back and forth.
 *
 * The bottom of the band is AUDIO_LOW plus the time the slowest recent frame
 * took to emulate, because nothing refills the buffer meanwhile. N64 games
 * often do all their work in every other frame, so a frame can take 30 ms or
 * more even when the average is well within budget.
 *
 * 音声バッファの残量の許容範囲（秒）。ヒステリシスを持たせるためのもの。残量が
 * この範囲にある間は、画面の更新 1 回につき 1 フレームを実行する。これが最も
 * 滑らかに動く。ずれがたまって範囲の外に出たときだけ、2 フレームか 0 フレームで
 * 補正する。60 Hz のディスプレイでは、NES が 60.0988 fps なので残量が毎秒約 1.6
 * ms ずつ減っていく。そのため、2 フレーム実行するのはおよそ 10 秒に 1 回で
 * 済み、絶えず行ったり来たりすることはない。
 *
 * 範囲の下限は、AUDIO_LOW に、最近のフレームのうち最も遅かったものの
 * エミュレーション時間を足した値。その間はバッファが補充されないため。N64 の
 * ゲームは 1 フレームおきにまとめて処理することが多く、平均では十分に間に合って
 * いても、1 フレームに 30 ms 以上かかることがある。
 */
const AUDIO_LOW = 0.03;
const AUDIO_BAND = 0.06;
/** With punctual frames (GameCube), the least that is waiting. The audio
 *  thread doesn't start before it has 40 ms, so below that, it and the game
 *  would wait for each other forever.
 *  フレームを必要な時点で依頼する場合（ゲームキューブ）に、最低限ためておく音の
 *  量。オーディオスレッドは 40 ms たまるまで再生を始めないので、それより少ない
 *  と、オーディオスレッドとゲームが互いに待ち続けてしまう。 */
const PUNCTUAL_LOW = 0.05;
/** Longest frame to allow for: a bigger buffer means later sound.
 *  考慮するフレーム時間の上限。バッファを大きくすると、その分だけ音が遅れる。 */
const MAX_FRAME_ALLOWANCE = 0.1;
/** How fast a slow frame is forgotten: halves in ~140 frames.
 *  遅いフレームの影響が薄れる速さ。約 140 フレームで半分になる。 */
const ALLOWANCE_DECAY = 0.995;
/** Most emulated frames per rAF tick, so that a device that is too slow doesn't
 *  get further and further behind.
 *  requestAnimationFrame 1 回あたりに実行するフレーム数の上限。処理が追いつか
 *  ない端末で、遅れがどんどん膨らむのを防ぐ。 */
const MAX_FRAMES_PER_TICK = 5;

/** The part of a worker's answer that is used here.
 *  ワーカーからの返事のうち、ここで使う部分。 */
type FrameDone = Pick<FrameReply, "ms" | "sound"> & Partial<Pick<FrameReply, "picture">> & { busy: number };

export type HostState = "empty" | "running" | "paused";

/** Where a game's save memory is stored. With a kind of memory that the
 *  player chose, somewhere else: its contents mean nothing to the usual kind,
 *  and must not replace them.
 *  ゲームのセーブ用メモリの保存先。プレイヤーがメモリの種類を選んだ場合は、別の
 *  場所に保存する。その内容は通常の種類のメモリとしては意味をなさず、通常の
 *  セーブデータを上書きしてはならないため。 */
function batteryKey(romHash: string, { save, saveType }: HardwareChoice): string {
  const chosen = save ?? saveType;
  return chosen ? `${romHash}:${chosen}` : romHash;
}

/** Tells a cartridge what time it is. (getTimezoneOffset is in minutes, and
 *  positive to the west, where the clocks are behind.)
 *  カートリッジに現在の時刻を伝える。（getTimezoneOffset の単位は分で、時計が
 *  遅れている西側が正の値になる） */
function setWallClock(machine: Machine): void {
  const now = new Date();
  machine.setWallClock?.(now.getTime() / 1000, -now.getTimezoneOffset() * 60);
}

export class EmuHost {
  /** The console, if it runs on this thread...
   *  このスレッドで動いている場合のゲーム機。 */
  private local: Machine | null = null;
  /** ...or if it doesn't. At most one of the two is there.
   *  別のスレッドで動いている場合のゲーム機。local と remote のうち、存在するの
   *  は多くても一方だけ。 */
  private remote: RemoteN64 | RemoteGameCube | null = null;
  romName = "";
  romHash = "";
  state: HostState = "empty";
  /** Multiplier for fast-forward (1 = realtime). / 早送りの倍率（1 が通常の速度）。 */
  speed = 1;
  /** Transient status line for the UI ("State 2 saved", ...).
   *  画面に一時的に表示するお知らせ（"State 2 saved"など）。 */
  notice = "";
  /**
   * Is the console's save memory the player's own, to be put in storage?
   * Not once it was switched on for a movie: that starts with empty save
   * memory, and storing it would erase the player's saves. It stays that way
   * after the movie, until the game is opened again.
   *
   * セーブ用メモリの中身がプレイヤー自身のもので、保存してよいかどうか。
   * ムービーのために電源を入れ直した後は false になる。ムービーは空のセーブ用
   * メモリで始まるので、保存するとプレイヤーのセーブデータが消えてしまう。
   * ムービーが終わっても false のままで、ゲームを開き直すと元に戻る。
   */
  savesKept = true;
  // Writes save RAM to storage every few seconds.
  // 数秒ごとにセーブ用 RAM をストレージに書き込む。
  private batteryTimer: ReturnType<typeof setInterval> | null = null;
  /** The save memory that was stored last. A worker sends a new copy when
   *  something was saved, so the same one again means: nothing new.
   *  最後に保存したセーブ用メモリ。ワーカーは何かがセーブされると新しいコピーを
   *  送ってくる。同じものが来たら、変化がないということ。 */
  private stored: Uint8Array | null = null;
  /** What the player chose for this game (hardware.tsx).
   *  このゲームに対してプレイヤーが選んだ設定（hardware.tsx）。 */
  hardware: HardwareChoice = {};
  /** The picture filter for each kind of screen. What makes a TV game look
   *  right is wrong for a handheld.
   *  画面の種類ごとの映像フィルタ。テレビのゲームに合うものは、携帯機には合わ
   *  ない。 */
  private readonly filters: Record<Screen, FilterId> = { tv: "off", lcd: "off" };
  /** What belongs to a console, for all of its games.
   *  ゲーム機の側に属し、そのすべてのゲームに共通のもの。 */
  private files: SystemFiles = {};
  private readonly rumble = new Rumble();

  /** TAS recording/playback state. / TAS の記録と再生の状態。 */
  readonly movieSession = new MovieSession();
  /** Makes videos from movies, in the background.
   *  ムービーから、バックグラウンドで動画を作る。 */
  readonly exporter = new VideoExporter();

  /** Show the controllers over the game (input-viewer.ts)?
   *  ゲームの上にコントローラーを表示するか（input-viewer.ts）。 */
  inputsShown = false;
  /** What each controller said in the last frame, whoever pressed the buttons:
   *  the player, a plugin or a movie.
   *  直前のフレームでの、各コントローラーの値。押したのがプレイヤーでも、プラグイン
   *  でも、ムービーでもよい。 */
  private pads: PadState[] = [];
  /** Players to show: the first, and those who have pressed something.
   *  表示するプレイヤー。1 人目と、何か押したことのあるプレイヤー。 */
  private players: readonly number[] = [0];

  /** Plugin integration: one-shot input overrides, and what the PluginManager
   *  is told. It is only called while the console stands still, so that plugins
   *  can read memory. Without plugins, these do nothing.
   *  プラグインとの接続部分。1 回限りの入力の上書きと、PluginManager への通知が
   *  ある。通知は、プラグインがメモリを読めるように、ゲーム機が止まっている間に
   *  だけ行う。プラグインがなければ何もしない。 */
  readonly pluginOverrides = new InputOverrides();
  onPluginFrame: () => void = () => {};
  onPluginRomLoad: () => void = () => {};
  onPluginStateLoad: () => void = () => {};
  /** A new picture is shown. / 新しい画像が表示された。 */
  onPluginDraw: () => void = () => {};
  /** Plugins still have to hear of a state that was loaded.
   *  ステートが読み込まれたことを、まだプラグインに伝えていない。 */
  private untoldState = false;
  pluginsActive: () => boolean = () => false;

  /** Leave out pictures when the N64 can't keep up, or in fast-forward. Not
   *  exact, so it is off unless chosen, and never applies to movies.
   *  N64 の処理が追いつかないときや早送りのときに、描画を省く。正確さが失われる
   *  ので、選ばれない限りオフ。ムービーには決して適用しない。 */
  fastMode = false;

  /** The GameCube's pictures: smoother edges, and rows mixed as on the console. Both are
   *  explained in gamecube/renderer.ts.
   *  ゲームキューブの画像の設定。輪郭を滑らかにする機能と、本体と同じように行を混ぜる機能。
   *  どちらも gamecube/renderer.ts に説明がある。 */
  antialias = false;
  flickerFilter = false;

  private romBytes: Uint8Array | null = null;
  /** ... or its disc, to start it again.
   *  ディスクの場合。もう一度始めるために持っておく。 */
  private disc: { source: GameSource; info: DiscInfo } | null = null;
  private pendingMovieCmd = MovieCommand.None;
  /** Savestate bookmarks taken during a TAS session. They are only kept in
   *  memory, because they carry a movie frame index, which means nothing after
   *  the session.
   *  TAS の作業中に付けた、ステートセーブのブックマーク。ムービーのフレーム番号
   *  を含み、作業が終わると意味がなくなるので、メモリ上にしか置かない。 */
  private tasSlots = new Map<number, { state: Uint8Array | Promise<Uint8Array>; frame: number }>();

  readonly audio = new AudioPlayer();
  readonly video: Video;
  private rafId = 0;
  // Without audio to pace us: milliseconds of emulation still owed.
  // 音で速度を決められないときに使う。まだ実行していないエミュレーション時間
  // （ミリ秒）。
  private timeDebt = 0;
  private lastTime = 0;
  /** When the display last ticked. / 画面が最後に更新された時刻。 */
  private lastTick = 0;
  private frameCounter = 0;
  private fpsWindowStart = 0;
  fps = 0;
  /** Average time spent emulating one frame, in ms. Full speed needs
   *  this comfortably under 16.6; if fps is low while this is too, the
   *  bottleneck is elsewhere.
   *  1 フレームのエミュレーションにかかった平均時間（ms）。通常の速度で動かすに
   *  は、16.6 を余裕を持って下回る必要がある。これが小さいのに fps が低いなら、
   *  原因は別のところにある。 */
  frameMs = 0;
  private workMs = 0;
  /** What the player can have shown over the game (monitor-view.tsx).
   *  ゲームの上に表示できる計測値（monitor-view.tsx）。 */
  readonly monitor = new Monitor();
  /** For a console on this thread, what the page itself does with each frame,
   *  in milliseconds. Totals, like a console's meters().
   *  このスレッドで動くゲーム機の場合に、ページ自身がフレームごとに行う処理の時
   *  間（ミリ秒）。ゲーム機の meters()と同じく累計。 */
  private readonly pageTimes = { plugins: 0, drawing: 0 };
  /** Seconds the slowest recent frame took (see AUDIO_LOW).
   *  最近のフレームのうち、最も遅かったものにかかった秒数（AUDIO_LOW を参照）。 */
  private frameAllowance = 0;
  /** Frames that are due but not ordered from the worker yet.
   *  実行すべき時期が来たが、まだワーカーに依頼していないフレームの数。 */
  private due = 0;
  /** Frames ordered since the last one whose picture will be shown.
   *  画像を表示する予定の直近のフレームの後に依頼したフレームの数。 */
  private unshown = 0;
  /** For the next frame that has to be punctual.
   *  次のフレームを時間どおりに依頼するためのタイマー。 */
  private alarm: ReturnType<typeof setTimeout> | undefined;
  /** GameCube: what it's doing before the game can start, and how to stop it.
   *  ゲームキューブ: ゲームが始まる前に行っている処理の説明と、それを止める
   *  方法。 */
  starting = "";
  private stopStarting: (() => void) | null = null;
  /** Frames still on order when the game was paused: not to be heard.
   *  一時停止した時点で、まだ依頼中だったフレームの数。その音は鳴らさない。 */
  private stragglers = 0;
  /** Times the sound broke off since the game was opened, and how many
   *  seconds of playing (at normal speed) that covers.
   *  ゲームを開いてから音が途切れた回数と、その対象になった再生時間（通常の速度
   *  での秒数）。 */
  soundGaps = 0;
  soundSeconds = 0;
  private gapsSeen = 0;
  private gapsSeenAt = 0;
  /** Result of the last measureSpeed(), or its progress.
   *  最後の measureSpeed()の結果、または途中経過。 */
  speedReport = "";
  /** The machine being measured. It waits meanwhile.
   *  速度を測定しているゲーム機。その間は待っている。 */
  private measured: Machine | RemoteN64 | null = null;

  private drainBuf = new Float32Array(16384);

  /** UI change notification (Preact re-render hook).
   *  画面表示の更新が必要になったことの通知（Preact に再描画させるための
   *  フック）。 */
  onChange: () => void = () => {};

  constructor(
    canvas: HTMLCanvasElement,
    readonly input: Input,
  ) {
    this.video = new Video(canvas);
    this.video.onLayout = () => {
      if (this.state !== "running") this.onPluginDraw();
    };
    this.video.onForeignSize = () => this.applyLook();
    this.exporter.onChange = () => {
      // The panel that also says this may be closed by now.
      // 同じことを表示するパネルは、もう閉じられているかもしれない。
      if (this.exporter.failed) this.setNotice(this.exporter.result, 15_000);
      else this.onChange();
    };
    this.loop = this.loop.bind(this);
    // Don't lose battery saves to a closed tab.
    // タブを閉じたときに、バッテリーバックアップのセーブデータを失わないように
    // する。
    document.addEventListener("visibilitychange", () => {
      // Nothing runs while the page is hidden, so that time doesn't count.
      // ページが隠れている間は何も動かないので、その時間は数えない。
      this.countGaps(document.hidden);
      if (document.hidden) {
        void this.flushBattery();
        void this.snapshotSession();
      } else {
        this.audio.resume();
      }
    });
    void this.restoreSettings();
  }

  // ---- settings / 設定 -----------------------------------------------------

  private async restoreSettings(): Promise<void> {
    const s = await Storage.loadSetting<{
      bindings?: AllBindings | AllBindings["nes"];
      volume?: number;
      muted?: boolean;
      overscan?: boolean;
      filter?: string;
      lcdFilter?: string;
      fastMode?: boolean;
      monitor?: string;
      antialias?: boolean;
      flickerFilter?: boolean;
      inputs?: boolean;
    }>("prefs");
    if (!s) return;
    if (s.bindings) {
      if ("nes" in s.bindings && "snes" in s.bindings) {
        // Merge over defaults so systems added since the prefs were
        // saved (n64) keep their default maps.
        // 初期設定の上に重ねる。こうすると、設定を保存した後に追加されたゲーム
        // 機（n64）は、初期設定のキー割り当てのままになる。
        this.input.bindings = restoreBindings(s.bindings as Partial<AllBindings>);
      } else {
        // Older prefs, from when the NES was the only console, hold a flat NES
        // map. Convert it.
        // NES しかなかった頃に保存された設定には、NES のキー割り当てだけが直接
        // 入っている。今の形式に変換する。
        this.input.bindings = {
          ...structuredClone(DEFAULT_BINDINGS),
          nes: s.bindings as AllBindings["nes"],
        };
      }
    }
    if (s.volume !== undefined) this.audio.setVolume(s.volume);
    if (s.muted !== undefined) this.audio.setMuted(s.muted);
    if (s.overscan !== undefined) this.video.setOverscan(s.overscan);
    if (isFilterFor("tv", s.filter)) this.filters.tv = s.filter;
    if (isFilterFor("lcd", s.lcdFilter)) this.filters.lcd = s.lcdFilter;
    this.applyFilter();
    this.fastMode = s.fastMode ?? false;
    this.antialias = s.antialias ?? false;
    this.flickerFilter = s.flickerFilter ?? false;
    if (isMonitorMode(s.monitor)) this.applyMonitor(s.monitor);
    this.inputsShown = s.inputs ?? false;
    this.onChange();
  }

  /** Remember the preferences for the next visit.
   *  次に開いたときのために、設定を保存する。 */
  persistSettings(): void {
    void Storage.saveSetting("prefs", {
      bindings: this.input.bindings,
      volume: this.audio.volume,
      muted: this.audio.muted,
      overscan: this.video.overscan,
      filter: this.filters.tv,
      lcdFilter: this.filters.lcd,
      fastMode: this.fastMode,
      monitor: this.monitor.mode,
      antialias: this.antialias,
      flickerFilter: this.flickerFilter,
      inputs: this.inputsShown,
    });
  }

  showInputs(on: boolean): void {
    this.inputsShown = on;
    this.persistSettings();
    this.onChange();
  }

  setFastMode(on: boolean): void {
    this.fastMode = on;
    this.persistSettings();
    this.onChange();
  }

  /** What the running game was made to be seen on.
   *  今のゲームが、どんな画面で見る前提で作られているか。 */
  get screen(): Screen {
    return this.machine?.lcdGap === undefined ? "tv" : "lcd";
  }

  setMonitor(mode: MonitorMode): void {
    this.applyMonitor(mode);
    this.persistSettings();
    this.onChange();
  }

  /** Also needed for a new console. (One in a worker is told with each frame:
   *  see orderFrame().)
   *  新しいゲーム機にしたときも必要。（ワーカーで動くものには、フレームごとに伝
   *  える。orderFrame()を参照。） */
  private applyMonitor(mode = this.monitor.mode): void {
    this.monitor.mode = mode;
    this.monitor.restart();
    const { local } = this;
    if (local && "stopwatch" in local) local.stopwatch = mode === "full" ? () => performance.now() : null;
  }

  setFilter(filter: FilterId): void {
    this.filters[this.screen] = filter;
    this.applyFilter();
    this.persistSettings();
    this.onChange();
  }

  setLook(look: Partial<Pick<Look, "antialias" | "flickerFilter">>): void {
    Object.assign(this, look);
    this.applyLook();
    this.persistSettings();
    this.onChange();
  }
  /** (The filter is the one for TV sets, even while a game for a handheld is still on the
   *  screen: the GameCube is told before it takes that one's place.)
   *  （フィルタはテレビ用のもの。携帯機のゲームがまだ画面に出ていても同じ。ゲームキュー
   *  ブには、入れ替わる前に伝えるため。） */
  private get look(): Look {
    const { antialias, flickerFilter, filters } = this;
    const [width, height] = this.video.foreignSize;
    return { antialias, flickerFilter, filter: filters.tv, width, height };
  }
  /** Tell whoever draws for the GameCube. / ゲームキューブの描画担当に伝える。 */
  private applyLook(): void {
    if (this.remote instanceof RemoteGameCube) this.remote.setLook(this.look);
  }

  private applyFilter(): void {
    const filter = this.filters[this.screen];
    if (this.video.filter === filter) return;
    try {
      this.video.setFilter(filter);
    } catch (e) {
      this.filters[this.screen] = "off";
      console.warn(e);
      this.setNotice("this browser can't show picture filters");
    }
    this.applyLook();
  }

  get machine(): MachineHandle | null {
    return this.remote ?? this.local;
  }

  /** Is there a game, and can its console do this?
   *  ゲームが開かれていて、そのゲーム機がこの機能に対応しているか。 */
  can(feature: Feature): boolean {
    return !!this.machine && !this.machine.lacks?.has(feature);
  }

  /** Build a console around a ROM, on another thread if it is an N64.
   *  Throws if the ROM is no good.
   *  ROM からゲーム機を組み立てる。N64 なら別のスレッドで動かす。ROM に問題が
   *  あれば例外を投げる。 */
  private async build(
    bytes: Uint8Array,
    name: string,
    battery: Uint8Array | null,
    hardware: HardwareChoice,
  ): Promise<Machine | RemoteN64> {
    // "?threads=off" is for comparing the two, and for finding bugs.
    // "?threads=off"は、2 つの動かし方を比べるときと、バグを探すときに使う。
    const threads = new URLSearchParams(location.search).get("threads") !== "off";
    if (threads && romSystem(bytes, name) === "n64") {
      try {
        // Vite recognizes this exact form and bundles the worker's code.
        // Vite はこの書き方を認識して、ワーカーのコードをバンドルする。
        const worker = new Worker(new URL("./n64-worker.ts", import.meta.url), { type: "module" });
        return await RemoteN64.start(worker, bytes, battery, crossOriginIsolated, hardware);
      } catch (e) {
        if (!(e instanceof WorkerFailure)) throw e;
        console.warn("the N64 has to run on the page:", e.message);
      }
    }
    const machine = createMachine(bytes, name, hardware, this.files);
    // Battery-backed games expect their save RAM present from boot.
    // バッテリーバックアップのあるゲームは、起動した時点でセーブ用 RAM にデータ
    // があることを前提にしている。
    if (battery) machine.loadBattery(battery);
    setWallClock(machine);
    return machine;
  }

  /** Make `machine` the one that is running.
   *  `machine` を、動かすゲーム機として設定する。 */
  private install(machine: Machine | RemoteN64 | RemoteGameCube): void {
    this.remote?.stop();
    this.remote = this.local = null;
    // A worker that was stopped while measuring never answers. The new
    // machine must not wait for that.
    // 測定中に止められたワーカーは、返事をよこさない。新しいゲーム機がそれを
    // 待つことがないようにする。
    this.measured = null;
    this.speedReport = "";
    if (machine instanceof RemoteN64 || machine instanceof RemoteGameCube) {
      this.remote = machine;
      machine.onFrame = (frame: FrameDone) => this.frameDone(frame);
      machine.onCrash = (message) => this.crashed(message);
      if (machine instanceof RemoteGameCube) {
        machine.onSaved = () => void this.saved(machine);
        machine.onCheatFailed = (message) => this.setNotice(message, 10_000);
      }
    } else {
      this.local = machine;
    }
    this.applyMonitor();
    this.connectAudio();
  }

  private connectAudio(): void {
    if (!this.audio.ready) return;
    this.remote?.setAudio(this.audio.ring, this.audio.sampleRate);
    this.local?.setSampleRate(this.audio.sampleRate);
  }

  /**
   * Start a game: build a console around the ROM, restore its battery save,
   * and connect picture, sound and input to it.
   *
   * ゲームを始める。ROM からゲーム機を組み立て、バッテリーバックアップの
   * セーブデータを復元し、映像、音、入力をつなぐ。
   */
  async loadRom(bytes: Uint8Array, name: string): Promise<void> {
    this.cancelStart();
    // Loading a ROM always comes from a user gesture, so this is a safe moment
    // to unlock audio. It comes first, because browsers soon forget that there
    // was a gesture.
    // ROM の読み込みは必ずユーザーの操作から始まるので、ここなら確実に音を
    // 出せるようになる。ブラウザは操作があったことをすぐに忘れるので、最初に
    // 行う。
    void this.audio.init().then(() => this.connectAudio());
    // What the game now running saved in the last few seconds isn't stored
    // yet. Wait for it: this may be the same game again, about to look for it.
    // 今動いているゲームが直前の数秒間にセーブした内容は、まだ保存されてい
    // ない。保存が終わるまで待つ。同じゲームを開き直して、すぐにそのデータを
    // 読みに来る場合があるため。
    await this.flushBattery();
    // Saves are keyed by content hash, so renamed files keep their data.
    // セーブデータは ROM の内容のハッシュ値をキーにして保存するので、ファイル名
    // を変えてもデータは引き継がれる。
    const hash = await sha256Hex(bytes);
    const hardware = (await Storage.loadSetting<HardwareChoice>(`hardware:${hash}`)) ?? {};
    const battery = (await Storage.loadBattery(batteryKey(hash, hardware))) ?? null;
    this.files = { gbaBios: await Storage.loadSetting<Uint8Array | null>(GBA_BIOS) };
    const machine = await this.build(bytes, name, battery, hardware);

    this.romBytes = bytes;
    this.disc = null;
    this.begin(machine, name, hash, hardware);
    if (this.rememberSession) void Storage.saveSetting("lastRom", { name, bytes });
  }

  /**
   * Start a GameCube game. Its disc is never loaded as a whole: `source` is
   * the file, or a copy that is kept in the browser (gamecube/discs.ts).
   * Returns false if cancelStart() was called before it was ready.
   *
   * ゲームキューブのゲームを始める。ディスク全体を読み込むことはない。`source`
   * はファイルそのものか、ブラウザに保存してあるコピー（gamecube/discs.ts）。
   * 準備が終わる前に cancelStart()が呼ばれると false を返す。
   */
  async loadDisc(source: GameSource, info: DiscInfo): Promise<boolean> {
    void this.audio.init().then(() => this.connectAudio());
    this.cancelStart();
    let cancelled = false;
    this.stopStarting = () => (cancelled = true);
    await this.flushBattery();
    // Two machines at once would be too much for a phone, and the start takes
    // some seconds.
    // スマートフォンでは、2 台を同時に動かすのは負荷が大きすぎる。しかも起動に
    // は数秒かかる。
    if (this.state === "running") this.togglePause();
    // The new game draws on a canvas that stays hidden until it's ready. The
    // last game is still there meanwhile, in case the player cancels.
    // 新しいゲームは、準備ができるまで隠したままの canvas に描画する。
    // プレイヤーがキャンセルしたときのために、その間も前のゲームは残しておく。
    const canvas = this.video.createForeign();
    let machine: RemoteGameCube;
    try {
      machine = await RemoteGameCube.start(
        source, canvas, this.look,
        (text) => {
          this.starting = text;
          this.onChange();
        },
        (stop) => {
          this.stopStarting = () => {
            cancelled = true;
            stop();
          };
          if (cancelled) stop(); // while the save was being written
                                 // セーブデータの書き込み中にキャンセルされた場合
        },
      );
    } catch (e) {
      canvas.remove();
      if (cancelled) return false;
      this.starting = "";
      throw e;
    }
    this.starting = "";
    this.stopStarting = null;
    this.romBytes = null;
    this.disc = { source, info };
    this.begin(machine, info.title, machine.hash, {}, canvas);
    if (this.rememberSession) {
      // A page can't open a picked file again by itself on the next visit. So
      // there is only something to continue if the disc is kept here.
      // 次に開いたとき、ページは以前選ばれたファイルを自分で開き直せない。
      // そのため、続きから遊べるのは、ディスクがこの端末に保存してある場合
      // だけ。
      // (A program from a .dol file is small, so it's stored like a ROM.)
      // （.dol ファイルのプログラムは小さいので、ROM と同じように保存する。）
      const again = typeof source === "object" && ("kept" in source || "program" in source);
      void Storage.saveSetting("lastRom", again ? { name: info.title, disc: info, source } : null);
    }
    if (machine.warning) this.setNotice(machine.warning, 15_000);
    return true;
  }

  /** Stop getting a GameCube game ready. / ゲームキューブのゲームの準備を中止する。 */
  cancelStart(): void {
    this.stopStarting?.();
    this.stopStarting = null;
    this.starting = "";
  }

  /** How the GameCube's pictures are doing. They don't pass through here.
   *  ゲームキューブの描画の状況。描画した画像はここを通らない。 */
  get drawingReport(): string {
    return this.remote instanceof RemoteGameCube ? this.remote.drawingReport : "";
  }

  /** The machine is ready: put it in the place of the last one.
   *  ゲーム機の準備ができた。前のゲーム機と入れ替える。 */
  private begin(
    machine: Machine | RemoteN64 | RemoteGameCube, name: string, hash: string, hardware: HardwareChoice, canvas: HTMLCanvasElement | null = null,
  ): void {
    // Once more, for anything the last one saved while this one was being built.
    // もう一度保存する。新しいゲーム機を組み立てている間に、前のゲームがセーブ
    // した分のため。
    void this.flushBattery();
    this.install(machine);
    this.savesKept = true;
    this.input.setSystem(machine.system);
    this.video.showForeign(canvas, machine.displayAspect);
    if (!canvas) this.video.configure(machine.screenWidth, machine.screenHeight, machine.displayAspect);
    this.applyFilter();
    this.romName = name;
    this.romHash = hash;
    this.hardware = hardware;
    this.stored = null;
    this.state = "running";
    this.restartPacing();
    this.frameAllowance = 0;
    this.countGaps(false);
    this.soundGaps = this.soundSeconds = 0;
    this.notice = "";
    this.movieSession.stop();
    this.movieSession.movie = new Movie(); // the last one was for another game / 前のムービーは別のゲームのもの
    this.forgetInputs();
    this.tasSlots.clear();

    // Flush battery RAM on a timer + when the tab goes to background.
    // バッテリーバックアップの RAM は、一定時間ごとと、タブが背後に回ったときに
    // 保存する。
    if (this.batteryTimer) clearInterval(this.batteryTimer);
    // (An N64 game may turn out to save to a Controller Pak at any time. The
    // GameCube says so when a game has saved, and needs no timer: see saved().)
    // （N64 のゲームは、いつコントローラパックにセーブし始めるかわからない。
    // ゲームキューブはゲームがセーブしたときに知らせてくるので、タイマーは要ら
    // ない。saved()を参照。）
    this.batteryTimer = machine.batteryRam() || machine.system === "n64"
      ? setInterval(() => {
          void this.flushBattery();
          // Keep the two in step, or continuing could bring back an old
          // state and overwrite a newer in-game save with it. (N64
          // states are too big to write every few seconds.)
          // 2 つの保存データの時点をそろえておく。そうしないと、続きから始めた
          // ときに古いステートが読み込まれ、それより新しいゲーム内の
          // セーブデータを上書きしてしまうおそれがある。（N64 のステートは
          // 大きいので、数秒ごとには書き込めない。）
          if (machine.system !== "n64") void this.snapshotSession();
        }, 5000)
      : null;

    if (!this.rafId) this.rafId = requestAnimationFrame(this.loop);
    this.untoldState = false;
    this.onPluginRomLoad();
    this.onChange();
  }

  /** What plugins may use of the host (see plugins/api.ts).
   *  ホストの機能のうち、プラグインが使えるもの（plugins/api.ts を参照）。 */
  pluginBridge(): PluginHostBridge {
    return {
      getMachine: () => this.machine,
      romName: () => this.romName,
      romHash: () => this.romHash,
      isPaused: () => this.state === "paused",
      pause: () => {
        if (this.state === "running") this.togglePause();
      },
      resume: () => {
        if (this.state === "paused") this.togglePause();
      },
      frameAdvance: () => this.frameAdvance(),
      setSpeed: (s) => this.setSpeed(s),
      reset: () => this.reset(),
      movieSession: () => this.movieSession,
      tasRecord: () => this.startRecording(),
      tasStop: () => this.stopMovie(),
      tasPlayFm2: (text) => this.importMovie(text),
      tasExportFm2: () => exportFm2(this.movieSession.movie),
      overrides: this.pluginOverrides,
      picture: () => this.pictureArea(),
    };
  }

  private pictureArea(): PictureArea | null {
    const { machine } = this;
    return machine && { ...this.video.pictureBox(), columns: machine.screenWidth, rows: machine.screenHeight };
  }

  /** What the input viewer has to draw, if it is on. (Pictures of an N64 may
   *  come up to two frames after the buttons that belong to them. In a video they
   *  are exact.)
   *  入力ビューアーがオンのとき、描くべきもの。（N64 の画像は、対応するボタンより最大
   *  で 2 フレーム遅れて表示されることがある。動画では正確に一致する。） */
  get shownInputs(): ShownInputs | null {
    const picture = this.inputsShown ? this.pictureArea() : null;
    return picture && { system: this.machine!.system, pads: this.pads, players: this.players, picture };
  }

  private forgetInputs(players: readonly number[] = [0]): void {
    this.pads = [];
    this.players = players;
  }

  /** Some cartridges for the Game Boy and the Game Boy Advance have a clock,
   *  which stands still while the game is paused or the page is hidden, and is
   *  wrong after loading an old savestate. This sets it right. Not during and
   *  after movies: those begin at a fixed time, as with everything else in the
   *  cartridge.
   *  ゲームボーイとゲームボーイアドバンスのカートリッジには、時計が付いたものが
   *  ある。一時停止中やページが隠れている間は止まっていて、古いステートを読み込ん
   *  だ後は時刻が合わない。ここで正しい時刻にする。ムービーの間と、その後には行わ
   *  ない。ムービーは、カートリッジのほかの部分と同じように、時計も決まった時刻
   *  から始まる。 */
  private tellTime(): void {
    if (this.savesKept && this.local) setWallClock(this.local);
  }

  async flushBattery(): Promise<void> {
    this.tellTime();
    const battery = this.machine?.batteryRam();
    if (!battery || !this.romHash || !this.savesKept) return;
    if (this.remote && battery === this.stored) return;
    this.stored = battery;
    await Storage.saveBattery(batteryKey(this.romHash, this.hardware), battery);
  }

  /** A GameCube game has saved. That doesn't happen often, so it's stored at
   *  once.
   *  ゲームキューブのゲームがセーブした。頻繁には起こらないので、すぐに保存
   *  する。 */
  private async saved({ settings }: RemoteGameCube): Promise<void> {
    this.onChange();
    if (settings && this.savesKept) await Storage.saveSetting(GAMECUBE_SETTINGS, settings);
    await this.flushBattery();
    // Continuing must not bring back a memory card from before this.
    // 後で「続きから」を選んだとき、これより前のメモリーカードに戻ってはならない。
    await this.snapshotSession();
  }

  /** The GameCube's memory card, and the game that's running.
   *  ゲームキューブのメモリーカードと、動いているゲーム。 */
  get memoryCard(): { card: Uint8Array; gameId: string } | null {
    return this.remote instanceof RemoteGameCube ? this.remote : null;
  }

  /** Use another memory card for this game from now on, and start it anew:
   *  games don't expect that somebody writes to a card but themselves.
   *  以後、このゲームで別のメモリーカードを使い、ゲームを最初から始める。ゲーム
   *  は、自分以外の誰かがカードに書き込むことを想定していないため。 */
  async replaceCard(card: Uint8Array): Promise<void> {
    const { disc } = this;
    if (!disc || !this.memoryCard) return;
    if (this.state === "running") this.togglePause();
    this.savesKept = false; // or what the game does now would overwrite it
                            // こうしないと、今のゲームの動作でカードが上書きされてしまう
    await Storage.saveBattery(batteryKey(this.romHash, this.hardware), card);
    await this.loadDisc(disc.source, disc.info);
  }

  /** Give this game other save hardware or paks from now on, or another Game
   *  Boy, and start it anew: games look only once, when they start, at what
   *  there is.
   *  以後、このゲームに別のセーブ用ハードウェアやパック、またはもう一方のゲーム
   *  ボーイを使い、ゲームを最初から始める。ゲームが接続されているものを調べるの
   *  は、起動時の 1 回だけなので。 */
  async setHardware(hardware: HardwareChoice): Promise<void> {
    if (!this.romBytes || this.movieSession.mode !== "idle") return;
    // Before the setting changes, for the old kind of save memory.
    // 設定を変える前に、元の種類のセーブ用メモリとして保存する。
    await this.flushBattery();
    await Storage.saveSetting(`hardware:${this.romHash}`, hardware);
    await this.loadRom(this.romBytes, this.romName);
  }

  /** How the first Game Boy's screen looks, for this game. The game doesn't
   *  notice, so it just goes on.
   *  このゲームでの、初代ゲームボーイの画面の色。ゲームは気づかないので、その
   *  まま続く。 */
  setShades(shades: Shades): void {
    this.hardware = { ...this.hardware, shades };
    void Storage.saveSetting(`hardware:${this.romHash}`, this.hardware);
    this.local?.setShades?.(shades);
    this.present();
    this.onChange();
  }

  /** Nintendo's BIOS for the Game Boy Advance, if the player has opened one.
   *  プレイヤーが開いた、ゲームボーイアドバンス用の任天堂の BIOS。なければ
   *  null。 */
  get gbaBios(): Uint8Array | null {
    return this.files.gbaBios ?? null;
  }

  /** Use that from now on, or ours again (null), and start the game anew.
   *  以後それを使う。null なら自作のものに戻す。ゲームは最初から始まる。 */
  async setGbaBios(file: Uint8Array | null): Promise<void> {
    if (this.movieSession.mode !== "idle") return;
    if (file && !isOriginalBios(file)) {
      this.setNotice("this is not the BIOS of a Game Boy Advance", 6000);
      return;
    }
    await Storage.saveSetting(GBA_BIOS, file);
    if (this.romBytes) await this.loadRom(this.romBytes, this.romName);
  }

  // ---- continue where you left off (phone UI) / 続きから遊ぶ（スマートフォン用の画面） ---

  /** Phones discard background tabs at will. When set, keep the ROM and
   *  a running snapshot (state slot 0) so the session can be continued.
   *  スマートフォンは、背後にあるタブを自由に破棄する。これが true のときは、
   *  ROM と動作中のスナップショット（ステートのスロット 0）を残し、続きから
   *  遊べるようにする。 */
  rememberSession = false;

  private async snapshotSession(): Promise<void> {
    if (!this.rememberSession || !this.machine || !this.can("states") || this.movieSession.mode !== "idle") return;
    if (!this.savesKept) return; // states contain save memory, too / ステートにもセーブ用メモリが含まれる
    const { romHash } = this;
    await Storage.saveState(romHash, 0, await this.machine.saveState());
  }

  /** Name of the ROM that continueSession() would load.
   *  continueSession()が読み込む ROM の名前。 */
  async lastSession(): Promise<string | null> {
    return (await Storage.loadSetting<{ name: string } | null>("lastRom"))?.name ?? null;
  }

  async continueSession(): Promise<void> {
    const rom = await Storage.loadSetting<{ name: string; bytes: Uint8Array } | { name: string; disc: DiscInfo; source?: GameSource } | null>("lastRom");
    if (!rom) return;
    if ("disc" in rom) {
      if (!(await this.loadDisc(rom.source ?? { kept: rom.disc.key }, rom.disc))) return;
      const state = await Storage.loadState(this.romHash, 0);
      // A state from an older version of the emulator is refused before it changes anything:
      // then the game goes on from power-on.
      // 古いバージョンのエミュレーターのステートは、何も変えないうちに拒否される。その場合は、
      // 電源投入からそのまま続ける。
      if (state) await this.enterState(state).catch((e) => console.warn(e));
      return;
    }
    const state = await Storage.loadState(await sha256Hex(rom.bytes), 0);
    await this.loadRom(rom.bytes, rom.name);
    if (!state) return;
    try {
      await this.enterState(state);
    } catch {
      // Saved by an older version of the emulator: start from power-on.
      // エミュレーターの古い版で保存されたもの。電源投入から始める。
      await this.loadRom(rom.bytes, rom.name);
    }
  }

  // ---- savestates / ステートセーブ -------------------------------------------

  async saveStateSlot(slot: number): Promise<void> {
    if (!this.machine || !this.can("states")) return;
    if (this.movieSession.mode !== "idle") {
      // TAS bookmarks live in memory and remember their movie frame.
      // TAS のブックマークはメモリ上に置き、ムービーのフレーム番号も覚えて
      // おく。
      this.tasSlots.set(slot, {
        state: this.machine.saveState(),
        frame: this.movieSession.frameIndex,
      });
      this.setNotice(`bookmark ${slot} @ frame ${this.movieSession.frameIndex}`);
      return;
    }
    const { romHash } = this;
    try {
      await Storage.saveState(romHash, slot, await this.machine.saveState());
      this.setNotice(`state ${slot} saved`);
    } catch (e) {
      // For example, no space left. / たとえば、空き容量がない場合。
      this.setNotice(`state ${slot} couldn't be saved: ${e instanceof Error ? e.message : String(e)}`, 10_000);
    }
  }

  async loadStateSlot(slot: number): Promise<void> {
    if (!this.machine || !this.can("states")) return;
    if (this.movieSession.mode !== "idle") {
      const entry = this.tasSlots.get(slot);
      if (!entry) {
        this.setNotice(`bookmark ${slot} is empty`);
        return;
      }
      // Anything ordered from now on comes after the load, so the movie can
      // go back right away.
      // これ以降に依頼するフレームはすべて読み込みの後に実行されるので、
      // ムービーはすぐに戻してよい。
      const loaded = this.machine.loadState(entry.state);
      // When recording, this drops everything after that frame, which counts as
      // a re-record.
      // 記録中の場合、そのフレームより後はすべて捨てられ、録り直しとして数え
      // られる。
      this.movieSession.rewindTo(entry.frame);
      this.restartPacing();
      await loaded;
      this.stateLoaded();
      this.setNotice(
        this.movieSession.mode === "recording"
          ? `re-record from frame ${entry.frame} (#${this.movieSession.movie.meta.rerecordCount})`
          : `seeked to frame ${entry.frame}`,
      );
      return;
    }
    const data = await Storage.loadState(this.romHash, slot);
    if (!data) {
      this.setNotice(`state ${slot} is empty`);
      return;
    }
    try {
      await this.enterState(data);
      this.setNotice(`state ${slot} loaded`);
    } catch (e) {
      // It may be from an older version. / 古いバージョンのものかもしれない。
      this.setNotice(`state ${slot} couldn't be loaded: ${e instanceof Error ? e.message : String(e)}`, 10_000);
    }
  }

  private async enterState(data: Uint8Array): Promise<void> {
    await this.machine!.loadState(data);
    this.tellTime();
    this.restartPacing();
    this.stateLoaded();
  }

  /** Show what the player has loaded, and tell plugins.
   *  プレイヤーが読み込んだ状態を表示し、プラグインに伝える。 */
  private stateLoaded(): void {
    // A worker may be at the next frame already, and write to memory. Then
    // frameDone() tells them.
    // ワーカーはもう次のフレームに進んでいて、メモリに書き込んでいるかもしれな
    // い。その場合は frameDone()が伝える。
    const busy = this.remote !== null && this.remote.inFlight > 0;
    this.untoldState = busy;
    if (!busy) this.onPluginStateLoad();
    this.present();
    if (this.remote && !busy) this.onPluginDraw();
  }

  /** What to call files that belong to this game. A disc's title may have letters that a
   *  file name can't.
   *  このゲームのファイルに付ける名前。ディスクのタイトルには、ファイル名に使えない文字が
   *  入っていることがある。 */
  private get fileName(): string {
    return gameName(this.romName).replace(/[\\/:*?"<>|]+/g, " ").trim();
  }

  /** Download the current state as a file, to keep it or to use it in another
   *  browser.
   *  現在のステートをファイルとしてダウンロードする。保管したり、別のブラウザで
   *  使ったりできる。 */
  async exportState(): Promise<void> {
    if (!this.machine) return;
    download(await this.machine.saveState(), `${this.fileName}.tsnes-state`);
  }

  async importState(bytes: Uint8Array): Promise<void> {
    if (!this.machine) return;
    await this.enterState(bytes);
    this.setNotice("state imported");
  }

  private setNotice(text: string, ms = 2500): void {
    this.notice = text;
    this.onChange();
    setTimeout(() => {
      if (this.notice === text) {
        this.notice = "";
        this.onChange();
      }
    }, ms);
  }

  togglePause(): void {
    if (!this.machine) return;
    this.countGaps();
    this.state = this.state === "paused" ? "running" : "paused";
    this.restartPacing();
    this.onChange();
  }

  setSpeed(s: number): void {
    this.countGaps();
    this.speed = s;
    this.restartPacing();
    this.onChange();
  }

  /** Bring soundGaps up to date. Call it before anything that changes
   *  whether gaps count; `count` false leaves out the time since then.
   *  soundGaps を最新の値にする。音切れを数えるかどうかの条件が変わる前に、必ず
   *  呼ぶこと。`count` が false なら、前回から今までの分を除く。 */
  private countGaps(count = true): void {
    const { gaps } = this.audio;
    const now = performance.now();
    if (count && this.state === "running" && !this.measuring && this.audioPaced) {
      this.soundGaps += gaps - this.gapsSeen;
      this.soundSeconds += (now - this.gapsSeenAt) / 1000;
    }
    this.gapsSeen = gaps;
    this.gapsSeenAt = now;
  }

  /** The game stops, starts or jumps: forget what was due and what was
   *  going to be heard.
   *  ゲームが止まる、始まる、または別の時点に飛ぶ。実行する予定だったフレーム
   *  と、鳴らす予定だった音を忘れる。 */
  private restartPacing(): void {
    this.timeDebt = 0;
    this.lastTime = 0;
    this.due = 0;
    this.unshown = 0;
    this.stragglers = this.state === "paused" || this.measuring ? (this.remote?.inFlight ?? 0) : 0;
    this.audio.flush();
    clearTimeout(this.alarm);
  }

  reset(): void {
    if (!this.machine) return;
    if (this.movieSession.mode === "recording") {
      // The press belongs to the movie: replay must reset here too.
      // このリセットもムービーの一部。再生するときも、ここでリセットしなければ
      // ならない。
      this.pendingMovieCmd |= MovieCommand.SoftReset;
    }
    this.machine.reset();
  }

  /** Is a measurement running? The game then waits, even if it isn't paused:
   *  the two would slow each other down, which spoils the figures, and the
   *  sound would only stutter.
   *  測定中かどうか。測定中は、一時停止していなくてもゲームを待たせる。同時に
   *  動かすと互いに遅くなって数値が狂い、音も途切れるだけなので。 */
  get measuring(): boolean {
    return this.measured !== null;
  }

  /** Time the game from this point on, on a copy of the machine; the
   *  real one waits and then continues as if nothing happened.
   *  今の時点から先のゲームの速度を、ゲーム機のコピーを使って測る。本物のほうは
   *  待っていて、終わると何事もなかったように続きから動く。 */
  async measureSpeed(): Promise<void> {
    const machine = this.remote instanceof RemoteGameCube ? null : (this.remote ?? this.local);
    if (!machine || !this.romBytes || this.measuring) return;
    this.countGaps();
    this.measured = machine;
    this.restartPacing();
    this.speedReport = "measuring…";
    this.onChange();
    let result: string;
    try {
      // Fast mode only leaves out pictures when it has to. To show what that
      // is worth, measure as if it had to all the time.
      // 高速モードが描画を省くのは、必要なときだけ。その効果を示すため、常に
      // 省く必要があるものとして測る。
      const skip = this.fastMode ? 1 : 0;
      if (machine instanceof RemoteN64) {
        result = await machine.measureSpeed(skip);
      } else {
        const copy = createMachine(this.romBytes, this.romName, machine.hardware, this.files);
        copy.loadState(machine.saveState());
        if (this.audio.ready) copy.setSampleRate(this.audio.sampleRate);
        copy.skipPictures?.(skip);
        // The pauses let the page react to the player.
        // 途中で間を置くことで、ページがプレイヤーの操作に反応できる。
        const report = await measureSpeed(copy, 300, () => new Promise((done) => setTimeout(done)));
        result = describeSpeed(report, copy.nominalFps());
      }
      if (skip && machine.system === "n64") result += " · fast mode, every other picture left out";
    } catch (e) {
      result = `could not measure: ${e instanceof Error ? e.message : String(e)}`;
    }
    if (this.measured !== machine) return; // another game was opened meanwhile / その間に別のゲームが開かれた
    this.speedReport = result;
    this.countGaps();
    this.measured = null;
    this.restartPacing();
    this.onChange();
  }

  /** Run a single frame, then stay paused. Most of the work on a TAS is done
   *  with this.
   *  1 フレームだけ実行し、一時停止のままにする。TAS の作業の大半はこれで
   *  進める。 */
  frameAdvance(): void {
    if (!this.machine || this.measuring) return;
    this.countGaps();
    this.state = "paused";
    this.due = 0;
    if (this.remote) {
      this.orderFrame(true); // frameDone() shows it / 表示するのは frameDone()
    } else {
      this.runOneFrame(true);
      this.present();
    }
    this.onChange();
  }

  /**
   * Everything that decides what the next frame will do: collect the input,
   * record or replay it, press the buttons. This runs once per frame, right
   * before it, so a movie replays exactly.
   *
   * 次のフレームの内容を決めるものをすべてここで処理する。入力を集め、記録
   * または再生し、ボタンを押す。フレームごとに、その直前に必ず 1 回だけ実行する
   * ので、ムービーは正確に再生される。
   */
  private prepareFrame(): void {
    const machine = this.machine!;
    // Plugin overrides are applied before recording, so a bot's inputs go into
    // the movie like any others. (During playback the movie still wins, see
    // below.)
    // プラグインによる入力の上書きは、記録する前に適用する。そのため、ボットの
    // 入力も普通の入力と同じようにムービーに記録される。（再生中は、下にある
    // とおりムービーの入力が優先される。）
    let pads = PLAYERS.slice(0, PORTS[machine.system]).map((player) =>
      this.pluginOverrides.consume(player, this.input.poll(player)),
    );

    let more = pads.map((_, player) => this.input.pollMore(player as Player));

    const session = this.movieSession;
    if (session.mode === "recording") {
      session.record(pads, this.pendingMovieCmd, more);
      this.pendingMovieCmd = MovieCommand.None;
    } else if (session.mode === "playing") {
      const rec = session.play();
      if (rec) {
        pads = rec.pads.slice(0, pads.length);
        more = rec.more;
        if (rec.cmd & MovieCommand.SoftReset) machine.reset();
      } else {
        // The movie is over. From here on the player has the controls.
        // ムービーが終わった。ここからはプレイヤーが操作する。
        session.stop();
        this.noticeMovieEnd("movie finished");
      }
    }

    pads.forEach((word, player) => {
      machine.setButtons(player, word, more[player]);
      this.pads[player] = { word, more: more[player] };
      if (isUsed(word) && !this.players.includes(player)) this.players = [...this.players, player].sort();
    });
  }

  /**
   * One emulated frame on this thread: input, run the console, pass its sound
   * on, let plugins look.
   *
   * このスレッドで 1 フレームをエミュレートする。入力を渡し、ゲーム機を動かし、
   * 音を送り、プラグインに見せる。
   */
  private runOneFrame(pushAudio: boolean): void {
    const machine = this.local!;
    const start = performance.now();
    this.prepareFrame();
    machine.skipPictures?.(this.picturesToSkip());
    machine.runFrame();
    this.frameCounter++;
    const n = machine.drainSamples(this.drainBuf);
    if (pushAudio && this.audio.running) this.audio.push(this.drainBuf, n, machine.stereo === true);
    this.shake(machine);
    const ready = performance.now();
    this.onPluginFrame();
    const now = performance.now();
    this.pageTimes.plugins += now - ready;
    this.allowFor(now - start);
  }

  private shake(machine: MachineHandle): void {
    if (machine.rumble !== undefined) this.rumble.update(machine.rumble, this.input.gamepads, performance.now());
  }

  /** Keep enough audio waiting to survive another frame as slow as this.
   *  同じくらい遅いフレームがもう 1 回来ても途切れないだけの音を、ためておく
   *  ようにする。 */
  private allowFor(ms: number): void {
    this.frameAllowance = Math.min(
      Math.max(ms / 1000, this.frameAllowance * ALLOWANCE_DECAY),
      MAX_FRAME_ALLOWANCE,
    );
  }

  /** How many pictures in a row the N64 may leave out right now.
   *  N64 が今、続けて何枚まで描画を省いてよいか。 */
  private picturesToSkip(): number {
    if (!this.fastMode || this.movieSession.mode !== "idle") return 0;
    // At 3x, two of three pictures would never be seen anyway.
    // 3 倍速なら、3 枚のうち 2 枚はどのみち画面に出ない。
    if (this.speed > 1) return Math.ceil(this.speed) - 1;
    const behind = this.audio.running ? this.audio.bufferedSeconds() < AUDIO_LOW : this.due > 1;
    return behind ? 2 : 0;
  }

  // ---- a console in a worker / ワーカーで動くゲーム機 ------------------------------

  /** Order frames that are due, as many as the worker may have at a time.
   *  実行すべきフレームを、ワーカーが同時に受け持てる数まで依頼する。 */
  private orderDueFrames(): void {
    const limit = this.pluginsActive() ? 1 : 1 + Math.ceil(this.speed);
    while (this.due > 0 && this.remote!.inFlight < limit) {
      this.due--;
      // In fast-forward, look at and listen to one frame in so many.
      // 早送り中は、何フレームかに 1 つだけを画面と音に出す。
      const show = ++this.unshown >= this.speed;
      if (show) this.unshown = 0;
      this.orderFrame(show);
    }
  }

  private orderFrame(show: boolean): void {
    const remote = this.remote!;
    const sound = show && this.audio.running;
    const meters = this.monitor.mode === "full";
    if (remote instanceof RemoteGameCube) {
      // When this frame should start: when the sound that is waiting has gone
      // down to its target. That's about now, but pictures follow it exactly.
      // このフレームを始めるべき時刻。再生待ちの音が目標の量まで減る時点を計算
      // する。ほぼ今のことだが、映像はこの時刻に正確に合わせて表示される。
      const early = this.audioPaced ? this.audioLevel() - this.audioTarget : 0;
      const steady = this.state === "running" && this.speed === 1;
      this.prepareFrame();
      remote.order({ sound, began: steady ? performance.now() + 1000 * early : null, meters });
      return;
    }
    this.prepareFrame();
    remote.order({ sound, picture: show, skip: this.picturesToSkip(), watched: this.pluginsActive(), meters });
  }

  /**
   * For a console whose pictures don't come to the page: order a frame when
   * the sound that is waiting has gone down to its target, to the
   * millisecond, and set an alarm for the next one. If the last frame isn't
   * done by then, the worker gets one more, so that it can go straight on.
   *
   * 画像がページに届かないゲーム機のためのもの。再生待ちの音が目標の量まで
   * 減った時点で、ミリ秒単位で正確にフレームを依頼し、次のフレーム用のタイマー
   * をセットする。その時点で前のフレームが終わっていなければ、もう 1 フレーム
   * 依頼する。こうするとワーカーは待たずに次へ進める。
   */
  private orderPunctually(): void {
    clearTimeout(this.alarm);
    const most = this.pluginsActive() ? 1 : 2;
    while (this.remote!.inFlight < most) {
      const early = this.audioLevel() - this.audioTarget;
      if (early > 0) {
        this.alarm = setTimeout(() => this.keepGoing(), 1000 * early);
        return;
      }
      this.orderFrame(true);
    }
  }

  /** Order what is due now, without waiting for the next display tick. (Unless
   *  there are no ticks: the browser stops them while the page is hidden.)
   *  次の画面の更新を待たずに、今必要な分を依頼する。（画面の更新が止まっている
   *  場合は除く。ページが隠れている間、ブラウザは更新を止める。） */
  private keepGoing(): void {
    if (this.state !== "running" || this.measuring || !this.remote) return;
    const ticking = performance.now() - this.lastTick < 100;
    if (this.punctual) {
      if (ticking) this.orderPunctually();
      return;
    }
    if (ticking && this.due === 0 && this.audioPaced && this.audioLevel() < this.audioTarget) this.due = 1;
    this.orderDueFrames();
  }

  /** Is orderPunctually() in charge? Without sound to go by, and in
   *  fast-forward, frames are ordered on the display's tick as for the N64.
   *  orderPunctually()が受け持っているか。基準にする音がないときと早送りのとき
   *  は、N64 と同じように画面の更新に合わせてフレームを依頼する。 */
  private get punctual(): boolean {
    return this.remote instanceof RemoteGameCube && this.audioPaced;
  }

  /** The worker has finished a frame. Until something new is ordered, the
   *  console stands still.
   *  ワーカーが 1 フレームを終えた。新しく依頼するまで、ゲーム機は止まって
   *  いる。 */
  private frameDone(frame: FrameDone): void {
    this.frameCounter++;
    this.workMs += frame.ms;
    this.monitor.frame(frame.ms);
    this.allowFor(frame.busy);
    if (frame.sound) this.audio.push(frame.sound, frame.sound.length, true);
    this.shake(this.remote!);
    if (this.stragglers > 0) {
      this.stragglers--;
      this.audio.flush();
    }
    if (this.untoldState) {
      this.untoldState = false;
      this.onPluginStateLoad();
    }
    this.onPluginFrame();
    // Only now can plugins draw over the picture: when it is shown, at the next
    // refresh, the worker will be busy again. (Null: this frame has none.)
    // プラグインが画像の上に描けるのは今だけ。画像が表示される次の画面更新の時点
    // では、ワーカーがまた動いている。（null なら、このフレームに画像はない。）
    if (frame.picture !== null) this.onPluginDraw();
    // (A frame ordered during a measurement would come after it, seconds late.)
    // （測定中に依頼したフレームは、測定が終わった後、何秒も遅れて実行される
    // ことになる。）
    if (this.state !== "running" || this.measuring) {
      this.present();
      return;
    }
    this.keepGoing();
  }

  private crashed(message: string): void {
    const text = `the ${this.remote instanceof RemoteGameCube ? "GameCube" : "N64"} stopped: ${message}`;
    console.error(text);
    if (this.state === "running") this.togglePause();
    this.setNotice(text, 15_000);
  }

  // ---- TAS ---------------------------------------------------------------------

  /** Begin recording from a clean power-on, as FM2 movies do. The battery save
   *  isn't restored, because a replay must not depend on earlier saves.
   *  FM2 形式のムービーと同じく、まっさらな状態の電源投入から記録を始める。
   *  バッテリーバックアップのセーブデータは復元しない。再生の結果が以前の
   *  セーブデータに左右されてはならないため。 */
  startRecording(): void {
    if (!this.romBytes && !this.disc) return;
    this.powerCycle(this.hardware);
    this.forgetInputs();
    this.tasSlots.clear();
    this.movieSession.startRecording({
      romFilename: this.romName,
      romChecksumMd5: this.romBytes ? fm2Checksum(this.romBytes) : "", // (only goes into .fm2 files)
                                                                       // （.fm2 ファイルにだけ使われる）
      hardware: this.machine!.hardwareText,
    });
    this.state = "running";
    this.setNotice("recording from power-on");
  }

  /** A fresh console with the same game, and empty save memory.
   *  同じゲームを入れた新しいゲーム機。セーブ用メモリは空。 */
  private powerCycle(hardware: HardwareChoice): void {
    // The last few seconds may not be stored yet. (Reads the save memory
    // right away; only the writing takes a while.)
    // 直前の数秒分は、まだ保存されていないかもしれない。（セーブ用メモリの
    // 読み取りはその場で済み、時間がかかるのは書き込みだけ。）
    void this.flushBattery();
    const { savesKept } = this;
    const key = batteryKey(this.romHash, this.hardware);
    this.savesKept = false;
    this.restartPacing();
    if (this.remote instanceof RemoteN64) {
      void this.remote.powerOn(null, null, hardware).catch((e) => this.crashed(String(e)));
    } else if (this.remote) {
      void this.remote.powerOn().then(async (saves) => {
        // From before the movie, so this is the player's, unless another movie was running.
        // ムービーより前のものなので、プレイヤーのデータ。ただし、別のムービーの途中だった場合
        // は違う。
        if (!saves || !savesKept) return;
        await Storage.saveBattery(key, saves.card);
        await Storage.saveSetting(GAMECUBE_SETTINGS, saves.settings);
      }).catch((e) => this.crashed(String(e)));
    } else {
      this.local = createMachine(this.romBytes!, this.romName, hardware, this.files);
      this.connectAudio();
    }
    this.applyMonitor();
  }

  /**
   * Replay from power-on: a fresh console, given the same input frame by
   * frame, does the same thing again. It has to be the same console: with the
   * same save memory, on the N64 the same paks, for Game Boy games the right one
   * of the two, and on the Game Boy Advance the same BIOS. The movie says which.
   *
   * 電源投入から再生する。新しいゲーム機に、フレームごとに同じ入力を与えれば、
   * 同じ動作を繰り返す。ゲーム機の構成も同じでなければならない。セーブ用メモリ、
   * それに N64 ではパック、ゲームボーイのゲームでは 2 つの本体のどちらか、ゲーム
   * ボーイアドバンスでは BIOS。どれを使うかはムービーに書いてある。
   */
  playMovie(movie: Movie): void {
    if (!this.romBytes && !this.disc) return;
    const hardware = this.hardwareFor(movie);
    if (!hardware) return;
    this.powerCycle(hardware);
    this.forgetInputs(playersIn(movie));
    this.tasSlots.clear();
    this.movieSession.startPlayback(movie);
    this.state = "running";
    this.setNotice(`playing movie (${movie.length} frames)`);
  }

  /** The console that a movie was made on. Null, with a notice, if we can't have
   *  that one.
   *  ムービーが作られたときと同じ構成。用意できなければ、お知らせを出して null を返
   *  す。 */
  private hardwareFor(movie: Movie): HardwareChoice | null {
    const hardware = { ...this.hardware, ...parseHardware(movie.meta.hardware ?? "") };
    if (hardware.bios !== "original" || this.gbaBios) return hardware;
    this.setNotice("this movie needs Nintendo's BIOS: open it under Settings", 6000);
    return null;
  }

  /** Is there something to make a video from? A movie stays here after it was
   *  recorded or played, until another game is opened. And the pictures have to
   *  come to the page as pixels, which the GameCube's don't.
   *  動画にするものがあるか。ムービーは、記録や再生が終わった後も、別のゲームを開くま
   *  でここに残る。また、画像がピクセルとしてページに届く必要がある。ゲームキューブの
   *  画像は届かない。 */
  get canExportVideo(): boolean {
    return this.can("movies") && !!this.machine!.framebuffer && this.movieSession.movie.length > 0;
  }

  /** Make a video of that movie, from power-on to the end. It is played on another
   *  console, so whatever goes on here isn't disturbed.
   *  そのムービーの動画を、電源投入から最後まで作る。別のゲーム機で再生するので、こ
   *  こで動いているものには影響しない。 */
  exportVideo(): void {
    if (!this.romBytes || !this.canExportVideo) return;
    const { exporter, video } = this;
    const { movie } = this.movieSession;
    const hardware = this.hardwareFor(movie);
    if (!hardware) return;
    exporter.start(
      {
        rom: this.romBytes,
        romName: this.romName,
        hardware,
        files: this.files,
        movie: { pads: movie.pads, commands: movie.commands },
        extraSeconds: exporter.extraSeconds,
        ...videoSize(this.machine!, video.overscan, exporter.scale),
        overscan: video.overscan,
        filter: video.filter,
        showInputs: this.inputsShown,
      },
      `${gameName(this.romName)}.mp4`,
    );
  }

  stopMovie(): void {
    this.movieSession.stop();
    this.noticeMovieEnd("movie session stopped");
  }

  /** The player can carry on from here, but should know about savesKept.
   *  プレイヤーはここから続けて遊べるが、savesKept のことは知らせておく必要が
   *  ある。 */
  private noticeMovieEnd(text: string): void {
    const saves = !this.savesKept && this.machine?.batteryRam() ? " · reopen the game to save in it" : "";
    this.setNotice(text + saves);
  }

  exportMovie(): void {
    // NES movies are exported as FM2, which FCEUX can read. All others get our
    // own format, .tsm, which describes itself.
    // NES のムービーは、FCEUX で読める FM2 形式で書き出す。それ以外は独自の.tsm
    // 形式を使う。どのゲーム機のものかなどの情報を、ファイル自体に含む形式。
    const nes = this.machine?.system === "nes";
    const text = nes
      ? exportFm2(this.movieSession.movie)
      : exportTsm(this.movieSession.movie, this.machine?.system ?? "nes");
    const blob = new Blob([text], { type: "text/plain" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${this.fileName}.${nes ? "fm2" : "tsm"}`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  /** Our own format announces itself; everything else is tried as FM2.
   *  独自形式のファイルは先頭を見ればわかる。それ以外はすべて FM2 として読んで
   *  みる。 */
  importMovie(text: string): void {
    if (text.startsWith("tsm ")) this.playMovie(importTsm(text).movie);
    else this.playMovie(importFm2(text));
  }

  /** Show the newest picture there is, now.
   *  今ある中で最も新しい画像を、すぐに表示する。 */
  private present(): void {
    if (this.remote instanceof RemoteN64) this.remote.latestPicture();
    this.show();
  }

  private show(): void {
    const { framebuffer } = this.machine ?? {};
    if (!this.machine || !framebuffer) return;
    // Some machines change output size at runtime (N64 VI mode switch);
    // configure() is a no-op when the dimensions already match.
    // ゲーム機によっては、動作中に出力の大きさが変わる（N64 の VI モードの
    // 切り替え）。大きさが同じなら、configure()は何もしない。
    this.video.configure(this.machine.screenWidth, this.machine.screenHeight, this.machine.displayAspect);
    this.video.lcdGap = this.machine.lcdGap ?? 0;
    this.video.present(framebuffer);
    if (this.local) this.onPluginDraw(); // for a worker, see frameDone() / ワーカーの場合は frameDone()を参照
  }

  /** Is sound setting the pace? / 音に合わせて速度を決めているか。 */
  private get audioPaced(): boolean {
    return this.audio.running && this.speed === 1;
  }

  /** So much should be waiting when the next frame starts.
   *  次のフレームを始める時点で、これだけの音が残っているべきという量。 */
  private get audioTarget(): number {
    const target = AUDIO_LOW + this.frameAllowance;
    return this.remote instanceof RemoteGameCube ? Math.max(target, PUNCTUAL_LOW) : target;
  }

  /** Seconds of sound that are waiting or on their way.
   *  再生待ちの音と、これから届く音を合わせた秒数。 */
  private audioLevel(): number {
    const coming = this.remote ? this.remote.inFlight + this.due : 0;
    return this.audio.bufferedSeconds() + coming / this.machine!.nominalFps();
  }

  /** How many frames to emulate in this display tick.
   *  今回の画面の更新で、何フレーム実行するか。 */
  private framesForTick(timeMs: number): number {
    if (this.audioPaced) {
      // Audio-paced with hysteresis: 1 frame per tick inside the band,
      // 2 when the buffer runs low (incl. initial fill), 0 when over-
      // full (e.g. a 120 Hz display ticking twice per NES frame).
      // 音に合わせる場合。ヒステリシスがあり、残量が範囲内なら更新 1 回につき 1
      // フレーム、少なければ 2 フレーム（最初にためるときも含む）、多すぎれば 0
      // フレーム（たとえば 120 Hz のディスプレイで、NES の 1 フレームの間に更新
      // が 2 回あるとき）。
      const level = this.audioLevel();
      const low = this.audioTarget;
      return level < low ? 2 : level > low + AUDIO_BAND ? 0 : 1;
    }
    // Time-paced fallback (no audio yet, or fast-forward).
    // 経過時間に合わせる場合（まだ音が出せないときや、早送りのとき）。
    if (this.lastTime === 0) this.lastTime = timeMs;
    this.timeDebt += (timeMs - this.lastTime) * this.speed;
    this.lastTime = timeMs;
    const msPerFrame = 1000 / this.machine!.nominalFps();
    this.timeDebt = Math.min(this.timeDebt, msPerFrame * MAX_FRAMES_PER_TICK * this.speed);
    const frames = Math.floor(this.timeDebt / msPerFrame);
    this.timeDebt -= frames * msPerFrame;
    return frames;
  }

  /**
   * Called by the browser before each screen refresh. Decides how many frames
   * to emulate, runs or orders them, and shows the last one there is.
   *
   * 画面が更新される前に、ブラウザが毎回呼び出す。何フレーム実行するかを決め、
   * 実行または依頼し、今ある最後のフレームを表示する。
   */
  private loop(timeMs: number): void {
    this.rafId = requestAnimationFrame(this.loop);
    this.lastTick = performance.now();
    // Gamepads send no events, so their state is read once per display tick.
    // ゲームパッドはイベントを送ってこないので、画面の更新ごとに 1 回、状態を
    // 読み取る。
    this.input.pollGamepads();
    if (!this.machine || this.state !== "running" || this.measuring) {
      // Paused time must not dilute the next reading.
      // 一時停止していた時間で、次の測定値が薄まらないようにする。
      this.fpsWindowStart = timeMs;
      this.frameCounter = 0;
      this.workMs = 0;
      this.monitor.pause();
      return;
    }

    if (this.punctual) {
      // The alarm does the work. This is for the start, and after a delay.
      // 普段はタイマーが処理する。ここは、始めるときと、遅れが出た後のための
      // もの。
      this.due = 0;
      this.orderPunctually();
      this.updateMeters(timeMs);
      return;
    }
    const frames = this.framesForTick(timeMs);
    if (this.remote) {
      if (this.remote instanceof RemoteN64 && this.remote.nextPicture()) this.show();
      this.due = Math.min(this.due + frames, MAX_FRAMES_PER_TICK * Math.ceil(this.speed));
      this.orderDueFrames();
    } else if (frames > 0) {
      for (let i = 1; i <= frames; i++) {
        // In fast-forward, only the sound of the last frame is played and the
        // rest is skipped. That way the pitch stays right.
        // 早送り中は、最後のフレームの音だけを鳴らし、残りは飛ばす。こうすると
        // 音の高さが変わらない。
        this.runOneFrame(this.speed === 1 || i === frames);
      }
      const done = performance.now();
      const ms = done - this.lastTick;
      this.workMs += ms;
      for (let i = 0; i < frames; i++) this.monitor.frame(ms / frames);
      this.show();
      this.pageTimes.drawing += performance.now() - done;
    }

    this.updateMeters(timeMs);
  }

  /** Frames per second and so on, once a second.
   *  1 秒間のフレーム数などを、1 秒に 1 回更新する。 */
  private updateMeters(timeMs: number): void {
    if (timeMs - this.fpsWindowStart >= 1000) {
      const seconds = (timeMs - this.fpsWindowStart) / 1000;
      this.fps = Math.round(this.frameCounter / seconds);
      this.frameMs = this.frameCounter ? this.workMs / this.frameCounter : 0;
      this.frameCounter = 0;
      this.workMs = 0;
      this.fpsWindowStart = timeMs;
      this.countGaps();
      if (this.monitor.mode !== "off") this.readMeters(seconds);
      this.onChange();
    }
  }

  private readMeters(seconds: number): void {
    const { audio, fps, local, monitor } = this;
    const machine = this.machine!;
    monitor.second({
      system: machine.system,
      nominalFps: machine.nominalFps(),
      fps,
      seconds,
      meters: local ? { ...machine.meters(), ...this.pageTimes } : machine.meters(),
      sound: audio.running ? { waiting: audio.bufferedSeconds(), gaps: this.soundGaps } : null,
    });
  }
}
