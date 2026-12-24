// @effect-diagnostics nodeBuiltinImport:off -- Build/packaging metadata loader reads optional workspace manifests synchronously before any Effect runtime exists.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";

/**
 * The single source of truth for packages the server CLI bundle must NOT inline.
 *
 * Two consumers derive from this list, and they must never disagree:
 *
 * - apps/server/vite.config.ts decides what stays external to the bundle.
 * - scripts/build-desktop-artifact.ts selects the runtime dependency roots for
 *   the Windows server sidecar.
 *
 * A runtime package that is external but absent from the sidecar fails as soon
 * as Node resolves it from the emitted bundle. Keeping both consumers on one
 * list prevents packaging from drifting away from the bundle boundary.
 *
 * Entries are matched as prefixes (`id.startsWith(prefix)`), so they also cover
 * a package's platform-specific siblings — `node-gyp-build` covers
 * `node-gyp-build-optional-packages`, `@yuuang/` covers every `ffi-rs-*` binding.
 */
/**
 * External because Node actually loads them from disk at runtime.
 *
 * Native addons (.node), the JS wrappers that dlopen them by real path, and —
 * critically — the ordinary JS packages those wrappers require. An external
 * package is loaded from the real filesystem, so its own `require` also
 * resolves from the real filesystem; a dependency that was bundled away exists
 * only inside the emitted bundle and is unreachable there. This closure is
 * enforced by a test, not by inspection.
 */
export const CLI_RUNTIME_EXTERNAL_PREFIXES = [
  // Cursor ships computed Webpack imports and platform helper packages.
  "@cursor/sdk",
  // Playwright reads package.json and browsers.json beside its runtime modules.
  "playwright-core",
  "node-pty",
  "ffi-rs",
  "@yuuang/",
  "@ff-labs/",
  "@napi-rs/keyring",
  "@clerk/electron-passkeys",
  "node-gyp-build",
  "node-addon-api",
  // ws's optional accelerators. Nothing in this repo declares them, so they are
  // not in the staged production install and the packaged app does not ship
  // them either way -- ws wraps the require in try/catch and falls back to its
  // JS paths. They are listed because they were being inlined from the dev
  // store: both carry binding.gyp and prebuilds and load through
  // node-gyp-build, and a native loader inlined into a bundle chunk searches
  // for prebuilds that cannot be beside it. Listing them keeps that from
  // becoming real if either is ever declared as a dependency.
  "bufferutil",
  "utf-8-validate",
] as const;

// These are Cursor's disk-backed dependency closure. Match package boundaries
// so "zod" does not also externalize unrelated packages such as zod-to-json-schema.
const CURSOR_RUNTIME_DEPENDENCIES = [
  "@bufbuild/protobuf",
  "@connectrpc/connect",
  "@connectrpc/connect-node",
  "@connectrpc/connect-web",
  "@statsig/js-client",
  "@statsig/client-core",
  "zod",
  "undici",
  "@fastify/busboy",
] as const;

const WorkspacePackageName = Schema.Struct({
  name: Schema.String,
});

const WorkspaceRuntimeExternalsManifest = Schema.Struct({
  externalPrefixes: Schema.optional(Schema.Array(Schema.String)),
  runtimeDependencies: Schema.optional(Schema.Array(Schema.String)),
  rootDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});

const decodeWorkspacePackageName = Schema.decodeUnknownSync(
  Schema.fromJsonString(WorkspacePackageName),
);
const decodeWorkspaceRuntimeExternals = Schema.decodeUnknownSync(
  Schema.fromJsonString(WorkspaceRuntimeExternalsManifest),
);

interface DiscoveredWorkspaceRuntimeExternals {
  readonly externalPrefixes: ReadonlyArray<string>;
  readonly runtimeDependencies: ReadonlyArray<string>;
  readonly rootDependenciesByPackage: ReadonlyMap<string, Readonly<Record<string, string>>>;
}

function discoverWorkspaceRuntimeExternals(): DiscoveredWorkspaceRuntimeExternals {
  const packagesDir = NodePath.resolve(import.meta.dirname, "../../packages");
  const externalPrefixes: string[] = [];
  const runtimeDependencies: string[] = [];
  const rootDependenciesByPackage = new Map<string, Readonly<Record<string, string>>>();

  if (!NodeFS.existsSync(packagesDir)) {
    return { externalPrefixes, runtimeDependencies, rootDependenciesByPackage };
  }

  for (const entry of NodeFS.readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const packageDir = NodePath.join(packagesDir, entry.name);
    const externalsPath = NodePath.join(packageDir, "runtime-externals.json");
    const manifestPath = NodePath.join(packageDir, "package.json");
    if (!NodeFS.existsSync(externalsPath) || !NodeFS.existsSync(manifestPath)) continue;

    const pkg = decodeWorkspacePackageName(NodeFS.readFileSync(manifestPath, "utf8"));
    const parsed = decodeWorkspaceRuntimeExternals(NodeFS.readFileSync(externalsPath, "utf8"));
    if (parsed.externalPrefixes) externalPrefixes.push(...parsed.externalPrefixes);
    if (parsed.runtimeDependencies) runtimeDependencies.push(...parsed.runtimeDependencies);
    if (parsed.rootDependencies) {
      rootDependenciesByPackage.set(pkg.name, parsed.rootDependencies);
    }
  }

  return { externalPrefixes, runtimeDependencies, rootDependenciesByPackage };
}

