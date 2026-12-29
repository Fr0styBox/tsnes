/**
 * The sound program of Nintendo's own games, such as The Wind Waker. It is
 * known as the "Zelda" program, though many games use it that have nothing to
 * do with Zelda. This is its conversation with the main processor. What it does
 * to make sound is in zelda-mixer.ts.
 *
 * == Packets ==
 *
 * It takes commands of several words. The first mail says how many words will
 * come, together with an interrupt, and then each word is a mail. They go to a
 * queue, so the main processor needn't wait until a command is done:
 *
 *   0000 0005                                  5 words follow
 *   8100 0040  8xxx xxxx  8xxx xxxx  ...       command 1, with 64 voices, ...
 *
 * If the first mail is 0, it isn't a command, but says that voices are ready
 * (see below). When a command is done, the program answers DCD1 0004, "see my
 * next mail", and then F355 and the upper half of the command's first word.
 *
 * == Playing in turns ==
 *
 * Command 2 says: play for so many FRAMES, of 80 samples each. That's 2.5 ms. The
 * voices are described by blocks in RAM, and the main processor changes them
 * before each frame, which is how a melody plays. So the two take turns:
 *
 *   main processor                           DSP
 *
 *   command 2: play 7 frames  ------------>
 *   voices 0-15 are ready     ------------>  plays them
 *   voices 16-31 are ready    ------------>  plays them, too
 *   ...                                      (all voices are done)
 *                             <------------  F355 FF01: frame 1 is done
 *   voices 0-15 are ready     ------------>
 *   ...
 *                             <------------  F355 FF07: frame 7 is done
 *                             <------------  DCD1 0005: may I go on?
 *   CDD1 0003: go on          ------------>
 *
 * With "voices are ready" comes a mask, a bit for each of the 16, the first one
 * on top. Voices whose bit is 0 are left out.
 */

import type { Program, Voice } from "./program";
import type { ZeldaMixer } from "./zelda-mixer";

/** Voices that are said to be ready together. */
const BANK = 16;

/** Cycles of the main processor that things take on the DSP. Counted roughly,
 *  from the length of its loops. */
const TIME_FOR_COMMAND = 3_000;
const TIME_FOR_FRAME = 40_000;
const TIME_FOR_VOICE = 15_000;

/** What it's doing. */
const enum Doing {
  Nothing,
  Command, //  one that takes a moment
  Playing, //  plays a frame, or waits for voices
  Finishing, // all voices of a frame are done
  Asking, //   whether to go on, after the last frame
}

export class Zelda implements Program {
  /** Commands that haven't been looked at yet. */
  private readonly packets: number[][] = [];
  /** The one that is arriving, and how many of its words are missing. */
  private packet: number[] = [];
  private missing = 0;
  /** The next mail says which voices are ready. */
  private readyNext = false;

  private doing = Doing.Nothing;
  /** The upper half of the current command's first word. */
  private command = 0;
  /** Frames that were asked for, the current one, and the next voice in it. */
  private frames = 0;
  private frame = 0;
  private next = 0;
  /** So many voices are ready. */
  private ready = 0;
  /** Bits for voices to play, by bank. */
  private readonly masks = new Uint16Array(16);
  /** Commands to play so far. */
  lists = 0;

  /** Told about commands that aren't built. */
  onUnknown: (what: string) => void = () => {};

  constructor(private readonly voice: Voice, private readonly mixer: ZeldaMixer) {}

  start(): void {
    this.mixer.start();
    this.voice.say(0xdcd10000, true);
    this.voice.say(0xf3551111);
  }

  hear(mail: number): void {
    if (this.missing) {
      this.packet.push(mail);
      if (--this.missing) return;
      this.packets.push(this.packet);
      this.packet = [];
      this.work();
    } else if (this.readyNext) {
      this.readyNext = false;
      const bank = (mail >>> 16) & 15;
      this.masks[bank] = mail;
      this.ready = (bank + 1) * BANK;
      if (this.doing === Doing.Playing) this.play();
    } else if (this.doing === Doing.Asking && mail >>> 16 === 0xcdd1) {
      this.doing = Doing.Nothing;
      this.work();
    } else if (mail & 0xffff) this.missing = mail & 0xffff;
    else this.readyNext = true;
  }

  /** Says that a mail is coming, which can be seen from the mail itself. */
  nudge(): void {}

  /** Take the next command, if it isn't busy. */
  private work(): void {
    if (this.doing !== Doing.Nothing) return;
    const packet = this.packets.shift();
    if (!packet) return;
    this.command = packet[0] >>> 16;
    const low = packet[0] & 0xffff;
    switch ((this.command >> 8) & 0x3f) {
      case 1:
        this.mixer.setUp(low, packet[1], packet[2], packet[3], packet[4]);
        break;
      case 2:
        this.lists++;
        this.frames = this.command & 0xff;
        this.frame = 0;
        this.next = 0;
        this.mixer.begin(low, packet[1], packet[2]);
        this.mixer.beginFrame();
        this.doing = Doing.Playing;
        this.play();
        return;
      case 13: break; // memory for the delay of a surround sound filter, which it doesn't have
      default: this.onUnknown(`command ${packet.map((v) => (v >>> 0).toString(16)).join(" ")}`);
    }
    this.doing = Doing.Command;
    this.voice.later(TIME_FOR_COMMAND);
  }

  /** Play the voices that are ready, and the frame is done after the last. */
  private play(): void {
    const { mixer } = this;
    const count = mixer.voiceCount;
    let played = 0;
    for (; this.next < Math.min(this.ready, count); this.next++) {
      const wanted = (this.masks[this.next >> 4] >> (15 - (this.next & 15))) & 1;
      if (wanted && mixer.play(this.next)) played++;
    }
    this.time += played * TIME_FOR_VOICE;
    if (this.next < count) return;
    this.doing = Doing.Finishing;
    this.voice.later(TIME_FOR_FRAME + this.time);
    this.time = 0;
  }
  /** For the voices of this frame. */
  private time = 0;

  due(): void {
    const { voice } = this;
    voice.say(0xdcd10004, true);
    if (this.doing === Doing.Command) {
      voice.say((0xf3550000 | this.command) >>> 0);
      this.doing = Doing.Nothing;
      this.work();
      return;
    }
    // A frame is done. First of all forget which voices are ready, as the main
    // processor will soon say so for the next one.
    this.ready = 0;
    this.next = 0;
    this.frame++;
    voice.say((0xf355ff00 | this.frame) >>> 0);
    this.mixer.endFrame();
    if (this.frame < this.frames) {
      this.doing = Doing.Playing;
      this.mixer.beginFrame();
    } else {
      this.doing = Doing.Asking;
      voice.say(0xdcd10005, true);
    }
  }
}
