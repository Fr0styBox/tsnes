/**
 * The BIOS: 16 KB of ROM inside the console, at address 0.
 *
 * It does two things. When the console is switched on, it shows the logo,
 * checks the cartridge, and starts the game. After that it is a library: with
 * the instruction SWI, a game can call about 40 functions, such as dividing
 * (the CPU can't), copying memory, unpacking graphics, or sleeping until the
 * next picture.
 *
 * Nintendo's BIOS is under copyright, so we have our own. The functions are
 * written in TypeScript, in the other files here. But the CPU doesn't know
 * TypeScript. When it is interrupted or executes SWI, it jumps to a fixed
 * address and expects ARM instructions. This is that part: a very small ARM
 * program, in which one special instruction hands over to us.
 *
 * Some places are exactly as in the original, because games can notice. They
 * know what is on the stack while an interrupt is handled, and they can read
 * the last instruction that was fetched from here (see `readBios` in
 * ../bus.ts), so there are four addresses where that has to be right. GBATEK
 * documents all of it.
 *
 * BIOS。本体の中にある 16 KB の ROM で、アドレス 0 から始まる。
 *
 * 仕事は 2 つある。電源が入ると、ロゴを出し、カートリッジを調べ、ゲームを
 * 始める。そのあとはライブラリになる。ゲームは SWI 命令で、約 40 の関数を
 * 呼べる。割り算（CPU にはできない）、メモリのコピー、グラフィックの展開、次の
 * 画面まで眠ることなど。
 *
 * 任天堂の BIOS には著作権があるので、自作のものを使う。関数は TypeScript で
 * 書かれ、このフォルダのほかのファイルにある。しかし、CPU は TypeScript を
 * 知らない。割り込みや SWI があると、決まったアドレスへジャンプし、そこに ARM
 * の命令があるものと思っている。それがこの部分で、ごく小さな ARM の
 * プログラムになっている。途中にある 1 つの特別な命令が、こちらに処理を渡す。
 *
 * いくつかの箇所は、本物とまったく同じにしてある。ゲームが
 * 気づくことがあるため。ゲームは、割り込みの処理中にスタックに何があるかを
 * 知っている。また、ここから最後に読まれた命令を読むこともできる（../bus.ts の
 * `readBios` を参照）。そのため、4 か所のアドレスはそのとおりにしておく。すべて
 * GBATEK に記録がある。
 */

/**
 * "Our turn." ARM has left some patterns undefined, for extra chips the GBA
 * doesn't have. In the BIOS, we give two of them a meaning. (cpu/arm.ts)
 *
 * 「こちらの番」。ARM は、GBA にはない追加チップのために、いくつかの命令を
 * 未定義のまま残している。BIOS の中では、そのうち 2 つに意味を与える。
 * （cpu/arm.ts）
 */
const CALL_FUNCTION = 0xe7f000f0;
const START_GAME = 0xe7f001f0;

/** Is this trap for starting the game? Otherwise it is for a function.
 *  このトラップはゲームの開始用か。そうでなければ関数用。 */
export function isStart(trap: number): boolean {
  return trap >>> 0 === START_GAME;
}

/** What is on the data lines of the BIOS when the game begins: an instruction
 *  of the original's last steps.
 *  ゲームが始まるときに、BIOS のデータ線に残っているもの。本物が最後に読んだ
 *  命令の 1 つ。 */
export const LAST_WORD_OF_START = 0xe129f000 | 0;

