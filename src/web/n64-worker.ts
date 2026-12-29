/**
 * The worker's entry point: a script that the browser runs on a thread of
 * its own (see n64-server.ts). Vite bundles it into a separate file, because
 * a worker starts out empty and has to load everything it uses.
 *
 * Inside a worker there is no page: no `document`, no `window`. `self` is
 * the worker itself, `postMessage` sends to the page that started it, and
 * `onmessage` gets what the page sends.
 *
 * ワーカーのエントリーポイント。ブラウザが専用のスレッドで動かすスクリプト
 * （n64-server.ts を参照）。ワーカーは空の状態から始まり、使うものをすべて自分
 * で読み込む必要があるので、Vite はこれを別のファイルとしてバンドルする。
 *
 * ワーカーの中にはページがなく、`document` も `window` もない。`self` は
 * ワーカー自身を指し、`postMessage` はワーカーを起動したページに送り、
 * `onmessage` はページから送られたものを受け取る。
 */

import { N64Server, type Request } from "./n64-server";

// TypeScript is set up for pages here, where postMessage has other parameters.
// ここでは TypeScript がページ用に設定されていて、ページの postMessage は引数が
// 異なる。
const worker = self as unknown as {
  postMessage(message: unknown, transfer: Transferable[]): void;
  onmessage: (e: MessageEvent<Request>) => void;
};

const server = new N64Server((reply, transfer) => worker.postMessage(reply, transfer));

worker.onmessage = (e) => void server.handle(e.data);
