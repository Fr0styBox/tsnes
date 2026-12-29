/** See n64_systemtest.ts. / n64_systemtest.ts を参照。 */

import { describe, it } from "vitest";
import { haveSystemTest, runSystemTest } from "./n64_systemtest";

describe.skipIf(!haveSystemTest)("nemu64-test", () => {
  it("passes with the interpreters", { timeout: 180_000 }, () => runSystemTest(false));
});
