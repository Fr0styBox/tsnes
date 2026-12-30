/**
 * The worker's half of the GameCube in the app. The page orders fields (60ths
 * of a second), and gets a message back for each: the same protocol as for
 * the N64, where it's explained (../n64-server.ts). What is different:
 *
 *   pictures   don't go to the page, but to a third thread that draws them
 *              (render-worker.ts), through a channel that the page has set up
 *   the disc   is too big to be sent; the worker gets the File, and reads
 *              from it what the game asks for (disc-file.ts)
 *   waiting    for the file or for who draws takes time. So requests are
 *              dealt with one after the other, in the order they came.
 *
 * Like its counterpart, this class doesn't know that it's in a worker.
 *
 * remote-gamecube.ts is the page's half. For how a field gets everything it
 * needs in time, read on in session.ts.
 *
 * アプリのゲームキューブのうち、ワーカー側の半分。ページがフィールド（60 分の 1
 * 秒）を 1 つずつ依頼し、そのたびに返事のメッセージを受け取る。やり取りの方法は
 * N64 と同じで、説明はそちらにある（../n64-server.ts）。違うのは次の点。
 *
 *   画像      ページには送らず、描画を担当する 3 つ目のスレッド
 *             （render-worker.ts）に送る。使うのは、ページが用意した
 *             チャンネル
 *   ディスク  大きすぎて送れない。ワーカーは File を受け取り、ゲームが
 *             要求したところをそこから読む（disc-file.ts）
 *   待ち時間  ファイルや描画を待つと時間がかかる。そのため、依頼は届いた
 *             順に 1 つずつ処理する
 *
 * N64 のものと同じく、このクラスは自分がワーカーの中にいることを知らない。
 *
 * ページ側の半分は remote-gamecube.ts。フィールドに必要なものを間に合わせる方法
 * は、session.ts を参照。
 */

import { prepareForMovie } from "../../cores/gamecube/boot";
import { newCard } from "../../cores/gamecube/card-files";
import type { GameCube } from "../../cores/gamecube/gamecube";
import { CARD_ID_BYTES } from "../../cores/gamecube/hw/settings";
import type { Meters } from "../../cores/machine";
import type { Cheat } from "../../cores/shared/cheats";
import { GAMECUBE_SETTINGS, sha256Hex, Storage } from "../storage";
import { optimizerWarning } from "./optimized";
import { type GameSource, type SavedState, Session } from "./session";
import { SoundOut } from "./sound-out";

/** What the worker is told. Those with an `id` are answered by "done" or
 *  "failed" with the same id.
 *  ワーカーへの指示。`id` があるものには、同じ id の付いた"done"か"failed"で
 *  答える。 */
export type Request =
  /** Switch on. `pictures`: the end of the channel to who draws.
   *  電源を入れる。`pictures` は、描画側につながるチャンネルの端。 */
  | { type: "start"; id: number; source: GameSource; pictures: MessagePort | null }
  /** Off and on again, as at the beginning of a movie. The answer is Now, as for "load",
   *  and with it Saves, if the player's haven't been sent yet.
   *  電源を入れ直す。ムービーの始まりに使う。返事は、"load"と同じく Now。プレイヤーの
   *  セーブデータがまだ送られていなければ、Saves も付く。 */
  | { type: "powerOn"; id: number }
  | RunRequest
  /** The answer is a SavedState. The next fields don't wait for it.
   *  返事は SavedState。続くフィールドは、これを待たずに進む。 */
  | { type: "save"; id: number }
  | { type: "load"; id: number; state: SavedState }
  /** The whole list, whenever it changes. / 一覧の全体。変わるたびに送る。 */
  | { type: "cheats"; cheats: Cheat[] }
  /** The reset button on the console. / 本体のリセットボタン。 */
  | { type: "reset" }
  /** Where sound goes: into the ring, or without one, back by message.
   *  音声の送り先。リングがあればそこへ書き込み、なければメッセージで返す。 */
  | { type: "audio"; ring: SharedArrayBuffer | null; sampleRate: number };

