# NES のコア

[English](README.md) | 日本語

北米版と日本版の NES（ファミコン）を、サイクル単位で正確に再現します（NTSC、RP2A03G と RP2C02G）。CPU のメモリアクセス 1 回が CPU の 1 サイクルにあたり、その間に PPU は 3 ドット、APU は 1 サイクル進みます。チップはいつもこのように一緒に進むので、スケジューラはなく、あるチップが別のチップに追いつくための処理もありません。

このコアの詳しい案内は [docs/ARCHITECTURE.ja.md](../../../docs/ARCHITECTURE.ja.md) にあります。このページでは概要だけを説明します。

## ファイルの構成

| ファイル | 内容 |
|---|---|
| [nes.ts](nes.ts) | NES 本体。チップをつなぎ、フレームを進め、状態を保存します |
| [bus.ts](bus.ts) | メモリマップ、タイミング、オープンバス、2 種類の DMA。**ここから読み始めてください。** |
| [cpu/cpu.ts](cpu/cpu.ts) | 6502。非公式命令を含む 256 個すべてのオペコードと、割り込み |
| [cpu/trace.ts](cpu/trace.ts) | nestest と比べるための、Nintendulator 形式のログ |
| [ppu/ppu.ts](ppu/ppu.ts) | 画面。1 ドットずつ描きます |
| [apu/](apu/) | 5 つの音声チャンネル、フレームカウンタ、ミキサー |
| [cart/](cart/) | iNES 形式と、マッパーごとに 1 つのファイル |
| [cheats.ts](cheats.ts) | Game Genie のコードと、アドレスと値を直接書くコード |

## カートリッジ

| マッパー | 基板 | 代表的なゲーム |
|---|---|---|
| 0 | NROM | スーパーマリオブラザーズ、ドンキーコング |
| 1 | MMC1 | ゼルダの伝説、メトロイド |
| 2 | UxROM | ロックマン、悪魔城ドラキュラ |
| 3 | CNROM | グラディウス |
| 4 | MMC3 | スーパーマリオブラザーズ 3 |
| 7 | AxROM | バトルトード |

ライセンスを受けて発売されたゲームの、およそ 85〜90% にあたります。

## テストの結果

どれも、`npm run download-roms` を済ませれば `npm test` で実行されます。

| テスト | 結果 |
|---|---|
| [AccuracyCoin](https://github.com/100thCoin/AccuracyCoin) | 147/147 |
| nestest（サイクルと PPU の列も含めて、基準ログと比較） | 8,991/8,991 行 |
| instr_test-v5 | 16/16 と、全体をまとめた ROM 2 つ |
| instr_timing、instr_misc | 2/2、4/4 |
| branch_timing_tests、cpu_timing_test6 | 3/3、1/1 |
| cpu_interrupts_v2 | 5/5 |
| cpu_dummy_reads、cpu_dummy_writes、cpu_exec_space | 1/1、2/2、2/2 |
| cpu_reset、apu_reset | 2/2、6/6 |
| ppu_vbl_nmi、vbl_nmi_timing | 10/10、7/7 |
| sprite_hit_tests、sprite_overflow_tests | 11/11、5/5 |
| oam_read、oam_stress、ppu_open_bus、ppu_read_buffer | それぞれ 1/1 |
| blargg_ppu_tests | 5/5 |
| apu_test | 8/8 |
| mmc3_test | 5/5（6 つ目は、別のチップである MMC6 用） |

このほかに、2 回実行した結果が同じになること、ステートセーブを読み込んだ後の動作がまったく同じになること、ムービーが 1 ビットも違わず再生されることも、テストで確かめています。

タイミングの定数の一部は、これらの ROM で値を試しながら決めました。組み合わせて初めて正しく動くものもあります。定数のそばのコメントに、根拠になった ROM の名前が書いてあります。1 つでも変えたら、必ずすべてのテストを実行し直してください。

## 未対応のもの

- PAL 版の本体と Dendy。
- そのほかのマッパー。MMC5、音声チャンネルを追加した日本の基板、ディスクシステムなど。
- 光線銃（Zapper）、4 人用アダプタ、そのほかの周辺機器。
