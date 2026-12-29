import type { RomImage } from "./ines";
import type { Clock, Mapper } from "./mapper";
import { Axrom } from "./mappers/axrom";
import { Cnrom } from "./mappers/cnrom";
import { Mmc1 } from "./mappers/mmc1";
import { Mmc3 } from "./mappers/mmc3";
import { Nrom } from "./mappers/nrom";
import { Uxrom } from "./mappers/uxrom";

export interface MapperOptions {
  /** Use the old-revision MMC3 IRQ semantics (1→0 transitions only).
   *  MMC3 の IRQ を古い版の動作にする（1→0 の変化のときだけ）。 */
  mmc3AltIrq?: boolean;
}

/**
 * Instantiates the right mapper for a parsed ROM. The mapper number is an index
 * assigned by the community (the iNES convention) for the banking hardware on
 * the cart's board.
 *
 * 解析済みの ROM に合うマッパーを作る。マッパー番号は、カートリッジの基板にある
 * バンク切り替え回路に、コミュニティが割り当てた番号（iNES の慣習）。
 */
export function createMapper(
  rom: RomImage,
  clock: Clock,
  opts: MapperOptions = {},
): Mapper {
  let mapper: Mapper;
  // The NES can only address 32 KiB of program and 8 KiB of graphics at a
  // time. Boards with more memory than that swap banks in and out, each in
  // its own way:
  //
  //   0  NROM   no banking at all (Super Mario Bros., Donkey Kong)
  //   1  MMC1   Nintendo's first mapper chip (Zelda, Metroid)
  //   2  UxROM  switches program banks (Mega Man, Castlevania)
  //   3  CNROM  switches graphics banks (Gradius)
  //   4  MMC3   fine-grained banks and a scanline counter (SMB3)
  //   7  AxROM  32 KiB program banks, one-screen mirroring (Battletoads)
  //
  // NES（ファミコン）が一度にアドレスを指定できるのは、プログラム 32 KiB と
  // グラフィック 8 KiB だけ。それより多くのメモリを積んだ基板は、それぞれの
  // やり方でバンクを切り替える。
  //
  //   0  NROM   切り替えなし（スーパーマリオブラザーズ、ドンキーコング）
  //   1  MMC1   任天堂の最初のマッパーチップ（ゼルダの伝説、メトロイド）
  //   2  UxROM  プログラムのバンクを切り替える（ロックマン、悪魔城ドラキュラ）
  //   3  CNROM  グラフィックのバンクを切り替える（グラディウス）
  //   4  MMC3   細かいバンクと走査線カウンタ（スーパーマリオブラザーズ 3）
  //   7  AxROM  プログラムは 32 KiB 単位、1 画面ミラーリング（バトルトード）
  switch (rom.mapperId) {
    case 0:
      mapper = new Nrom(rom, clock);
      break;
    case 1:
      mapper = new Mmc1(rom, clock);
      break;
    case 2:
      mapper = new Uxrom(rom, clock);
      break;
    case 3:
      mapper = new Cnrom(rom, clock);
      break;
    case 4:
      mapper = new Mmc3(rom, clock, opts.mmc3AltIrq);
      break;
    case 7:
      mapper = new Axrom(rom, clock);
      break;
    default:
      throw new Error(`mapper ${rom.mapperId} not supported (yet)`);
  }
  mapper.reset();
  return mapper;
}

/** Mapper ids the emulator can run, used by the UI for friendly errors.
 *  このエミュレーターで動くマッパーの番号。UI がわかりやすいエラーを出すのに
 *  使う。 */
export const SUPPORTED_MAPPERS: ReadonlyArray<number> = [0, 1, 2, 3, 4, 7];