/** Emulate one field. / 1 フィールドをエミュレートする。 */
export interface RunRequest {
  type: "run";
  /** Two numbers for each controller (cores/gamecube/pad.ts).
   *  コントローラーごとに 2 つの数（cores/gamecube/pad.ts）。 */
  pads: readonly number[];
  /** Is its sound going to be played? / このフィールドの音声は再生されるか。 */
  sound: boolean;
  /** When it should have started (see Sent in render-worker.ts).
   *  始まるはずだった時刻（render-worker.ts の Sent を参照）。 */
  began: number;
  /** Is somebody looking at the performance monitor? Then the answer comes with
   *  the console's meters, and only then are its parts timed.
   *  パフォーマンスモニターが表示されているか。表示されていれば、返事に本体の
   *  累計（meters）を付ける。各部の時間を計るのも、そのときだけ。 */
  meters: boolean;
}

/** A field is done. / フィールドが終わった。 */
export interface FieldReply {
  type: "frame";
  /** Fields since power-on. / 電源投入からのフィールド数。 */
  count: number;
  /** Milliseconds it took to emulate, without waiting for the file.
   *  エミュレーションにかかったミリ秒数。ファイルを待った時間は含まない。 */
  ms: number;
  /** Left and right in turn, if there is no ring.
   *  リングがないときの音声。左と右が交互に並ぶ。 */
  sound: Float32Array<ArrayBuffer> | null;
  /** Fields per second as they should be. The game decides.
   *  本来の 1 秒あたりのフィールド数。ゲームが決める。 */
  fps: number;
  /** Which controllers are shaking, a bit each.
   *  振動しているコントローラー。1 台につき 1 ビット。 */
  rumble: number;
  /** Null if not asked for. / 頼まれていなければ null。 */
  meters: Meters | null;
}

/** What is different after a jump to another time. / 別の時点に移ったときに変わるもの。 */
export interface Now {
  count: number;
  fps: number;
  /** The memory card. When the game starts, it's the one from an earlier time, or a new one.
   *  メモリーカード。ゲームの開始時は、前回のものがあればそれ、なければ新しいもの。 */
  card: Uint8Array;
  /** Those that a state came with. / ステートに含まれていたチート。 */
  cheats: Cheat[];
}

/** The console once it's on. / 電源が入ったあとの本体の情報。 */
export interface Condition extends Now {
  /** "GALE01", or nothing for a program from a file. / "GALE01"など。ファイルのプログラムなら空。 */
  id: string;
  version: number;
  title: string;
  /** Tells apart what is stored for this game: from the disc's header and the
   *  game's program. (Reading all 1.4 GB would take minutes.)
   *  このゲームのために保存したデータを見分けるための値。ディスクのヘッダと
   *  ゲームのプログラムから求める。（1.4 GB 全部を読むと何分もかかる。） */
  hash: string;
  /** Something that makes this browser much too slow.
   *  このブラウザの動作を大幅に遅くする原因があれば、その説明。 */
  warning: string | null;
}

/** What a console keeps when it's off: the memory card, and the settings.
 *  電源を切っても本体に残るもの。メモリーカードと設定。 */
export interface Saves {
  card: Uint8Array;
  settings: Uint8Array;
}

export type Reply =
  | FieldReply
  | { type: "done"; id: number; value: unknown }
  /** Without an id: a field went wrong. / id がなければ、フィールドの処理中の失敗。 */
  | { type: "failed"; id: number | null; message: string }
  /** The game has saved: a copy of the memory card, and of the console's
   *  settings, which some games change.
   *  ゲームがセーブした。メモリーカードと本体の設定のコピー。設定を書き換える
   *  ゲームもある。 */
  | ({ type: "saved" } & Saves)
  /** A cheat went wrong, and is off now. `source` says which one.
   *  チートが失敗し、オフになった。どのチートかは `source` でわかる。 */
  | { type: "cheatFailed"; source: string; reason: string }
  /** What it's doing before it can start.
   *  始められるようになるまでに、いま何をしているか。 */
  | { type: "progress"; text: string };

/** A new memory card: 2 MB, "251 blocks". Every game can use that size, which
 *  isn't true for the biggest ones, and storing it takes no time.
 *  新しいメモリーカード。2 MB で、「251 ブロック」のもの。この容量ならどの
 *  ゲームでも使えるが、最大のものはそうとは限らない。保存も一瞬で終わる。 */
