/** Packs and unpacks save states, so that nobody else has to wait for it: see pack.ts.
 *  ステートを圧縮、展開する。ほかの処理を待たせないためのワーカー。pack.ts を参照。 */

import { pack, type PackReply, type PackRequest, unpack } from "./pack";

const reply = (message: PackReply, buffer: ArrayBufferLike | null): void =>
  (postMessage as (message: unknown, transfer: Transferable[]) => void)(message, buffer ? [buffer as ArrayBuffer] : []);

onmessage = async ({ data }: MessageEvent<PackRequest>) => {
  const { id } = data;
  try {
    if ("pack" in data) {
      const value = await pack(data.pack);
      reply({ id, value }, value.buffer);
    } else {
      const value = await unpack(data.unpack);
      reply({ id, value }, value.core.buffer);
    }
  } catch (error) {
    reply({ id, error: error instanceof Error ? error.message : String(error) }, null);
  }
};
