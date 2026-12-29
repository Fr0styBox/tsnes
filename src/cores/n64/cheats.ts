/**
 * GameShark codes (outside America: Action Replay).
 *
 * The GameShark sat between console and cartridge. It hooked itself into the
 * game's interrupt handler, and so got to run its own little program many
 * times per second: a list of codes, each of which changes something in RAM.
 * Because it does so again and again, the game can't change it back.
 *
 * A code is TTAAAAAA VVVV: a type, an address in RAM and a value.
 *
 *   80, 81    write 8 or 16 bits
 *   A0, A1    the same, past the CPU's cache (no difference here)
 *   88, 89    the same, but only while the GameShark's button is pressed
 *   D0, D1    do the next code only if there are these 8 or 16 bits at the
 *             address
 *   D2, D3    ... only if there aren't
 *   F0, F1    write once, when the console is switched on
 *   50        5000NNSS IIII: do the next code NN times, with the address
 *             going up by SS and the value by IIII each time
 *
 * The last kinds only mean something together with the code behind them. So
 * one cheat may be several codes, entered in one go: with line breaks,
 * spaces, or nothing in between, as every code has 12 digits.
 */

import type { Cheat } from "../shared/cheats";

const enum Kind {
  Write,
  /** While the button is pressed. */
  Button,
  Equal,
  NotEqual,
  /** At power-on. */
  Boot,
  Repeat,
}

export interface Code {
  readonly kind: Kind;
  /** Is it about 16 bits? */
  readonly wide: boolean;
  /** In RDRAM. */
  readonly address: number;
  readonly value: number;
}

const KINDS: Readonly<Record<number, Kind>> = {
  0x80: Kind.Write, 0xa0: Kind.Write, 0x88: Kind.Button, 0xa8: Kind.Button,
  0xd0: Kind.Equal, 0xd2: Kind.NotEqual, 0xf0: Kind.Boot, 0x50: Kind.Repeat,
};

/** The codes in a text. Throws if it isn't one or they make no sense. */
export function parseGameShark(input: string): Code[] {
  const digits = input.replace(/[\s:+,;]/g, "");
  if (!/^([0-9a-f]{12})+$/i.test(digits)) {
    throw new Error("expected GameShark codes like 8011A5D9 00FF");
  }
  const codes: Code[] = [];
  for (let i = 0; i < digits.length; i += 12) {
    const type = parseInt(digits.slice(i, i + 2), 16);
    const address = parseInt(digits.slice(i + 2, i + 8), 16);
    const value = parseInt(digits.slice(i + 8, i + 12), 16);
    const kind = KINDS[type === 0x50 ? type : type & 0xfe];
    if (kind === undefined) {
      throw new Error(`GameShark codes of type ${digits.slice(i, i + 2).toUpperCase()} are not supported`);
    }
    const wide = (type & 1) === 1;
    if (!wide && value > 0xff && kind !== Kind.Repeat) {
      throw new Error("a code for 8 bits with a value over FF");
    }
    codes.push({ kind, wide, address, value });
  }
  codes.forEach(({ kind }, i) => {
    const next = codes[i + 1]?.kind;
    if (kind === Kind.Repeat && next !== Kind.Write && next !== Kind.Button && next !== Kind.Boot) {
      throw new Error("a 50 code needs one that writes behind it");
    }
    if ((kind === Kind.Equal || kind === Kind.NotEqual) && next === undefined) {
      throw new Error("a D0-D3 code needs another one behind it, which it is the condition for");
    }
  });
  return codes;
}

export function parseN64Cheat(input: string, label?: string): Cheat {
  const [first] = parseGameShark(input);
  const source = input.trim();
  return {
    source,
    label: label || source,
    // The shared list of cheats has room for one address and value. The rest
    // is in the text, from which GameShark (below) gets everything.
    address: first.address,
    value: first.value,
    compare: null,
    enabled: true,
    isRamFreeze: true,
  };
}

/** Does what the codes say. */
export class GameShark {
  /** Texts that were taken apart before. (This runs every frame.) */
  private readonly parsed = new Map<string, Code[]>();

  constructor(
    private readonly read: (address: number) => number,
    private readonly write: (address: number, value: number) => void,
  ) {}

  /** `boot`: the console is being switched on. Otherwise a frame is over. */
  run(cheats: readonly Cheat[], button: boolean, boot: boolean): void {
    for (const cheat of cheats) {
      if (!cheat.enabled) continue;
      let codes = this.parsed.get(cheat.source);
      if (!codes) this.parsed.set(cheat.source, (codes = parseGameShark(cheat.source)));
      this.runCodes(codes, button, boot);
    }
  }

  private runCodes(codes: readonly Code[], button: boolean, boot: boolean): void {
    /** All conditions since the last code that did something. */
    let met = true;
    for (let i = 0; i < codes.length; i++) {
      let code = codes[i];
      if (code.kind === Kind.Equal || code.kind === Kind.NotEqual) {
        if ((this.at(code) === code.value) !== (code.kind === Kind.Equal)) met = false;
        continue;
      }
      let times = 1;
      let step = 0;
      let increase = 0;
      if (code.kind === Kind.Repeat) {
        times = (code.address >> 8) & 0xff;
        step = code.address & 0xff;
        increase = code.value;
        code = codes[++i];
      }
      const due = code.kind === Kind.Boot ? boot : !boot && (code.kind === Kind.Write || button);
      if (due && met) {
        for (let n = 0; n < times; n++) this.put(code.address + n * step, code.value + n * increase, code.wide);
      }
      met = true;
    }
  }

  private at({ address, wide }: Code): number {
    return wide ? (this.read(address) << 8) | this.read(address + 1) : this.read(address);
  }

  private put(address: number, value: number, wide: boolean): void {
    if (wide) this.write(address++, (value >> 8) & 0xff);
    this.write(address, value & 0xff);
  }
}
