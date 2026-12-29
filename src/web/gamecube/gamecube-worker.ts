/** The entry point of the worker that runs a GameCube game: connects
 *  gamecube-server.ts to the page, as n64-worker.ts does for the N64. A worker
 *  is started with a file of its own, and this is that file.
 *  ゲームキューブのゲームを動かすワーカーの入り口。gamecube-server.ts をページ
 *  につなぐ。N64 の n64-worker.ts と同じ役割。ワーカーは専用のファイルを指定し
 *  て起動するもので、これがそのファイルにあたる。 */

import { GameCubeServer, type Request } from "./gamecube-server";

// TypeScript is set up for pages here, where postMessage has other parameters.
// ここの TypeScript はページ用に設定されていて、ページの postMessage は引数が
// 違う。
const worker = self as unknown as {
  postMessage(message: unknown, transfer: Transferable[]): void;
  onmessage: (e: MessageEvent<Request>) => void;
};

const server = new GameCubeServer((reply, transfer) => worker.postMessage(reply, transfer));

worker.onmessage = (e) => void server.handle(e.data);
