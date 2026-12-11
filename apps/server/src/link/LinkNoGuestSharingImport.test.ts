// @effect-diagnostics nodeBuiltinImport:off -- Static import guard walks source files directly.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { assert, it } from "@effect/vitest";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../../../..");

/**
 * Single source of truth for the Link source files/folders that must NEVER import from guest
 * sharing (server `apps/server/src/guestSharing/**` or client guest-sharing screens/hooks), so
 * the public merge can reuse the exact same list.
 */
export const LINK_WITHOUT_GUEST_SHARING_TARGETS = [
  { kind: "dir", path: "apps/server/src/link" },
  { kind: "glob", dir: "apps/server/src/orchestration-v2", pattern: /^RemoteLink.*\.ts$/u },
  { kind: "file", path: "apps/server/src/orchestration-v2/ThreadLinks.ts" },
  { kind: "file", path: "apps/server/src/workspace/LinkFolderReader.ts" },
  // Link MCP tools and access checks
  { kind: "file", path: "apps/server/src/mcp/toolkits/orchestrator/tools.ts" },
  { kind: "file", path: "apps/server/src/mcp/toolkits/orchestrator/handlers.ts" },
  { kind: "file", path: "apps/server/src/mcp/toolkits/environment/handlers.ts" },
  { kind: "file", path: "apps/server/src/mcp/McpToolAccess.ts" },
  { kind: "file", path: "apps/server/src/mcp/threadAccess.ts" },
  // Web Link screens
  { kind: "glob", dir: "apps/web/src/components/chat", pattern: /^RemoteLink.*\.tsx$/u },
  { kind: "file", path: "apps/web/src/components/chat/LinkChatDialog.tsx" },
  { kind: "file", path: "apps/web/src/components/chat/LinkedEditRow.tsx" },
  { kind: "file", path: "apps/web/src/components/settings/RemoteLinksSwitchSetting.tsx" },
  // Phone Link screens
  {
    kind: "glob",
    dir: "apps/mobile/src/features/threads",
    pattern: /^(?:RemoteLink|Link).*\.tsx$/u,
  },
  { kind: "file", path: "apps/mobile/src/features/settings/RemoteLinksSwitchRow.tsx" },
  // Shared Link rules and client runtime
  { kind: "file", path: "packages/shared/src/linkFolderRules.ts" },
  { kind: "file", path: "packages/client-runtime/src/threadLinks.ts" },
] as const;

const isTestFile = (relPath: string) =>
  relPath.includes("/testkit/") ||
  /\.test(?:-utils)?\.tsx?$/u.test(relPath) ||
  relPath.endsWith(".d.ts");

function collectDirProductionFiles(absDir: string): string[] {
  const out: string[] = [];
  for (const entry of NodeFS.readdirSync(absDir, { withFileTypes: true })) {
    const full = NodePath.join(absDir, entry.name);
    const rel = NodePath.relative(REPO_ROOT, full).replace(/\\/gu, "/");
    if (entry.isDirectory()) {
      if (entry.name === "testkit") continue;
      out.push(...collectDirProductionFiles(full));
      continue;
    }
    if (!/\.(?:ts|tsx)$/u.test(entry.name) || isTestFile(rel)) continue;
    out.push(rel);
  }
  return out;
}

function resolveTargetFiles(): {
  readonly files: ReadonlyArray<string>;
  readonly emptyTargets: ReadonlyArray<string>;
} {
  const found = new Set<string>();
  const emptyTargets: string[] = [];
  for (const target of LINK_WITHOUT_GUEST_SHARING_TARGETS) {
    let matched = 0;
    if (target.kind === "file") {
      const abs = NodePath.join(REPO_ROOT, target.path);
      if (NodeFS.existsSync(abs) && !isTestFile(target.path)) {
        found.add(target.path);
        matched++;
      }
    } else if (target.kind === "dir") {
      const abs = NodePath.join(REPO_ROOT, target.path);
      if (NodeFS.existsSync(abs)) {
        for (const rel of collectDirProductionFiles(abs)) {
          found.add(rel);
          matched++;
        }
      }
    } else {
      const absDir = NodePath.join(REPO_ROOT, target.dir);
      if (NodeFS.existsSync(absDir)) {
        for (const entry of NodeFS.readdirSync(absDir, { withFileTypes: true })) {
          if (!entry.isFile() || !target.pattern.test(entry.name)) continue;
          const rel = `${target.dir}/${entry.name}`;
          if (isTestFile(rel)) continue;
          found.add(rel);
          matched++;
        }
      }
    }
    if (matched === 0) {
      emptyTargets.push(target.kind === "glob" ? `${target.dir}/${target.pattern}` : target.path);
    }
  }
  return { files: [...found].sort(), emptyTargets };
}

