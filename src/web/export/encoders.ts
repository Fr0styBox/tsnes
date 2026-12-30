/**
 * Which compression to use for a video, from what this browser has.
 *
 * WebCodecs gives a page access to the encoders and decoders that the browser and
 * the system have anyway, often in hardware. They only compress: pictures go in,
 * packets of bytes come out. To make a file from those is up to us (mp4.ts).
 *
 * The pictures are H.264, which plays everywhere. The sound is AAC for the same
 * reason. Some browsers can't make that, for example on Linux, so there it is
 * Opus. That may be in an MP4 as well, but not every video editor reads it.
 *
 * 動画の圧縮方式を、このブラウザで使えるものから選ぶ。
 *
 * WebCodecs を使うと、ブラウザやシステムが元から持っているエンコーダーとデコーダー
 * を、ページから利用できる。ハードウェアで処理されることも多い。行うのは圧縮だけで、
 * 画像を入れるとバイト列のパケットが出てくる。それをファイルにまとめるのは、こちらの
 * 仕事になる（mp4.ts）。
 *
 * 映像は、どこでも再生できる H.264 にする。音も同じ理由で AAC にする。ただし、Linux
 * など、AAC を作れないブラウザもあるので、そこでは Opus を使う。Opus も MP4 に入れて
 * よいことになっているが、読めない動画編集ソフトもある。
 */

import { TICKS } from "./mp4";

/** WebCodecs counts in microseconds. One tick is about 21 of them, so times come
 *  back exact.
 *  WebCodecs の時間の単位はマイクロ秒。1 刻みは約 21 マイクロ秒なので、元の値に正確に
 *  戻せる。 */
export const toMicroseconds = (ticks: number): number => Math.round((ticks * 1e6) / TICKS);
export const toTicks = (microseconds: number): number => Math.round((microseconds * TICKS) / 1e6);

/** H.264 has levels, which say how much a decoder has to be able to do: how many
 *  blocks of 16x16 pixels in a picture, and how many in a second. A file should
 *  name the lowest that is enough, so that it plays on as much as possible.
 *  H.264 には「レベル」があり、デコーダーに必要な能力を表す。1 枚の画像にある 16x16
 *  ピクセルのブロックの数と、1 秒あたりのブロックの数で決まる。できるだけ多くの機器
 *  で再生できるように、足りる中でいちばん低いレベルを書く。 */
const LEVELS = [
  { code: "28", blocks: 8192, perSecond: 245_760 }, // 4.0
  { code: "2a", blocks: 8704, perSecond: 522_240 }, // 4.2
  { code: "33", blocks: 36_864, perSecond: 983_040 }, // 5.1
];
/** High, Main and Baseline: the later, the simpler, and the bigger the file.
 *  High、Main、Baseline。後のものほど単純で、ファイルは大きくなる。 */
const PROFILES = ["6400", "4d00", "42e0"];

/** Bits per pixel. Pixel art has hard edges, which need more than a film would.
 *  1 ピクセルあたりのビット数。ドット絵は輪郭がくっきりしているので、実写の映像より
 *  多く必要になる。 */
const BITS_PER_PIXEL = 0.15;

export async function choosePictures(width: number, height: number, fps: number): Promise<VideoEncoderConfig> {
  const blocks = Math.ceil(width / 16) * Math.ceil(height / 16);
  const levels = LEVELS.filter((level) => blocks <= level.blocks && blocks * fps <= level.perSecond);
  for (const profile of PROFILES) {
    for (const { code } of levels) {
      const config: VideoEncoderConfig = {
        codec: `avc1.${profile}${code}`,
        width,
        height,
        framerate: fps,
        bitrate: Math.round(width * height * fps * BITS_PER_PIXEL),
        bitrateMode: "variable",
        // Lengths before each part, as MP4 wants it, not the markers of a
        // broadcast.
        // MP4 に合わせて、各部分の前に長さを付ける形式にする。放送用の、区切りの印を
        // 付ける形式ではない。
        avc: { format: "avc" },
      };
      if ((await VideoEncoder.isConfigSupported(config)).supported) return config;
    }
  }
  throw new Error("this browser can't make H.264 video of this size");
}

export async function chooseSound(channels: number): Promise<AudioEncoderConfig> {
  for (const codec of ["mp4a.40.2", "opus"]) {
    const config = { codec, sampleRate: TICKS, numberOfChannels: channels, bitrate: 96_000 * channels };
    if ((await AudioEncoder.isConfigSupported(config)).supported) return config;
  }
  throw new Error("this browser can't compress sound");
}

