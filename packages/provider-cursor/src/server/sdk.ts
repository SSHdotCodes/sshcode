// @effect-diagnostics nodeBuiltinImport:off -- The SDK must load from disk beside its Webpack chunks.
import * as NodeModule from "node:module";

// Cursor's Webpack chunks and local helpers must stay beside the SDK entry.
// createRequire also loads that disk-backed package from a Node SEA executable.
const requireCursorSdk = NodeModule.createRequire(import.meta.url);
// Loading the SDK is a large part of the server's start, so it waits for the first thing that
// talks to Cursor. `require` keeps the module, so asking again costs a lookup.
export const cursorSdk = () => requireCursorSdk("@cursor/sdk") as typeof import("@cursor/sdk");
export const cursorSdkSqlite = () =>
  requireCursorSdk("@cursor/sdk/sqlite") as typeof import("@cursor/sdk/sqlite");
