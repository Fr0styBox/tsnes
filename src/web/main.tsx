/**
 * Entry point: index.html loads this file and Vite bundles everything it
 * imports. Good places to read on: app.tsx (the page), emu-host.ts (the
 * loop that runs a console in real time), ../cores (the consoles).
 */

import { render } from "preact";
import { App } from "./app";
import { ensureIsolation } from "./isolation";

// Needed for sharing memory with the audio thread; may reload the page once.
ensureIsolation();

render(<App />, document.getElementById("app")!);
