/**
 * Runs around every test (vite.config.ts, "setupFiles").
 *
 * Our tests compute without a pause, and vitest runs those of one file back to
 * back. A worker process then can't answer the main one for as long as the
 * whole file takes, and after a minute that counts as an error. So let it have
 * a turn after each test.
 */

import { afterEach } from "vitest";

afterEach(() => new Promise<void>((resolve) => setImmediate(resolve)));
