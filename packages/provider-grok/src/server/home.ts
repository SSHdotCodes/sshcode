import { ProviderDriverKind, type ProviderInstanceId } from "@t3tools/contracts";
import { defaultProviderContinuationIdentity } from "@t3tools/provider-core/server/driver";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Path from "effect/Path";

import type { GrokSettings } from "../settings.ts";

/** Resolve exactly the home exported to Grok, without shell-expanding inherited values. */
export const resolveGrokHomePath = Effect.fn("resolveGrokHomePath")(function* (
  config: Pick<GrokSettings, "homePath">,
  environment: NodeJS.ProcessEnv = process.env,
) {
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const configured = config.homePath.trim();
  return path.resolve(
    configured
      ? expandHomePath(configured, home)
      : environment.GROK_HOME?.trim() ||
          path.join(environment.HOME || environment.USERPROFILE || home, ".grok"),
  );
});

export const makeGrokEnvironment = Effect.fn("makeGrokEnvironment")(function* (
  config: Pick<GrokSettings, "homePath">,
  environment: NodeJS.ProcessEnv = process.env,
): Effect.fn.Return<NodeJS.ProcessEnv & { GROK_HOME: string }, never, Path.Path> {
  return { ...environment, GROK_HOME: yield* resolveGrokHomePath(config, environment) };
});

// Grok 1.0.77's sandbox requires real hooks/, hooks-paths, bundled/ and bundles/;
// memory-v2 also rejects a symlinked root. Keep those private. Runtime registries,
// locks, credentials, downloads, diagnostic logs and account caches stay private too.
export const GROK_LINKED_ENTRIES = [
  "sessions",
  "skills",
  "agents",
  "rules",
  "workflows",
  "installed-plugins",
  "marketplace-cache",
  "pager.toml",
  "bin",
  "vendor",
  "version.json",
  ".metadata_version",
  "completions",
  "docs",
  "CHANGELOG.json",
  "CHANGELOG.md",
  "README.md",
] as const;

// Grok 2.0 protects these exact paths before ACP initialize and rejects links.
const protectedSettings = ["config.toml", "trusted_folders.toml", "sandbox.toml"] as const;
export const GROK_SHARED_ENTRIES = [...GROK_LINKED_ENTRIES, ...protectedSettings] as const;
const managedSettingHeader = "# Managed by SSHCode from the main Grok folder.\n";

/** Only replace our previous copy or the exact link earlier versions created. */
const syncGrokSetting = Effect.fn("syncGrokSetting")(function* (
  main: string,
  second: string,
  name: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const source = path.join(main, name);
  const target = path.join(second, name);
  const link = yield* fs.readLink(target).pipe(Effect.option);
  if (Option.isSome(link) && link.value !== source) return;
  const read = (file: string) =>
    fs
      .readFileString(file)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)));
  const current = Option.isSome(link) ? undefined : yield* read(target);
  if (current !== undefined && !current.startsWith(managedSettingHeader)) return;
  const mainContents = yield* read(source);
  if (mainContents === undefined && current === undefined && Option.isNone(link)) return;
  // An empty managed file also propagates removal of a trust or sandbox rule.
  const contents = managedSettingHeader + (mainContents ?? "").replace(/^\uFEFF/, "");
  if (current === contents) return;
  const temporary = yield* fs.makeTempFileScoped({ directory: second, prefix: ".sshcode-grok-" });
  yield* fs.writeFileString(temporary, contents);
  yield* fs.rename(temporary, target);
}, Effect.scoped);

/** Configure sharing at startup and keep protected settings current for a running driver. */
export const linkGrokHomeToMain = Effect.fn("linkGrokHomeToMain")(function* (
  config: Pick<GrokSettings, "homePath" | "shareMainFolder">,
  environment: NodeJS.ProcessEnv,
  watchSettings = false,
) {
  if (!config.shareMainFolder || !config.homePath.trim()) return;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const main = yield* resolveGrokHomePath({ homePath: "" }, environment);
  const second = yield* resolveGrokHomePath(config, environment);
  if (main === second) return;
  yield* fs.makeDirectory(second, { recursive: true }).pipe(Effect.ignore);
  const [realMain, realSecond] = yield* Effect.all(
    [main, second].map((directory) =>
      fs.realPath(directory).pipe(Effect.orElseSucceed(() => directory)),
    ),
  );
  if (realMain === realSecond) return;
  const writes = yield* Semaphore.make(1);
  const sync = (name: string) =>
    syncGrokSetting(main, second, name).pipe(writes.withPermits(1), Effect.ignore);
  if (watchSettings) {
    yield* fs.watch(main).pipe(
      Stream.filter((event) =>
        protectedSettings.some((name) => path.resolve(main, event.path) === path.join(main, name)),
      ),
      Stream.runForEach((event) => sync(path.basename(event.path))),
      Effect.ignore,
      Effect.forkScoped,
    );
  }
  yield* Effect.forEach(protectedSettings, sync, { discard: true });
  for (const entry of GROK_LINKED_ENTRIES) {
    const source = path.join(main, entry);
    if (!(yield* fs.exists(source).pipe(Effect.orElseSucceed(() => false)))) continue;
    yield* fs.symlink(source, path.join(second, entry)).pipe(Effect.ignore);
  }
});

/** Canonical sessions identity handles relative links, chains and whole-home aliases. */
export const resolveGrokSessionsPath = Effect.fn("resolveGrokSessionsPath")(function* (
  homePath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sessions = path.join(homePath, "sessions");
  return yield* fs.realPath(sessions).pipe(Effect.orElseSucceed(() => sessions));
});

/** Keep the source account's legacy key, including custom IDs such as grok_grok_build. */
export const makeGrokContinuationGroupKey = Effect.fn("makeGrokContinuationGroupKey")(
  function* (input: {
    readonly instanceId: ProviderInstanceId;
    readonly homePath: string;
    readonly instances: ReadonlyArray<{
      readonly instanceId: ProviderInstanceId;
      readonly homePath: string;
    }>;
  }) {
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const sessions = yield* resolveGrokSessionsPath(input.homePath);
    let owner: ProviderInstanceId | undefined;
    for (const candidate of input.instances) {
      if ((yield* resolveGrokSessionsPath(candidate.homePath)) !== sessions) continue;
      owner ??= candidate.instanceId;
      // Prefer the source over a linked folder, regardless of provider order.
      const home = yield* fs
        .realPath(candidate.homePath)
        .pipe(Effect.orElseSucceed(() => candidate.homePath));
      if (path.join(home, "sessions") === sessions) {
        owner = candidate.instanceId;
        break;
      }
    }
    return defaultProviderContinuationIdentity({
      driverKind: ProviderDriverKind.make("grok"),
      instanceId: owner ?? input.instanceId,
    }).continuationKey;
  },
);