const WORKSPACE_RUNTIME_EXTERNALS = discoverWorkspaceRuntimeExternals();

export function isRuntimeExternalCliDependency(id: string): boolean {
  return (
    CLI_RUNTIME_EXTERNAL_PREFIXES.some((prefix) => id.startsWith(prefix)) ||
    WORKSPACE_RUNTIME_EXTERNALS.externalPrefixes.some((prefix) => id.startsWith(prefix)) ||
    CURSOR_RUNTIME_DEPENDENCIES.some((name) => id === name || id.startsWith(`${name}/`)) ||
    WORKSPACE_RUNTIME_EXTERNALS.runtimeDependencies.some(
      (name) => id === name || id.startsWith(`${name}/`),
    )
  );
}

/**
 * True when `id` must stay out of the bundle.
 *
 * This has to be wired to the bundler's `neverBundle`, not just to
 * `alwaysBundle`. `alwaysBundle` only forces packages IN — returning false from
 * it means "no opinion", and the default then applies: a declared dependency
 * stays external, but a transitive one gets bundled. That is how a native
 * loader such as node-gyp-build ended up inlined while node-pty (a declared
 * dependency) stayed external.
 */
export function isExternalCliDependency(id: string): boolean {
  return isRuntimeExternalCliDependency(id);
}

/** True when the CLI bundle should inline `id` rather than leave it external. */
export function shouldBundleCliDependency(id: string): boolean {
  if (id.startsWith("node:")) return false;
  return !isExternalCliDependency(id);
}

/** Select runtime-external dependency roots declared by workspace packages present in `dependencies`. */
export function selectWorkspaceRuntimeExternalDependencies(
  dependencies: Readonly<Record<string, string>>,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const name of Object.keys(dependencies)) {
    const extras = WORKSPACE_RUNTIME_EXTERNALS.rootDependenciesByPackage.get(name);
    if (extras) {
      Object.assign(result, extras);
    }
  }
  return result;
}

/** Select direct dependency roots whose runtime closure belongs in the sidecar. */
export function selectCliRuntimeExternalDependencies(
  dependencies: Readonly<Record<string, string>>,
): Record<string, string> {
  return {
    ...Object.fromEntries(
      Object.entries(dependencies).filter(([name]) => isRuntimeExternalCliDependency(name)),
    ),
    ...selectWorkspaceRuntimeExternalDependencies(dependencies),
  };
}

/**
 * Scan an emitted bundle chunk for runtime-external packages that were inlined.
 *
 * Configuring the bundler is not the same as checking what it produced. The
 * `alwaysBundle` predicate only forces packages IN; returning false from it
 * means "no opinion", so a transitive dependency still gets bundled by default.
 * A native loader and its helper (node-gyp-build-optional-packages and
 * detect-libc, when msgpackr-extract was still a dependency) were inlined that
 * way while every list-based test passed, which is why this reads the artifact
 * instead.
 *
 * `regionCount` is reported so the caller can tell "nothing was inlined" apart
 * from "the marker format changed and this scan no longer sees anything".
 *
 * `inlinedPackages` is every package seen in a region, which lets the caller
 * check the opposite direction too. Verifying only that externals are absent
 * would still pass if the bundler reverted to leaving everything external: the
 * scan would see source-file regions, report nothing inlined, and the packaged
 * backends would then fail with ERR_MODULE_NOT_FOUND because those packages
 * are not in the selected sidecar closure either.
 */
export function findInlinedExternalPackages(source: string): {
  readonly regionCount: number;
  readonly inlined: ReadonlyArray<string>;
  readonly inlinedPackages: ReadonlyArray<string>;
} {
  // Rolldown marks each inlined module with a `//#region <path>` comment.
  const regionPattern = /\/\/#region\s+(\S+)/g;
  const packagePattern = /node_modules\/((?:@[^/\s]+\/)?[^/\s]+)\//g;

  let regionCount = 0;
  const inlined = new Set<string>();
  const inlinedPackages = new Set<string>();
  for (const region of source.matchAll(regionPattern)) {
    regionCount += 1;
    const regionPath = region[1] ?? "";
    for (const candidate of regionPath.matchAll(packagePattern)) {
      const name = candidate[1];
      if (name === undefined || name === ".pnpm") continue;
      inlinedPackages.add(name);
      if (isExternalCliDependency(name)) inlined.add(name);
    }
  }

  return {
    regionCount,
    inlined: [...inlined].sort(),
    inlinedPackages: [...inlinedPackages].sort(),
  };
}
