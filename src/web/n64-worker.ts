/**
 * The worker's entry point: a script that the browser runs on a thread of
 * its own (see n64-server.ts). Vite bundles it into a separate file, because
 * a worker starts out empty and has to load everything it uses.
 *
 * Inside a worker there is no page: no `document`, no `window`. `self` is
 * the worker itself, `postMessage` sends to the page that started it, and
 * `onmessage` gets what the page sends.
 */

import { N64Server, type Request } from "./n64-server";

// TypeScript is set up for pages here, where postMessage has other parameters.
const worker = self as unknown as {
  postMessage(message: unknown, transfer: Transferable[]): void;
  onmessage: (e: MessageEvent<Request>) => void;
};

const server = new N64Server((reply, transfer) => worker.postMessage(reply, transfer));

worker.onmessage = (e) => void server.handle(e.data);