const CARD_BYTES = 0x200000;
/** Milliseconds without a change after which a save is complete.
 *  変更がこの時間（ミリ秒）なければ、セーブは終わったとみなす。 */
const QUIET = 500;
/** How long finishSaving() waits at most: 10 seconds.
 *  finishSaving()が待つ最大の時間。10 秒。 */
const MOST_FIELDS = 600;

/** The time where the player is, in seconds since 2000: the console's clock
 *  has no time zones. (getTimezoneOffset() is in minutes, and positive to
 *  the west of Greenwich.)
 *  プレイヤーがいる場所の時刻を、2000 年からの秒数で表したもの。本体の時計には
 *  タイムゾーンがない。（getTimezoneOffset()の単位は分で、グリニッジより西で正
 *  になる。） */
function localTime(): number {
  const now = new Date();
  return Math.floor((now.getTime() - Date.UTC(2000, 0)) / 1000) - 60 * now.getTimezoneOffset();
}

/** On the disc: where the game's program is (a number at this place).
 *  ディスク上で、ゲームのプログラムの位置が書かれている場所。 */
const PROGRAM = 0x420;
/** The disc's header, with the game's ID, version and name.
 *  ディスクのヘッダ。ゲームの ID、バージョン、名前が入っている。 */
const HEADER_BYTES = 0x440;

