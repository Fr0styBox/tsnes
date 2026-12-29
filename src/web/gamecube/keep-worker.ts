/** Copies a disc into the browser's storage (discs.ts). In a worker, because
 *  only there files can be written directly, and because it takes a while.
 *  Answers with how much is done, 1 at the end; or with what went wrong.
 *  ディスクをブラウザのストレージにコピーする（discs.ts）。ワーカーで動かすの
 *  は、ファイルに直接書き込めるのがワーカーだけで、時間もかかるため。どこまで進
 *  んだかを返し、終わると 1 を返す。失敗したときはその内容を返す。 */

import { copy, type Keep } from "./discs";

onmessage = (e: MessageEvent<Keep>) => {
  copy(e.data, (part) => postMessage(part)).then(
    () => postMessage(1),
    (error: unknown) => postMessage(error instanceof Error ? error.message : String(error)),
  );
};
