// @effect-diagnostics nodeBuiltinImport:off -- Static import guard walks source files directly.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { assert, it } from "@effect/vitest";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../../..");

/**
 * Folders and modules the public build does not ship. Nothing that ships may import them. The
 * chat-move contract (`threadMove.ts`) stays: thread records carry its optional fields.
 */
const REMOVED_PATHS = [
  "apps/server/src/drive",
  "apps/server/src/orchestration-v2/ThreadImportMoved.ts",
  "apps/server/src/orchestration-v2/ThreadMoveRevision.ts",
] as const;
const REMOVED_IMPORT =
  /(?:^|\/)(?:(?:cloudSession|guest(?!Prompt\b|Protocol\b|Input\b|Shortcuts\b)|phoneAlert)\w*|drive|macRequests|ThreadImportMoved|ThreadMoveRevision|ThreadMoveDialog|ThreadMoveSheet|thread-move)(?:\.tsx?)?(?:\/|$)/iu;
const SCANNED = [
  "apps/server/src",
  "apps/web/src",
  "apps/mobile/src",
  "apps/desktop/src",
  "packages",
];

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = NodePath.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(full));
    else if (/\.(?:ts|tsx)$/u.test(entry.name) && !entry.name.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

it("the public build ships none of the removed paths and nothing imports them", () => {
  const present = REMOVED_PATHS.filter((dir) => NodeFS.existsSync(NodePath.join(REPO_ROOT, dir)));
  assert.deepEqual(present, []);
  for (const root of [
    "apps/server/src",
    "apps/web/src",
    "apps/web/src/components",
    "apps/mobile/src/features",
  ]) {
    const extra = NodeFS.readdirSync(NodePath.join(REPO_ROOT, root), {
      withFileTypes: true,
    }).filter((entry) => entry.isDirectory() && REMOVED_IMPORT.test(entry.name));
    assert.deepEqual(
      extra.map((entry) => entry.name),
      [],
    );
  }
  const violations: string[] = [];
  for (const root of SCANNED) {
    for (const file of sourceFiles(NodePath.join(REPO_ROOT, root))) {
      const source = NodeFS.readFileSync(file, "utf8");
      for (const match of source.matchAll(
        /(?:from\s+|import\(\s*|vi\.mock\(\s*)["']([^"']+)["']/gu,
      )) {
        const specifier = match[1];
        if (specifier !== undefined && REMOVED_IMPORT.test(specifier))
          violations.push(`${NodePath.relative(REPO_ROOT, file)} imports "${specifier}"`);
      }
    }
  }
  assert.deepEqual(violations, []);
});

it("the public build wires the default model-routing extension and ships no private extension dirs or packages", () => {
  const manifest = JSON.parse(
    NodeFS.readFileSync(NodePath.join(REPO_ROOT, "apps/server/package.json"), "utf8"),
  ) as {
    readonly imports?: Readonly<Record<string, string>>;
  };
  assert.strictEqual(
    manifest.imports?.["#model-routing-extension"],
    "./src/modelRouting/noopExtension.ts",
  );
  for (const dir of [
    "apps/web/src/components/settings/private",
    "apps/mobile/src/features/settings/agents/extensions/private",
  ]) {
    assert.strictEqual(
      NodeFS.existsSync(NodePath.join(REPO_ROOT, dir)),
      false,
      `unexpected ${dir}`,
    );
  }
  const packagesDir = NodePath.join(REPO_ROOT, "packages");
  const privatePackages: string[] = [];
  for (const entry of NodeFS.readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const pkgPath = NodePath.join(packagesDir, entry.name, "package.json");
    if (!NodeFS.existsSync(pkgPath)) continue;
    const pkg = JSON.parse(NodeFS.readFileSync(pkgPath, "utf8")) as Record<string, unknown>;
    if (
      "sshcodePrivateExport" in pkg ||
      NodeFS.existsSync(NodePath.join(packagesDir, entry.name, "runtime-externals.json"))
    ) {
      privatePackages.push(entry.name);
    }
  }
  assert.deepEqual(privatePackages, []);
});
