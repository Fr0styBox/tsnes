/**
 * SNES cartridge loading: finding the header and the memory mapping.
 *
 * SNES ROMs have no container format like iNES: the file is the ROM itself.
 * Some files start with an extra 512-byte header that old copier devices added,
 * which shows in the size (size % 1024 == 512). The cartridge's own header is
 * inside the ROM, at an offset that depends on the mapping:
 *
 *   LoROM  $7FB0-$7FFF  (32 KiB banks mapped at $8000-$FFFF)
 *   HiROM  $FFB0-$FFFF  (64 KiB banks mapped at $C0-$FF:0000)
 *
 * The offset depends on the mapping, and the mapping is what we want to find
 * out. So, like other loaders, this one looks at both places, scores how
 * plausible each is as a header (a matching checksum pair, a legal mode byte, a
 * printable title, vectors that point at ROM) and takes the better one.
 *
 * SNES（スーパーファミコン）のカートリッジの読み込み。ヘッダを探し、
 * メモリマッピングの方式を判別する。
 *
 * SNES の ROM には iNES のような入れ物の形式がなく、ファイルの中身がそのまま
 * ROM になっている。昔のコピー機器が付けた 512 バイトの余分なヘッダが先頭にある
 * こともあり、これはサイズで分かる（size % 1024 == 512）。カートリッジ本来の
 * ヘッダは ROM の中にあり、その位置はマッピングによって変わる。
 *
 *   LoROM  $7FB0-$7FFF  （32 KiB のバンクを $8000-$FFFF に配置）
 *   HiROM  $FFB0-$FFFF  （64 KiB のバンクを $C0-$FF:0000 に配置）
 *
 * 位置はマッピングで決まるが、知りたいのはそのマッピングである。そこで他の
 * ローダーと同じように、両方の候補を調べ、ヘッダとしてどれだけもっともらしいか
 * （チェックサムの組が合う、モードバイトが正しい値、タイトルが表示できる文字、
 * ベクタが ROM を指している）を点数にして、高いほうを選ぶ。
 */

export interface SnesCart {
  rom: Uint8Array;
  mapping: "lorom" | "hirom" | "exhirom";
  title: string;
  /** Cartridge SRAM (battery-backed when sramSize > 0; we persist all).
   *  カートリッジの SRAM（sramSize > 0 なら電池でバックアップ。ここではすべて
   *  保存する）。 */
  sram: Uint8Array;
  sramSize: number;
  hasBattery: boolean;
  fastRom: boolean;
}

function scoreHeader(rom: Uint8Array, base: number, hirom: boolean): number {
  if (base + 0x50 > rom.length) return -1000;
  let score = 0;

  // Checksum + complement should XOR to $FFFF (weight: strong).
  // チェックサムとその補数の XOR は $FFFF になるはず（配点は高め）。
  const checksum = rom[base + 0x2e] | (rom[base + 0x2f] << 8);
  const complement = rom[base + 0x2c] | (rom[base + 0x2d] << 8);
  if ((checksum ^ complement) === 0xffff) score += 8;

  // Mode byte's mapping bits should agree with where we're looking.
  // モードバイトのマッピングのビットは、いま調べている位置と一致するはず。
  const mode = rom[base + 0x25];
  if ((mode & 0x0f) === (hirom ? 0x01 : 0x00)) score += 4;
  if ((mode & 0x0f) === 0x05 && hirom) score += 4; // ExHiROM
  if ((mode & 0xe0) === 0x20) score += 2; // high bits always 001 / 上位ビットは常に 001

  // Reset vector must land in ROM space ($8000+ of bank 0).
  // リセットベクタは ROM の領域（バンク 0 の $8000 以降）を指していなければなら
  // ない。
  const reset = rom[base + 0x4c] | (rom[base + 0x4d] << 8);
  if (reset >= 0x8000) score += 4;

  // Title is 21 bytes of (mostly) printable JIS X 0201.
  // タイトルは 21 バイトで、（ほとんどが）表示できる JIS X 0201 の文字。
  let printable = 0;
  for (let i = 0; i < 21; i++) {
    const c = rom[base + 0x10 + i];
    if (c === 0x20 || (c >= 0x20 && c < 0x7f)) printable++;
  }
  if (printable >= 18) score += 2;

  return score;
}

export function parseSnesRom(fileBytes: Uint8Array): SnesCart {
  // Strip a copier header if present.
  // コピー機器のヘッダがあれば取り除く。
  let rom =
    fileBytes.length % 1024 === 512 ? fileBytes.slice(512) : fileBytes;
  if (rom.length < 0x8000) throw new Error("file too small to be an SNES ROM");

  // Pad the size to a power of two, which keeps the math for bank mirroring
  // simple.
  // バンクのミラーリングの計算が簡単になるように、サイズを 2 のべき乗に
  // そろえる。
  if ((rom.length & (rom.length - 1)) !== 0) {
    let size = 1;
    while (size < rom.length) size <<= 1;
    const padded = new Uint8Array(size);
    padded.set(rom);
    // Mirror the tail region instead of zero-filling (what most carts'
    // address decoding does with partial chips).
    // 0 で埋めずに、末尾の部分をミラーする（半端な容量のチップを積んだ
    // カートリッジの多くは、アドレスデコードの結果としてこうなる）。
    padded.set(rom.subarray(rom.length - (size - rom.length)), rom.length);
    rom = padded;
  }

  const loScore = scoreHeader(rom, 0x7fb0, false);
  const hiScore = rom.length >= 0x10000 ? scoreHeader(rom, 0xffb0, true) : -1000;
  const hirom = hiScore > loScore;
  const base = hirom ? 0xffb0 : 0x7fb0;

  const mode = rom[base + 0x25];
  const mapping: SnesCart["mapping"] =
    (mode & 0x0f) === 0x05 ? "exhirom" : hirom ? "hirom" : "lorom";
  const fastRom = (mode & 0x10) !== 0;

  const chipset = rom[base + 0x26];
  // RAM size byte: 1 KiB << n (0 = none).
  // RAM 容量のバイト: 1 KiB << n（0 なら無し）。
  const sramShift = rom[base + 0x28];
  const sramSize = sramShift > 0 && sramShift <= 12 ? 1024 << sramShift : 0;
  // Chipset values with battery: 02 (ROM+RAM+battery), 05/06, etc.
  // 電池付きのチップ構成の値: 02（ROM、RAM、電池）、05/06 など。
  const hasBattery = sramSize > 0 && [0x02, 0x05, 0x06, 0x09, 0x0a].includes(chipset);

  let title = "";
  for (let i = 0; i < 21; i++) {
    const c = rom[base + 0x10 + i];
    title += c >= 0x20 && c < 0x7f ? String.fromCharCode(c) : " ";
  }

  return {
    rom,
    mapping,
    title: title.trim(),
    sram: new Uint8Array(sramSize || 0),
    sramSize,
    hasBattery,
    fastRom,
  };
}
