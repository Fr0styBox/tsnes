/**
 * Numbers for rotating and scaling.
 *
 * The picture chip wants to know how far to go in the background, or in a
 * sprite, for one pixel to the right and for one line down (PA to PD; see
 * ../ppu/background.ts). A program would rather say "turned by 30 degrees, at half
 * the size". These two functions translate.
 *
 *   PA = cos(angle) * scale x     PB = -sin(angle) * scale x
 *   PC = sin(angle) * scale y     PD =  cos(angle) * scale y
 *
 * The scale is the wrong way around for people: 2 makes things half as large,
 * because two pixels are skipped at a time.
 *
 * 回転と拡大縮小のための数。
 *
 * 画面用のチップが知りたいのは、画面で右へ 1 ピクセル、または下へ 1 ライン
 * 進むとき、背景やスプライトの中をどれだけ進むか（PA〜PD。../ppu/background.ts
 * を参照）。一方、プログラムが言いたいのは「30 度回して、大きさは半分」
 * ということ。ここの 2 つの関数が、その間を翻訳する。式は上のとおり。
 *
 * 倍率は、人の感覚とは逆になる。2 にすると、2 ピクセルずつ飛ばすので、大きさは
 * 半分になる。
 */

import { Access, type Arm7tdmi } from "../cpu/arm7tdmi";
import { PROGRESS, spend } from "./step";

/** 256 angles for a circle, and 14 bits behind the point. The CPU has no
 *  sine, so the original has a table as well. (Browsers may differ in the last
 *  digits of `Math.sin`, but none of these is so close to a whole number that it
 *  would matter.)
 *  円周を 256 に分けた角度で、小数部は 14 ビット。CPU には正弦の
 *  計算がないので、本物も表を持っている。（`Math.sin` の最後の数桁は
 *  ブラウザによって違うかもしれないが、それで変わるほど整数に近い値は、この中に
 *  ない） */
const SINE = new Int16Array(256);
for (let i = 0; i < 256; i++) SINE[i] = Math.trunc(Math.sin((i * Math.PI) / 128) * 0x4000);

const matrix = new Int32Array(4);

/** `angle` has 16 bits, of which the upper 8 count.
 *  `angle` は 16 ビットで、使われるのは上位 8 ビット。 */
function calculate(scaleX: number, scaleY: number, angle: number): void {
  const sine = SINE[angle >>> 8];
  const cosine = SINE[((angle >>> 8) + 64) & 0xff];
  matrix[0] = (scaleX * cosine) >> 14;
  matrix[1] = -((scaleX * sine) >> 14);
  matrix[2] = (scaleY * sine) >> 14;
  matrix[3] = (scaleY * cosine) >> 14;
}

const signed = (value: number) => (value << 16) >> 16;

/** For each, besides the accesses. An estimate.
 *  アクセス以外に、1 組ごとにかかる時間。推定。 */
const BACKGROUND = 60;
const SPRITE = 40;

/**
 * SWI 0Eh, BgAffineSet: R2 times, from R0 to R1. A rotation needs a center that
 * stays where it is. So there is also a point of the background, and where on
 * the screen it should be, and the result includes the starting point for the
 * upper left corner.
 *
 *   source:  background x, y (32 bits), screen x, y, scale x, y, angle (16 each,
 *            and 2 bytes that aren't used)
 *   result:  PA, PB, PC, PD (16 each), x, y (32 each), as in the registers
 *
 * SWI 0Eh、BgAffineSet: R0 から R1 へ、R2 組を計算する。回転には、動かない
 * 中心が必要になる。そのため、背景の中の 1 点と、それを画面のどこに置くかも
 * 渡す。結果には、画面の左上にあたる開始点も入る。
 *
 *   入力: 背景の x、y（32 ビット）、画面の x、y、倍率 x、y、角度（各 16
 *         ビット。そのあとに、使われない 2 バイト）
 *   結果: PA、PB、PC、PD（各 16 ビット）、x、y（各 32 ビット）。レジスタと
 *         同じ形
 */
export function backgroundMatrix(cpu: Arm7tdmi): boolean {
  const { r, bus } = cpu;
  if (r[PROGRESS]++ === 0) spend(cpu, 10);
  if (r[2] <= 0) return true;
  const read = (offset: number) => signed(bus.read16(r[0] + offset, Access.NonSequential));
  const x = bus.read32(r[0], Access.NonSequential);
  const y = bus.read32(r[0] + 4, Access.NonSequential);
  const screenX = read(8);
  const screenY = read(10);
  calculate(read(12), read(14), read(16) & 0xffff);
  spend(cpu, BACKGROUND);
  for (let i = 0; i < 4; i++) bus.write16(r[1] + 2 * i, matrix[i] & 0xffff, Access.NonSequential);
  bus.write32(r[1] + 8, x - Math.imul(matrix[0], screenX) - Math.imul(matrix[1], screenY), Access.NonSequential);
  bus.write32(r[1] + 12, y - Math.imul(matrix[2], screenX) - Math.imul(matrix[3], screenY), Access.NonSequential);
  r[0] += 20;
  r[1] += 16;
  r[2]--;
  return false;
}

/**
 * SWI 0Fh, ObjAffineSet: the same for sprites, which always turn around their
 * center. R3 is the distance from one result to the next: 2 for a table, or 8
 * to write right into OAM, where the numbers of a matrix are 8 bytes apart.
 *
 * SWI 0Fh、ObjAffineSet: スプライト用。スプライトは必ず自分の中心を軸に回る。R3
 * は、結果の値と値の間隔。表にするなら 2、OAM に直接書くなら 8 にする。OAM
 * では、行列の値が 8 バイトおきに並ぶため。
 */
export function spriteMatrix(cpu: Arm7tdmi): boolean {
  const { r, bus } = cpu;
  if (r[PROGRESS]++ === 0) spend(cpu, 10);
  if (r[2] <= 0) return true;
  const read = (offset: number) => signed(bus.read16(r[0] + offset, Access.NonSequential));
  calculate(read(0), read(2), read(4) & 0xffff);
  spend(cpu, SPRITE);
  for (let i = 0; i < 4; i++) {
    bus.write16(r[1], matrix[i] & 0xffff, Access.NonSequential);
    r[1] += r[3];
  }
  r[0] += 8;
  r[2]--;
  return false;
}
