// @effect-diagnostics nodeBuiltinImport:off - synchronous file fixtures, outside any Effect runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { useTempDirs } from "@t3tools/shared/testing/tempDirs";
import { describe, expect, it } from "vite-plus/test";

import { dropUnusedCaches, resolvedPaths, workspaceManifestDigest } from "./vitest-module-cache.ts";

const makeTempDir = useTempDirs();

function write(root: string, file: string, content = "") {
  NodeFS.mkdirSync(NodePath.dirname(NodePath.join(root, file)), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(root, file), content);
}

describe("resolvedPaths", () => {
  // The cached code of an importer holds the path each import resolved to.
  const source = [
    'import { a } from "./a";',
    'import b from "../b.js";',
    'vi.mock("~/lib/c", () => ({}));',
    'const d = await import("./dir?raw");',
  ].join("\n");

  function fixture() {
    const root = makeTempDir("module-cache-");
    write(root, "pkg/a.ts");
    write(root, "b.ts");
    write(root, "web/lib/c.tsx");
    write(root, "pkg/dir/index.ts");
    return root;
  }

  const key = (root: string) =>
    resolvedPaths(NodePath.join(root, "pkg/importer.ts"), source, NodePath.join(root, "web"));

  it("stays the same while no import could resolve elsewhere", () => {
    const root = fixture();
    const before = key(root);
    write(root, "pkg/a.ts", "export const changed = true;");
    write(root, "pkg/unrelated.ts");

    expect(key(root)).toBe(before);
  });

  it.each([
    ["a rename to another extension", "pkg/a.ts", "pkg/a.tsx"],
    ["a move into a directory index", "pkg/a.ts", "pkg/a/index.ts"],
    ["the .ts behind a .js import", "b.ts", "b.tsx"],
    ["an aliased module", "web/lib/c.tsx", "web/lib/c.ts"],
    ["a directory index", "pkg/dir/index.ts", "pkg/dir/index.tsx"],
  ])("changes after %s", (_name, from, to) => {
    const root = fixture();
    const before = key(root);
    const content = NodeFS.readFileSync(NodePath.join(root, from), "utf8");
    NodeFS.rmSync(NodePath.join(root, from));
    write(root, to, content);

    expect(key(root)).not.toBe(before);
  });

  it.each(["pkg/a.js", "b.js", "web/lib/c.ts", "pkg/dir.ts"])(
    "changes when %s appears and may win an import",
    (added) => {
      const root = fixture();
      const before = key(root);
      write(root, added);

      expect(key(root)).not.toBe(before);
    },
  );
});

describe("workspaceManifestDigest", () => {
  it.each([
    "package.json",
    "pnpm-lock.yaml",
    "tsconfig.base.json",
    "apps/mobile/babel.config.js",
    "packages/shared/package.json",
    "scripts/tsconfig.json",
  ])("changes with %s", (file) => {
    const root = makeTempDir("module-cache-manifests-");
    write(root, file, "{}");
    const before = workspaceManifestDigest(root);
    write(root, file, '{ "changed": true }');

    expect(workspaceManifestDigest(root)).not.toBe(before);
  });
});

describe("dropUnusedCaches", () => {
  const HOUR = 60 * 60_000;

  it("keeps the folder in use and one used a moment ago, and removes what is older", () => {
    const root = makeTempDir("module-caches-");
    const now = 1_800_000_000_000;
    const usedLast = (name: string, hoursAgo: number) => {
      const seconds = (now - hoursAgo * HOUR) / 1000;
      NodeFS.utimesSync(NodePath.join(root, name), seconds, seconds);
    };
    const cache = (name: string, hoursAgo: number) => {
      write(root, `${name}/node-compile/code`);
      usedLast(name, hoursAgo);
    };
    cache("current", 50);
    cache("before-the-change", 1);
    cache("yesterday", 24);
    // A removal that was cut short, and code from when all of it lay in one folder.
    cache("removing-1-last-week", 100);
    write(root, "loose");
    usedLast("loose", 3);

    dropUnusedCaches(root, "current", now);
    expect(NodeFS.readdirSync(root).toSorted()).toEqual(["before-the-change", "current"]);
    expect(NodeFS.existsSync(NodePath.join(root, "current/node-compile/code"))).toBe(true);

    // Used just now, so it outlives the next two hours without a run.
    dropUnusedCaches(root, "after-the-change", now + 1.5 * HOUR);
    expect(NodeFS.readdirSync(root).toSorted()).toEqual(["after-the-change", "current"]);
  });

  it("starts with an empty folder of its own", () => {
    const root = NodePath.join(makeTempDir("module-caches-"), "node_modules/.vitest-cache");
    dropUnusedCaches(root, "first");
    expect(NodeFS.readdirSync(root)).toEqual(["first"]);
  });
});
