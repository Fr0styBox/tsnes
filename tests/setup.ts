/**
 * Runs around every test (vite.config.ts, "setupFiles").
 *
 * Our tests compute without a pause, and vitest runs those of one file back to
 * back. A worker process then can't answer the main one for as long as the
 * whole file takes, and after a minute that counts as an error. So let it have
 * a turn after each test.
 *
 * すべてのテストの前後で動く（vite.config.ts の"setupFiles"）。
 *
 * ここのテストは休みなく計算し、vitest は同じファイルのテストを続けて実行する。
 * するとワーカープロセスは、ファイル全体が終わるまでメインプロセスに返事ができ
 * ず、1 分たつとエラーとみなされる。そこで、テストが終わるたびに返事をする機会
 * を与える。
 */

import { afterEach } from "vitest";

afterEach(() => new Promise<void>((resolve) => setImmediate(resolve)));
