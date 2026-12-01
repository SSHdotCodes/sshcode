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
  "apps/server/src/cloudSessions",
  "apps/server/src/guestSharing",
  "apps/server/src/phoneAlerts",
  "apps/server/src/drive",
  "apps/server/src/orchestration-v2/ThreadImportMoved.ts",
  "apps/server/src/orchestration-v2/ThreadMoveRevision.ts",
  "apps/web/src/components/cloudSessions",
  "apps/web/src/guest",
  "apps/mobile/src/features/guestSharing",
  "apps/mobile/src/features/cloudSessions",
] as const;
const REMOVED_IMPORT =
  /(?:^|\/)(?:cloudSessions|guestSharing|phoneAlerts|drive|guest)\/|(?:^|\/)(?:cloudSessions|guestSharing|phoneAlerts|macRequests|GuestSharingPanel|GuestSharingSection|ThreadImportMoved|ThreadMoveRevision|ThreadMoveDialog|ThreadMoveSheet|thread-move)(?:\.tsx?)?$/u;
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