/**
 * How many ticks too late the sound comes out of a decoder.
 *
 * Both codecs work with windows that overlap, so the first packets have to
 * describe a time before the sound begins. For AAC the browser doesn't say how
 * much that is, and it depends on whose encoder it uses: Apple's adds 2112 ticks,
 * which is 44 ms or nearly three frames. So send a click through both encoder and
 * decoder, and see where it ends up. Opus says it in its description.
 *
 * デコーダーから出てくる音が、何刻み遅れるか。
 *
 * どちらのコーデックも、重なり合う窓を使って処理するので、最初のパケットは音が始まる
 * 前の時間を含むことになる。AAC では、それがどれだけの長さかをブラウザは教えてくれな
 * い。しかも、使われているエンコーダーによって違う。Apple のものでは 2112 刻みで、44
 * ms、つまり 3 フレーム近くになる。そこで、クリック音をエンコーダーとデコーダーに通
 * し、どこに出てくるかを調べる。Opus では、設定の説明に書かれている。
 */
export async function soundDelay(config: AudioEncoderConfig): Promise<number> {
  const LENGTH = 16_384;
  const CLICK = 8192;
  const packets: EncodedAudioChunk[] = [];
  let format: AudioDecoderConfig | undefined;
  const encoder = new AudioEncoder({
    output: (packet, more) => {
      packets.push(packet);
      format ??= more?.decoderConfig;
    },
    error: () => {}, // flush() fails as well / flush()も失敗する
  });
  encoder.configure(config);
  const channels = config.numberOfChannels;
  const data = new Float32Array(LENGTH * channels);
  // A short bump: the loudest sample is the one in its middle.
  // 短い山の形の音。いちばん大きいサンプルは、その中央にある。
  for (let i = -32; i <= 32; i++) {
    data.fill(0.9 * Math.cos((i / 64) * Math.PI), (CLICK + i) * channels, (CLICK + i + 1) * channels);
  }
  const sound = new AudioData({
    format: "f32", sampleRate: TICKS, numberOfFrames: LENGTH, numberOfChannels: channels, timestamp: 0, data,
  });
  encoder.encode(sound);
  sound.close();
  await encoder.flush();
  encoder.close();

  const description = soundSettings(format);
  if (config.codec === "opus") return opusDelay(description);

  let position = 0;
  let loudest = 0;
  let found = CLICK;
  const decoder = new AudioDecoder({
    output: (part) => {
      const samples = new Float32Array(part.numberOfFrames);
      part.copyTo(samples, { planeIndex: 0, format: "f32-planar" });
      part.close();
      samples.forEach((sample, i) => {
        if (sample <= loudest) return;
        loudest = sample;
        found = position + i;
      });
      position += samples.length;
    },
    error: () => {},
  });
  decoder.configure({ ...format!, description });
  for (const packet of packets) decoder.decode(packet);
  await decoder.flush();
  decoder.close();
  return Math.max(0, found - CLICK);
}

/** The "pre-skip" of the Opus header. / Opus のヘッダにある「pre-skip」。 */
const opusDelay = (head: Uint8Array): number => head[10] | (head[11] << 8);

/**
 * What a decoder has to know about the sound, from what the encoder says.
 *
 * For AAC, that should be two bytes or a few more. Safari puts them into the
 * descriptors that they have in an MP4 file (see mp4.ts), and its own decoder then
 * can't read them. So take them out again. Bare settings never begin with a 3: the
 * upper five bits are the kind of AAC, and there is no kind 0.
 *
 * 音についてデコーダーが知る必要のあること。エンコーダーが示すものから取り出す。
 *
 * AAC では、2 バイトか、それより少し長いだけのはず。ところが Safari は、MP4 ファイル
 * の中と同じ記述子（mp4.ts を参照）に包んで渡してきて、しかも自分のデコーダーではそれ
 * を読めない。そこで、中身を取り出す。包まれていない設定が 3 で始まることはない。上位
 * 5 ビットは AAC の種類で、0 という種類は存在しないため。
 */
export function soundSettings(format: AudioDecoderConfig | undefined): Uint8Array<ArrayBuffer> {
  if (!format?.description) throw new Error("this browser's encoder doesn't describe its sound");
  const bytes = bytesOf(format.description);
  if (bytes[0] !== 3) return bytes;
  // How many bytes of its own each descriptor has before the next one inside it.
  // 各記述子で、内側の次の記述子までに並ぶ、自分自身のデータのバイト数。
  const OWN: Record<number, number> = { 3: 3, 4: 13 };
  for (let at = 0; at < bytes.length; ) {
    const kind = bytes[at++];
    // Lengths have 7 bits in each byte. The top bit says that another follows.
    // 長さは 1 バイトに 7 ビットずつ入る。最上位ビットは、まだ続きがあることを示す。
    let length = 0;
    do length = (length << 7) | (bytes[at] & 0x7f);
    while (bytes[at++] & 0x80);
    if (kind === 5) return bytes.slice(at, at + length);
    if (!(kind in OWN)) break;
    at += OWN[kind];
  }
  throw new Error("this browser describes its AAC sound in an unknown way");
}

/** WebCodecs hands over descriptions as either kind of buffer.
 *  WebCodecs は、設定の説明をどちらの種類のバッファでも渡してくる。 */
export function bytesOf(data: AllowSharedBufferSource): Uint8Array<ArrayBuffer> {
  const view = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
  return new Uint8Array(view);
}
