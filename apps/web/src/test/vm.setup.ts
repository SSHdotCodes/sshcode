// @effect-diagnostics nodeBuiltinImport:off - provide Node's streams to the test browser.
import * as NodeStreamWeb from "node:stream/web";
import { afterAll, vi } from "vite-plus/test";

// The normal jsdom environment inherits these from Node. A jsdom VM doesn't.
if (typeof document !== "undefined") {
  for (const name of ["ReadableStream", "TransformStream", "WritableStream"] as const) {
    if (!(name in globalThis)) Object.assign(globalThis, { [name]: NodeStreamWeb[name] });
  }
}

// Only the process is shared across contexts.
afterAll(() => {
  vi.unstubAllEnvs();
});
