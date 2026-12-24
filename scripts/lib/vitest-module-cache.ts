// @effect-diagnostics nodeBuiltinImport:off - runs inside the Vitest process, outside any Effect runtime.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import "vite-plus/test/config";
import type { Plugin } from "vite-plus";

const repoRoot = NodeURL.fileURLToPath(new URL("../..", import.meta.url));

/**
 * Compiled code kept between local runs; CI starts clean. Spread into `test`.
 * Vitest keeps the transforms of this repo's modules; Node keeps the bytecode of
 * everything it loads itself (dependencies, and the processes tests start). Both
 * live in the folder Vitest empties when the lockfile changes.
 */
export const persistentTestCaches: {
  fsModuleCache?: boolean;
  env?: Record<string, string>;
} =
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Vite config runs on the test host.
  process.platform === "linux" && !process.env.CI
    ? {
        fsModuleCache: true,
        env: {
          NODE_COMPILE_CACHE:
            process.env.NODE_COMPILE_CACHE ??
            NodePath.join(repoRoot, "node_modules/.vitest-cache/node-compile"),
        },
      }
    : {};
const MODULE_EXTENSIONS = [".mjs", ".js", ".mts", ".ts", ".jsx", ".tsx", ".json", ".cjs", ".cts"];
/** A quoted relative or `~/` path: imports, `vi.mock`, `new URL(…, import.meta.url)`. */
const PATH_SPECIFIER = /["'`](\.\.?(?:\/[^"'`\n\\]*)?|~\/[^"'`\n\\]+)["'`]/g;
/** Vite expands these into the list of matching files, which no key here can follow. */
const FILE_LIST_IMPORT = /(?:\bimport\s*\(|\bnew\s+URL\s*\()\s*`[^`]*\$\{/;
const MANIFEST = /^(?:package\.json|tsconfig.*\.json|babel\.config\..*|\.babelrc.*)$/;

function entries(directory: string): ReadonlySet<string> {
  try {
    return new Set(NodeFS.readdirSync(directory));
  } catch {
    return new Set();
  }
}

/** The files that exist and could answer each path this module names. */
export function resolvedPaths(file: string, sourceCode: string, webSource: string): string {
  const listings = new Map<string, ReadonlySet<string>>();
  const list = (directory: string) => {
    let found = listings.get(directory);
    if (found === undefined) listings.set(directory, (found = entries(directory)));
    return found;
  };
  let key = "";
  for (const [, quoted] of sourceCode.matchAll(PATH_SPECIFIER)) {
    const specifier = quoted!.replace(/[?#].*$/, "");
    const target = specifier.startsWith("~/")
      ? NodePath.join(webSource, specifier.slice(2))
      : NodePath.resolve(NodePath.dirname(file), specifier);
    const parent = NodePath.dirname(target);
    const name = NodePath.basename(target);
    const extension = NodePath.extname(name);
    const stem = MODULE_EXTENSIONS.includes(extension) ? name.slice(0, -extension.length) : name;
    const names = new Set([name, stem, ...MODULE_EXTENSIONS.map((suffix) => stem + suffix)]);
    const present = [...names].filter((candidate) => list(parent).has(candidate));
    for (const directory of new Set([name, stem])) {
      if (!list(parent).has(directory)) continue;
      const inside = list(NodePath.join(parent, directory));
      for (const index of [
        "package.json",
        ...MODULE_EXTENSIONS.map((suffix) => `index${suffix}`),
      ]) {
        if (inside.has(index)) present.push(`${directory}/${index}`);
      }
    }
    key += `${specifier}=${present.join(",")};`;
  }
  return key;
}

/** Package exports, path aliases and Babel settings all change what an unchanged module means. */
export function workspaceManifestDigest(root: string): string {
  const directories = [
    root,
    ...["apps", "packages"].flatMap((group) =>
      [...entries(NodePath.join(root, group))].map((name) => NodePath.join(root, group, name)),
    ),
    NodePath.join(root, "scripts"),
  ].toSorted();
  const hash = NodeCrypto.createHash("sha1");
  for (const directory of directories) {
    for (const name of [...entries(directory)].filter((entry) => MANIFEST.test(entry)).toSorted()) {
      const file = NodePath.join(directory, name);
      hash.update(`${NodePath.relative(root, file)}\0${NodeFS.readFileSync(file, "utf8")}\0`);
    }
  }
  return hash.digest("hex");
}

/**
 * Vitest keys a cached module on its own source and the Vite config, but the cached
 * code also holds where each import resolved to. Without this, renaming `foo.ts` to
 * `foo.tsx` fails tests that import `./foo`, and adding a file that now wins an import
 * leaves tests running the old one.
 */
export function moduleCacheKeyPlugin(): Plugin {
  return {
    name: "t3code:test-module-cache-key",
    configureVitest({ defineCacheKeyGenerator }) {
      const manifests = workspaceManifestDigest(repoRoot);
      const webSource = NodePath.join(repoRoot, "apps/web/src");
      defineCacheKeyGenerator(({ id, sourceCode }) => {
        const file = id.split("?", 1)[0]!;
        if (file.includes("/node_modules/") || !NodePath.isAbsolute(file)) return manifests;
        if (FILE_LIST_IMPORT.test(sourceCode)) return false;
        return manifests + resolvedPaths(file, sourceCode, webSource);
      });
    },
  };
}
