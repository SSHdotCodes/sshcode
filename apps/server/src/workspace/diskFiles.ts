// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";

export type FileHandle = NodeFSP.FileHandle;

// Electron treats every .asar as a directory, even one still downloading. Project operations
// need the file on disk. Leave Electron's filesystem in place for the app's own modules and assets.
export const diskFiles =
  (process.getBuiltinModule("original-fs/promises") as typeof NodeFSP | undefined) ?? NodeFSP;

/** A path Electron answers as a folder whatever is there: it goes by the name alone, in any letter case. */
export const namesArchive = (path: string) =>
  process.versions.electron !== undefined && /\.asar[\\/]*$/iu.test(path);