/** Extracts static and dynamic module specifiers from TypeScript/TSX source text. */
function extractImportSpecifiers(source: string): ReadonlyArray<string> {
  // Strip block and single-line comments so commented paths are not treated as imports.
  const withoutComments = source
    .replace(/\/\*[\s\S]*?\*\//gu, "")
    .replace(/(^|[^:\\])\/\/[^\n]*/gu, "$1");
  const specifiers: string[] = [];
  const staticPattern = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/gu;
  for (const match of withoutComments.matchAll(staticPattern)) {
    const spec = match[1];
    if (spec !== undefined) specifiers.push(spec);
  }
  const dynamicPattern = /import\(\s*["']([^"']+)["']\s*\)/gu;
  for (const match of withoutComments.matchAll(dynamicPattern)) {
    const spec = match[1];
    if (spec !== undefined) specifiers.push(spec);
  }
  return specifiers;
}

const FORBIDDEN_IMPORT_PATTERNS = [
  /(?:^|\/)guestSharing(?:\/|$)/u,
  /(?:^|\/)GuestSharingPanel(?:\.tsx?)?$/u,
  /(?:^|\/)GuestSharingSection(?:\.tsx?)?$/u,
  /(?:^|\/)useGuestSharingState(?:\.tsx?)?$/u,
  /(?:^|\/)guestSharing\.test-fixtures(?:\.tsx?)?$/u,
] as const;

const isForbiddenGuestSharingImport = (specifier: string, resolvedRepoPath?: string): boolean => {
  const candidates = resolvedRepoPath === undefined ? [specifier] : [specifier, resolvedRepoPath];
  return candidates.some((candidate) =>
    FORBIDDEN_IMPORT_PATTERNS.some((pattern) => pattern.test(candidate)),
  );
};

function resolveRelativePath(fromRelPath: string, specifier: string): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const base = NodePath.resolve(REPO_ROOT, NodePath.dirname(fromRelPath), specifier);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    NodePath.join(base, "index.ts"),
    NodePath.join(base, "index.tsx"),
  ];
  for (const candidate of candidates) {
    if (NodeFS.existsSync(candidate) && NodeFS.statSync(candidate).isFile()) {
      return NodePath.relative(REPO_ROOT, candidate).replace(/\\/gu, "/");
    }
  }
  return NodePath.relative(REPO_ROOT, base).replace(/\\/gu, "/");
}

it("Link production modules never import from guest sharing", () => {
  const { files, emptyTargets } = resolveTargetFiles();
  assert.deepEqual(
    emptyTargets,
    [],
    `Every entry in LINK_WITHOUT_GUEST_SHARING_TARGETS must match at least one production file; unmatched: ${emptyTargets.join(", ")}`,
  );
  assert.isAbove(files.length, 10);

  const violations: string[] = [];
  for (const relPath of files) {
    const source = NodeFS.readFileSync(NodePath.join(REPO_ROOT, relPath), "utf8");
    for (const specifier of extractImportSpecifiers(source)) {
      const resolved = resolveRelativePath(relPath, specifier);
      if (isForbiddenGuestSharingImport(specifier, resolved)) {
        violations.push(`${relPath} imports "${specifier}"`);
      }
    }
    // Client Link screens also must not call guest-sharing RPCs directly.
    if (relPath.startsWith("apps/web/") || relPath.startsWith("apps/mobile/")) {
      if (/\b(?:guestSharingCommand|guestSharingState)\b/u.test(source)) {
        violations.push(`${relPath} references guestSharingCommand/guestSharingState`);
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    `Link code must not depend on guest sharing:\n${violations.join("\n")}`,
  );
});
