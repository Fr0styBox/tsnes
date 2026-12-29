/**
 * Is the browser's optimizing compiler on?
 *
 * Browsers compile twice: quickly at first, and what runs often a second
 * time, well. Chrome lets people turn the second one off, per site, and
 * Android's most secure mode does it for all sites, since that compiler is
 * where many attacks begin. Then everything here is about ten times slower,
 * WebAssembly included, and no result means anything. No API tells, but a
 * loop does: well compiled, one round takes as long as one multiplication and
 * one addition, 4 cycles or so.
 *
 * Returns nanoseconds per round, of the fastest try: whatever else the device
 * is doing can only make a try slower.
 */
export function roundTime(): number {
  let best = Infinity;
  for (let i = 0; i < 12; i++) { // the first few aren't optimized yet
    const start = performance.now();
    const x = loop(500_000);
    const ns = (performance.now() - start) * 2; // ms for half a million rounds
    // The result has to be used for something, or a clever compiler would
    // leave out the loop. It's never 0.5.
    if (x !== 0.5 && ns < best) best = ns;
  }
  return best;
}

/** Each round needs the result of the one before, so the processor can't do
 *  several at once. */
function loop(n: number): number {
  let x = 1;
  for (let i = 0; i < n; i++) x = (Math.imul(x, 1664525) + 1013904223) | 0;
  return x;
}

/** For the report; null if everything is as it should be. */
export function optimizerWarning(): string | null {
  const ns = roundTime();
  return ns < 4 ? null : `JavaScript optimization seems to be OFF for this site (${ns.toFixed(1)} ns per round instead of 1 to 2). ` +
    "Results are far too slow. In Chrome: site settings, \"JavaScript optimization and security\".";
}
