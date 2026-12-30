/**
 * The motor in the N64's Rumble Pak, in GameCube controllers and in some Game
 * Boy cartridges, on whatever can shake here: a gamepad, or for player 1 without
 * one, the phone.
 *
 * The motor was either on or off, so games made it weaker by switching it on
 * and off quickly, for one frame in three, say. The real one was too heavy to
 * follow that and just turned slower. Browsers offer the opposite: effects
 * with a strength, which take a moment to start. So this follows the average.
 *
 * N64 の振動パックとゲームキューブのコントローラーに入っているモーターを、ここ
 * で震わせられるもので再現する。ゲームパッドか、プレイヤー 1 がゲームパッドを
 * 使っていなければスマートフォン本体を使う。
 *
 * モーターはオンかオフのどちらかしかない。そこでゲームは、たとえば 3 フレームの
 * うち 1 フレームだけオンにするというように素早く切り替えて、振動を弱くしてい
 * た。実物のモーターは重くてその速さについていけず、回転が遅くなるだけだった。
 * ブラウザの機能はその逆で、強さは指定できるが、始まるまでに少し時間がかかる。
 * そのため、ここではオンとオフの平均を強さとして使う。
 */

/** Gamepads can do this, but not all browsers, and TypeScript's DOM types
 *  promise too much.
 *  ゲームパッドにはこの機能があるが、対応していないブラウザもある。TypeScript
 *  の DOM の型は、どこでも使えるかのように書かれている。 */
interface Actuator {
  playEffect?(type: "dual-rumble", effect: object): Promise<unknown>;
}

/** An effect lasts a bit longer than the time to the next one, so that they
 *  join. In ms.
 *  1 回の振動は次の振動が始まるまでの時間より少し長く続くので、途切れずに
 *  つながる。単位は ms。 */
const EVERY = 80;
const LASTS = 120;

export class Rumble {
  private readonly strength = [0, 0, 0, 0];
  private readonly started = [0, 0, 0, 0];

  /** Call it after every frame. `motors` has a bit for each player.
   *  毎フレームの後に呼ぶ。`motors` にはプレイヤーごとに 1 ビットある。 */
  update(motors: number, gamepads: readonly (Gamepad | null)[], now: number): void {
    for (let player = 0; player < 4; player++) {
      const on = (motors >> player) & 1;
      const strength = (this.strength[player] += (on - this.strength[player]) * 0.3);
      if (strength < 0.15 || now - this.started[player] < EVERY) continue;
      this.started[player] = now;
      const pad = gamepads[player];
      if (pad) {
        const actuator = pad.vibrationActuator as Actuator | null | undefined;
        const effect = { duration: LASTS, strongMagnitude: strength, weakMagnitude: strength };
        // It is refused if the gamepad has no motor, for example.
        // たとえばゲームパッドにモーターがないと、拒否される。
        actuator?.playEffect?.("dual-rumble", effect).catch(() => {});
      } else if (player === 0 && "vibrate" in navigator) {
        // Phones have no strengths, but shorter is weaker. (iPhones don't
        // let web pages do this at all.)
        // スマートフォンでは強さを指定できないが、短くすれば弱く感じる。
        // （iPhone では、ウェブページから振動させることがまったくできない。）
        navigator.vibrate(Math.round(EVERY * strength));
      }
    }
  }
}