// prettier-ignore
const PROGRAM: readonly [address: number, instruction: number][] = [
  // -- The vectors: where the CPU goes. Room for one instruction each. --
  // ベクタ: CPU がジャンプする先。それぞれに 1 命令分の場所がある
  [0x000, START_GAME],  // reset: only if a game jumps here itself / リセット: ゲームが自分で来た場合だけ
  [0x004, 0xe1b0f00e],  // undefined instruction:  movs  pc, lr   ignore it / 未定義命令: 無視する
  [0x008, 0xea00004c],  // SWI:                    b     140h
  [0x00c, 0xe25ef004],  // these two can't happen: subs  pc, lr, #4 / この 2 つは起きない
  [0x010, 0xe25ef004],
  [0x018, 0xea000042],  // interrupt:              b     128h / 割り込み: 128h へ
  [0x01c, 0xe25ef004],  // fast interrupt: the wire isn't connected / 高速割り込み: 線がつながっていない

  // -- An interrupt. The handler is the game's. It has left the address in
  //    03007FFC, and may use R0-R3 and R12 freely, as any function in C may. So
  //    those are saved here. --
  // 割り込み。ハンドラはゲームのもの。アドレスは 03007FFC に置いてあり、C の
  // 関数と同じように、R0〜R3 と R12 を自由に使ってよい。そこで、ここで
  // 保存しておく
  [0x128, 0xe92d500f],  // stmfd sp!, {r0-r3, r12, lr}
  // 04000000 minus 4 is 03FFFFFC. The fast RAM repeats every 32 KB, so that is
  // the same place as 03007FFC, and the address fits into one instruction.
  // 04000000 から 4 を引くと 03FFFFFC。高速 RAM は 32 KB ごとに
  // 繰り返されるので、03007FFC と同じ場所になる。これなら、アドレスが 1 つの
  // 命令に収まる。
  [0x12c, 0xe3a00301],  // mov   r0, #04000000h
  [0x130, 0xe28fe000],  // add   lr, pc, #0      return to 138h (PC is 8 ahead) / 138h に戻る（PC は 8 先を指す）
  [0x134, 0xe510f004],  // ldr   pc, [r0, #-4]   go to the handler / ハンドラへ
  [0x138, 0xe8bd500f],  // ldmfd sp!, {r0-r3, r12, lr}
  // LR is 4 too large by design. SUBS with PC as its target also restores the
  // status, and with it the mode, Thumb, and whether interrupts are allowed.
  // LR は、もともと 4 大きい。結果を PC に入れる SUBS は、ステータスも元に
  // 戻す。それで、モード、Thumb、割り込みの許可も元どおりになる。
  [0x13c, 0xe25ef004],  // subs  pc, lr, #4

  // -- SWI. The CPU is in Supervisor mode, with interrupts off, and LR points
  //    behind the SWI. The number of the function is part of that instruction,
  //    and the CPU doesn't tell us, so it has to be read from there. In Thumb it
  //    is the lower byte, in ARM the third: both are at LR - 2. --
  // SWI。CPU は Supervisor モードで割り込みはオフ、LR は SWI の次を指す。関数の
  // 番号は命令の中にあるが、CPU は教えてくれないので、そこから読む必要がある。
  // Thumb では下位バイト、ARM では 3 番目のバイトで、どちらも LR - 2 の
  // 位置にある
  [0x140, 0xe92d5800],  // stmfd sp!, {r11, r12, lr}
  [0x144, 0xe55ec002],  // ldrb  r12, [lr, #-2]  the function's number / 関数の番号
  // Functions run in System mode, on the game's own stack, and with interrupts
  // on if they were on before: a long copy must not hold up the music.
  // 関数は System モードで、ゲーム自身のスタックを使って動く。もともと
  // 割り込みがオンだったなら、オンのままにする。長いコピーの間に音楽が
  // 止まってはいけないため。
  [0x148, 0xe14fb000],  // mrs   r11, spsr       the game's status / ゲームのステータス
  [0x14c, 0xe92d0800],  // stmfd sp!, {r11}      in case an interrupt uses SWI, too / 割り込みも SWI を使う場合のため
  [0x150, 0xe20bb080],  // and   r11, r11, #80h  keep only "interrupts off" / 「割り込みオフ」だけ残す
  [0x154, 0xe38bb01f],  // orr   r11, r11, #1Fh  System mode / System モード
  [0x158, 0xe129f00b],  // msr   cpsr, r11
  [0x15c, 0xe92d4004],  // stmfd sp!, {r2, lr}   (the game's LR this time) / （今回はゲームの LR）
  [0x160, 0xe3a0b000],  // mov   r11, #0         see bios.ts / bios.ts を参照
  [0x164, 0xe1a00000],  // nop
  [0x168, 0xe28fe000],  // add   lr, pc, #0      return to 170h / 170h に戻る
  [0x16c, 0xea00000f],  // b     1B0h
  [0x170, 0xe8bd4004],  // ldmfd sp!, {r2, lr}
  [0x174, 0xe3a0c0d3],  // mov   r12, #D3h       back to Supervisor, interrupts off / Supervisor に戻る。割り込みはオフ
  [0x178, 0xe129f00c],  // msr   cpsr, r12
  [0x17c, 0xe8bd0800],  // ldmfd sp!, {r11}
  [0x180, 0xe169f00b],  // msr   spsr, r11
  [0x184, 0xe8bd5800],  // ldmfd sp!, {r11, r12, lr}
  [0x188, 0xe1b0f00e],  // movs  pc, lr          return, and restore the status / 戻って、ステータスも元に戻す
  // Never executed. But it is fetched before the CPU leaves, so it is what a
  // game finds in the BIOS after a call.
  // 実行はされない。しかし、CPU がここを出る前に読み込まれるので、
  // 呼び出しのあとにゲームが BIOS を読むと、これが見える。
  [0x190, 0xe3a02004],

  // -- All functions. In the original, the one for sleeping is here, and it is the
  //    one where a game can tell: the address is what an interrupt that wakes the
  //    CPU leaves on the stack. (Test ROMs: alyosha's irq/halt_pc_*.) --
  // すべての関数。本物では、眠るための関数がここにあり、ゲームが違いに
  // 気づくのもこれ。CPU を起こした割り込みが、このアドレスをスタックに残すため
  // （テスト ROM: alyosha の irq/halt_pc_*）
  [0x1b0, CALL_FUNCTION],
  [0x1b4, 0xe12fff1e],  // bx    lr
];

/** The BIOS as bytes. / BIOS をバイト列にしたもの。 */
export function buildBios(): Uint8Array {
  const words = new Uint32Array(0x4000 / 4);
  for (const [address, instruction] of PROGRAM) words[address / 4] = instruction;
  return new Uint8Array(words.buffer);
}