export class GameCubeServer {
  /** The console, once it's ready to be played. / 遊べる状態になった本体。 */
  private session: Session | null = null;
  private out: SoundOut | null = null;
  private audio: { ring: SharedArrayBuffer | null; rate: number } | null = null;
  /** Done when everything is that was asked for so far.
   *  これまでに依頼されたことがすべて終わると完了する。 */
  private queue: Promise<void> = Promise.resolve();
  private hash = "";
  /** Changes to the card and the settings so far, and the alarm for sending
   *  them to the page when no more come.
   *  カードと設定のこれまでの変更回数と、変更が止まったらページに送るための
   *  タイマー。 */
  private changes = 0;
  private saving: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly send: (reply: Reply, transfer: ArrayBuffer[]) => void) {}

  /** Do this when everything before it is done. (While a function waits for
   *  the file with `await`, the worker already gets the next message. Without
   *  a queue, that would begin in the middle of the last one.)
   *  前の依頼がすべて終わってから、これを処理する。（関数が `await` でファイル
   *  を待っている間に、ワーカーには次のメッセージが届く。キューがなければ、前の
   *  処理の途中で次の処理が始まってしまう。） */
  handle(request: Request): Promise<void> {
    return (this.queue = this.queue.then(() => this.obey(request)).catch((e: unknown) => {
      const message = e instanceof Error ? e.message : String(e);
      this.send({ type: "failed", id: "id" in request ? request.id : null, message }, []);
    }));
  }

  private async obey(r: Request): Promise<void> {
    if (r.type === "start") return this.start(r.id, r.source, r.pictures);
    if (r.type === "audio") {
      this.audio = { ring: r.ring, rate: r.sampleRate };
      this.connectSound();
      return;
    }
    const { session } = this;
    if (!session) throw new Error("the GameCube is off");
    switch (r.type) {
      case "reset": return session.gc.pressReset();
      case "cheats": {
        const { cheats } = session.gc;
        cheats.cheats = r.cheats;
        return cheats.refresh();
      }
      case "run": return this.run(session, r);
      case "save": {
        // Not awaited, see Request. The console was copied when save() returns.
        // Request の説明のとおり、待たない。save()が戻った時点で、本体のコピーは済んでいる。
        const { id } = r;
        void session.save().then(
          (value) => this.send({ type: "done", id, value }, [value.core.buffer, value.images.buffer] as ArrayBuffer[]),
          (e: unknown) => this.send({ type: "failed", id, message: String(e) }, []),
        );
        return;
      }
      case "load":
        session.load(r.state);
        this.send({ type: "done", id: r.id, value: this.now(session) }, []);
        break;
      case "powerOn": {
        const saves = await this.finishSaving(session);
        session.powerOn(prepareForMovie);
        this.send({ type: "done", id: r.id, value: { ...this.now(session), saves } }, []);
      }
    }
    this.noticeChanges(session.gc);
  }

  /** Before the console is switched off: is the game just saving? Then let it finish, as half
   *  a save is worse than none. It runs on until nothing has changed for half a second. Returns
   *  what the page doesn't have yet, or null.
   *  電源を切る前に呼ぶ。ゲームがちょうどセーブ中なら、最後までさせる。途中までのセーブデータ
   *  は、ないよりも悪いからだ。0.5 秒の間変化がなくなるまで、そのまま実行を続ける。ページがま
   *  だ持っていない内容を返す。なければ null。 */
  private async finishSaving(session: Session): Promise<Saves | null> {
    if (this.saving === undefined) return null;
    clearTimeout(this.saving);
    this.saving = undefined;
    const { exi } = session.gc;
    const changes = (): number => exi.cards[0]!.changes + exi.settings.changes;
    if (this.out) this.out.on = false;
    for (let quiet = 0, last = changes(), fields = 0; quiet < 30 && fields < MOST_FIELDS; fields++) {
      await session.ready();
      session.gc.runField();
      quiet = changes() === last ? quiet + 1 : 0;
      last = changes();
    }
    return { card: exi.cards[0]!.data.slice(), settings: exi.settings.sram.slice() };
  }

  private now({ gc }: Session): Now {
    return { count: gc.vi.fields, fps: gc.vi.fieldsPerSecond, card: gc.exi.cards[0]!.data.slice(), cheats: gc.cheats.cheats };
  }

  /**
   * Switch on, and get ready: everything that can be compiled now won't make
   * the game stutter later. Compiling code takes this thread's time, and
   * shaders that of the one that draws, so both happen at once. Then the page
   * is told all about the game.
   *
   * 電源を入れ、準備をする。いまのうちにコンパイルできるものを済ませておけば、
   * あとでゲームがカクつく原因にならない。ゲームのコードのコンパイルにはこの
   * スレッドの時間を、シェーダーのコンパイルには描画スレッドの時間を使うので、
   * 両方を同時に進める。終わったら、ゲームの情報をまとめてページに送る。
   */
  private async start(id: number, source: GameSource, pictures: MessagePort | null): Promise<void> {
    const progress = (text: string): void => this.send({ type: "progress", text }, []);
    const program = typeof source === "object" && "program" in source ? source.program : null;
    progress(program ? "starting the program" : "starting the disc");
    const session = await Session.start(source, pictures, 0, async (gc) => {
      this.hash = program ? await sha256Hex(program) : await fingerprint(gc.disc);
      await this.prepare(gc);
    });
    const { gc, drawing } = session;
    const { disc } = gc;
    gc.cheats.onFailure = ({ source }, reason) => this.send({ type: "cheatFailed", source, reason }, []);
    await session.compileAhead(() => gc.runField(), progress);
    progress("getting ready: shaders");
    await drawing?.prepared;
    this.session = session;
    this.connectSound();
    const { id: game, version, title } = program ? { id: "", version: 0, title: "" } : disc;
    const value: Condition = { ...this.now(session), id: game, version, title, hash: this.hash, warning: optimizerWarning() };
    this.send({ type: "done", id, value }, []);
  }

  /** Before it's switched on: what it remembers from the last time.
   *  電源を入れる前に、本体が前回から覚えているはずの内容を入れておく。 */
  private async prepare(gc: GameCube): Promise<void> {
    const { settings } = gc.exi;
    const known = await Storage.loadSetting<Uint8Array>(GAMECUBE_SETTINGS);
    if (known?.length === settings.sram.length) settings.sram.set(known);
    settings.time = localTime();
    // Not checked closely: if a card is damaged, that's for the game to say,
    // and for the player to decide what happens with it.
    // 中身を詳しくは確かめない。カードが壊れていれば、それを知らせるのはゲーム
    // で、どうするかを決めるのはプレイヤー。
    const stored = await Storage.loadBattery(this.hash);
    gc.exi.insert(0, stored ?? newCard(CARD_BYTES, crypto.getRandomValues(new Uint8Array(CARD_ID_BYTES)), settings.time));
  }

  /**
   * Has the game changed something that must be kept? A save is hundreds of
   * small changes. Halfway through, a card is of little use, so the page gets
   * it when there haven't been any more for a while. An alarm sees to that, not
   * the next field, as the player may have paused the game or left the page.
   *
   * 保存すべきものをゲームが変更したかどうかを調べる。1 回のセーブは、数百回の
   * 小さな変更からなる。途中のカードはほとんど役に立たないので、しばらく変更が
   * なくなってからページに送る。それを次のフィールドではなくタイマーで行うの
   * は、プレイヤーがゲームを一時停止したり、ページを離れたりしているかもしれ
   * ないため。
   */
  private noticeChanges({ exi }: GameCube): void {
    const card = exi.cards[0]!;
    const changes = card.changes + exi.settings.changes;
    if (changes === this.changes) return;
    this.changes = changes;
    clearTimeout(this.saving);
    this.saving = setTimeout(() => {
      this.saving = undefined;
      const [data, settings] = [card.data.slice(), exi.settings.sram.slice()];
      this.send({ type: "saved", card: data, settings }, [data.buffer, settings.buffer]);
    }, QUIET);
  }

  /** Sound needs a console and somewhere to go, and either may come first:
   *  browsers don't allow sound before the player has touched something.
   *  音声には本体と送り先の両方が必要で、どちらが先にそろうかは決まっていない。
   *  プレイヤーが何か操作するまで、ブラウザは音を出させない。 */
  private connectSound(): void {
    const { audio, session } = this;
    this.out = audio && session && new SoundOut(session.gc, audio.ring, audio.rate);
  }

  /** One field: wait for what it needs, press the buttons, run it, and tell
   *  the page. Its picture and (if there is a ring) its sound have already gone
   *  their own ways by then.
   *  1 フィールドの処理。必要なものがそろうのを待ち、ボタンの状態を渡し、実行し
   *  て、ページに知らせる。そのときには、画像と（リングがあれば）音声は、
   *  それぞれ別の経路で送られている。 */
  private async run(session: Session, r: RunRequest): Promise<void> {
    await session.ready();
    const start = performance.now();
    const { gc, drawing, file } = session;
    const { waited } = file;
    if (drawing) {
      drawing.field = gc.vi.fields;
      drawing.began = r.began;
    }
    for (let i = 0; i < 4; i++) gc.si.setPad(i, r.pads[2 * i], r.pads[2 * i + 1]);
    if (this.out) this.out.on = r.sound;
    session.timed = r.meters;
    gc.runField();
    const sound = this.out?.take() ?? null;
    const now = performance.now();
    // Sometimes the file has to be read in the middle of a field after all.
    // それでもときどき、フィールドの途中でファイルを読むことになる。
    const ms = now - start - (file.waited - waited);
    const reply: FieldReply = {
      type: "frame", count: gc.vi.fields, ms, sound, fps: gc.vi.fieldsPerSecond, rumble: gc.si.rumble,
      meters: r.meters ? session.meters() : null,
    };
    this.send(reply, sound ? [sound.buffer] : []);
    this.noticeChanges(gc);
    session.remember(now);
  }
}

/** A checksum (SHA-256) of the disc's header and the game's program: see
 *  Condition.hash.
 *  ディスクのヘッダとゲームのプログラムのチェックサム（SHA-256）。
 *  Condition.hash を参照。 */
async function fingerprint(disc: { read(offset: number, length: number): Uint8Array }): Promise<string> {
  const header = disc.read(0, HEADER_BYTES);
  const at = new DataView(header.buffer, header.byteOffset).getUint32(PROGRAM);
  // A program (a "DOL") has up to 18 parts. Its header says where each begins
  // and how long it is; the end of the last one is the program's.
  // プログラム（"DOL"）は最大 18 個の部分からなる。それぞれの開始位置と長さは、
  // プログラムのヘッダに書かれている。最後の部分の終わりが、プログラムの終
  // わりになる。
  const parts = new DataView(disc.read(at, 0x100).slice().buffer);
  let length = 0x100;
  for (let i = 0; i < 18; i++) length = Math.max(length, parts.getUint32(4 * i) + parts.getUint32(0x90 + 4 * i));
  const program = disc.read(at, length);
  const all = new Uint8Array(HEADER_BYTES + length);
  all.set(header);
  all.set(program, HEADER_BYTES);
  return sha256Hex(all);
}
