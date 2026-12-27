import { render } from "preact";
import { App } from "./app";
import { ensureIsolation } from "./isolation";

ensureIsolation();

render(<App />, document.getElementById("app")!);
