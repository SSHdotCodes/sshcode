// @effect-diagnostics nodeBuiltinImport:off
// Runs before any Effect runtime exists, so it stays on Node built-ins.
import * as NodeModule from "node:module";

/**
 * Electron shows an .asar file as a folder, so its async `rm` fails with ENOTEMPTY on any folder
 * that holds one: a downloaded update of this app, or a project with Electron in it. Deleting
 * never needs to look inside an archive, so the app and its server delete with the plain `rm`.
 */
if (process.versions.electron) {
  const load = NodeModule.createRequire(process.execPath);
  const patched = load("node:fs") as typeof import("node:fs");
  const plain = load("original-fs") as typeof import("node:fs");
  Object.assign(patched, { rm: plain.rm });
  Object.assign(patched.promises, { rm: plain.promises.rm });
  NodeModule.syncBuiltinESMExports();
}
