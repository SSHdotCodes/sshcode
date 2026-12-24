/**
 * MiniMax Code keeps every chat in SQLite through `better-sqlite3`, whose compiled part is
 * fetched by an install script. No install script runs for a verified release, so without this
 * step the program starts and then fails every chat. It fetches the publisher's ready-made part
 * for this Node and accepts only a file whose SHA-256 the verified release itself lists, that
 * also loads and answers a query. Run it with Node: `<node_modules folder> <runtime package>`.
 * A runtime that no longer needs `better-sqlite3` is left as it is.
 */
export const npmNativeAddonScript = String.raw`
import child from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
const [modules, runtime] = process.argv.slice(1);
const addon = "better-sqlite3";
const load = createRequire(path.join(modules, runtime, "package.json"));
const manifest = load("./package.json");
if ({ ...manifest.dependencies, ...manifest.optionalDependencies }[addon]) {
  const folder = path.dirname(load.resolve(addon + "/package.json"));
  const { version } = JSON.parse(fs.readFileSync(path.join(folder, "package.json"), "utf8"));
  const own = await import(pathToFileURL(path.join(modules, runtime, "verify-native-install.mjs")));
  const trusted = own.TRUSTED_BETTER_SQLITE3_PREBUILD_SHA256?.[version] ?? [];
  const fetcher = createRequire(path.join(folder, "package.json")).resolve("prebuild-install/bin.js");
  child.execFileSync(process.execPath, [fetcher], { cwd: folder, stdio: "ignore", timeout: 90000 });
  const built = path.join(folder, "build/Release/better_sqlite3.node");
  const hash = crypto.createHash("sha256").update(fs.readFileSync(built)).digest("hex");
  if (!trusted.includes(hash)) {
    fs.rmSync(path.join(folder, "build"), { recursive: true, force: true });
    throw new Error("Unverified SQLite addon");
  }
  const db = new (load(addon))(":memory:");
  if (db.prepare("SELECT 1 AS value").get().value !== 1) throw new Error("SQLite addon failed");
  db.close();
}
`;
