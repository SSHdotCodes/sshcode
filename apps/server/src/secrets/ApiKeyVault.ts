import { AsyncEntry } from "@napi-rs/keyring";
import { ApiKeyError } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { vaultServiceName } from "@t3tools/shared/browserPeer";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Keep credential bytes on private pipes outside ProcessRunner logging.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Read Linux /proc/key-users quota counts and check the file vault.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

import * as ServerConfig from "../config.ts";

export const KEY_STORE_FULL_READ =
  "This computer's key store is full, so SSHCode could not read the saved API key. Delete unused keys in Settings › Providers or clear stale entries from the system keyring, then try again.";
export const KEY_STORE_FULL_WRITE =
  "This computer's key store is full, so SSHCode could not save this API key. Delete unused keys in Settings › Providers or clear stale entries from the system keyring, then try again.";
export const KEY_STORE_LOCKED =
  "This computer's key store is locked or refusing access. Unlock the keyring and try again.";

/** Credential values only cross this boundary in redacted wrappers. No file fallback. */
export class ApiKeyVault extends Context.Service<
  ApiKeyVault,
  {
    readonly get: (id: string) => Effect.Effect<Redacted.Redacted<string> | undefined, ApiKeyError>;
    readonly set: (
      id: string,
      value: Redacted.Redacted<string>,
    ) => Effect.Effect<void, ApiKeyError>;
    readonly remove: (id: string) => Effect.Effect<void, ApiKeyError>;
    readonly openEnrollment: (
      envelope: string,
    ) => Effect.Effect<Redacted.Redacted<string>, ApiKeyError>;
  }
>()("t3/secrets/ApiKeyVault") {}

export { vaultServiceName };

/**
 * Checks item metadata in macOS Keychain without reading secret bytes (`-w`).
 * Exit code 44 is `errSecItemNotFound`; exit 0 means the item is still present,
 * and any other status (locked keychain, permission denied, timeout) fails closed.
 */
const macKeychainItemConfirmedAbsent = (service: string, id: string): Promise<boolean> =>
  new Promise((resolve) => {
    NodeChildProcess.execFile(
      "/usr/bin/security",
      ["find-generic-password", "-s", service, "-a", id],
      { encoding: "utf8", timeout: 10_000, maxBuffer: 128 * 1024 },
      (error) => {
        if (!error) {
          resolve(false);
          return;
        }
        const details = error as { code?: unknown; killed?: unknown; signal?: unknown };
        resolve(details.code === 44 && !details.killed && details.signal === null);
      },
    );
  });

/** Parses `/proc/key-users` for `uid` and reports whether the Linux kernel key quota is full. */
export function parseLinuxKeyQuotaFull(
  procKeyUsers: string,
  uid: number | undefined,
  reserveBytes = 0,
): boolean {
  if (uid === undefined) return false;
  const prefix = `${uid}:`;
  for (const line of procKeyUsers.split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields[0] !== prefix || fields.length < 5) continue;
    const keysMatch = /^(\d+)\/(\d+)$/.exec(fields[3] ?? "");
    const bytesMatch = /^(\d+)\/(\d+)$/.exec(fields[4] ?? "");
    if (!keysMatch || !bytesMatch) return false;
    const usedKeys = Number(keysMatch[1]);
    const maxKeys = Number(keysMatch[2]);
    const usedBytes = Number(bytesMatch[1]);
    const maxBytes = Number(bytesMatch[2]);
    if (maxKeys > 0 && usedKeys >= maxKeys) return true;
    if (maxBytes > 0 && usedBytes + reserveBytes >= maxBytes) return true;
    return false;
  }
  return false;
}

const readLinuxKeyQuotaFull = (reserveBytes = 0): boolean => {
  try {
    return parseLinuxKeyQuotaFull(
      NodeFS.readFileSync("/proc/key-users", "utf8"),
      process.getuid?.(),
      reserveBytes,
    );
  } catch {
    return false;
  }
};

/**
 * Checks Linux kernel keyring accessibility and entry presence without copying secret bytes.
 * `@napi-rs/keyring` maps `EDQUOT` on `KEYCTL_LINK` / `KEYCTL_GET_PERSISTENT` and `EACCES`/`EPERM`
 * on read/search to `null`, making a full or refusing store look like a missing key.
 */
const LINUX_KEYCTL_PROBE = [
  "import ctypes, errno, platform, sys",
  "nr = {'x86_64': 250, 'aarch64': 219, 'arm64': 219, 'i686': 288, 'i386': 288, 'armv7l': 311, 'riscv64': 219}.get(platform.machine())",
  "if nr is None:",
  "    print('unsupported'); sys.exit(0)",
  "libc = ctypes.CDLL(None, use_errno=True)",
  "libc.syscall.restype = ctypes.c_long",
  "def kc(*a):",
  "    ctypes.set_errno(0)",
  "    r = libc.syscall(ctypes.c_long(nr), *a)",
  "    return r, ctypes.get_errno()",
  "def cls(e):",
  "    if e == errno.EDQUOT: return 'full'",
  "    if e == errno.ENOSYS: return 'enosys'",
  "    if e == errno.ENOKEY: return 'missing'",
  "    return 'locked'",
  "desc = ('keyring:' + sys.argv[2] + '@' + sys.argv[1]).encode('utf-8')",
  "ses, e = kc(ctypes.c_long(0), ctypes.c_long(-3), ctypes.c_long(0))",
  "if ses < 0: print(cls(e)); sys.exit(0)",
  "pers, e = kc(ctypes.c_long(22), ctypes.c_long(-1), ctypes.c_long(-3))",
  "if pers < 0: print(cls(e)); sys.exit(0)",
  "kid, e = kc(ctypes.c_long(10), ctypes.c_long(ses), ctypes.c_char_p(b'user'), ctypes.c_char_p(desc), ctypes.c_long(0))",
  "if kid < 0 and e == errno.ENOKEY:",
  "    kid, e = kc(ctypes.c_long(10), ctypes.c_long(pers), ctypes.c_char_p(b'user'), ctypes.c_char_p(desc), ctypes.c_long(0))",
  "if kid >= 0:",
  "    for ring in (ses, pers):",
  "        lr, le = kc(ctypes.c_long(8), ctypes.c_long(kid), ctypes.c_long(ring))",
  "        if lr < 0: print(cls(le)); sys.exit(0)",
  "    rr, re = kc(ctypes.c_long(11), ctypes.c_long(kid), ctypes.c_void_p(0), ctypes.c_size_t(0))",
  "    if rr < 0: print(cls(re)); sys.exit(0)",
  "    print('locked'); sys.exit(0)",
  "print(cls(e))",
].join("\n");

type LinuxAbsenceStatus = "missing" | "full" | "locked";

const linuxProbeAbsence = (
  service: string,
  id: string,
  hasDbus: boolean,
): Promise<LinuxAbsenceStatus> =>
  new Promise((resolve) => {
    NodeChildProcess.execFile(
      "/usr/bin/python3",
      ["-I", "-c", LINUX_KEYCTL_PROBE, service, id],
      { encoding: "utf8", timeout: 10_000, maxBuffer: 4096 },
      (error, stdout) => {
        if (error) {
          const details = error as { code?: unknown };
          if (details.code === "ENOENT") {
            resolve(readLinuxKeyQuotaFull(16) ? "full" : "missing");
            return;
          }
          resolve(readLinuxKeyQuotaFull(0) ? "full" : "locked");
          return;
        }
        const status = stdout.trim();
        if (status === "full") {
          resolve("full");
          return;
        }
        if (status === "missing") {
          resolve(readLinuxKeyQuotaFull(0) ? "full" : "missing");
          return;
        }
        if (status === "enosys" || status === "unsupported") {
          if (readLinuxKeyQuotaFull(16)) resolve("full");
          else resolve(status === "enosys" && !hasDbus ? "locked" : "missing");
          return;
        }
        resolve(readLinuxKeyQuotaFull(0) ? "full" : "locked");
      },
    );
  });

/** How long a person has to answer the unlock window of a desktop keyring. */
const UNLOCK_WAIT = "25 seconds";
/** Well under the three days after which the kernel forgets a store nobody opened. */
const KEEP_EVERY = "6 hours";

const isApiKeyError = Schema.is(ApiKeyError);
const QUOTA_ERROR_PATTERN = /\b(?:QuotaExceeded|EDQUOT|Disk quota exceeded|quota exceeded)\b/i;
const LOCKED_ERROR_PATTERN =
  /\b(?:Locked|PromptUnavailable|NoStorageAccess|AccessDenied|PermissionDenied|EACCES|EPERM|EKEYREVOKED|EKEYEXPIRED)\b/i;

export const layer = Layer.effect(
  ApiKeyVault,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const platform = yield* HostProcess.Platform;
    const env = yield* HostProcess.Environment;
    const hasDbus = Boolean(env.DBUS_SESSION_BUS_ADDRESS?.trim());
    const service = vaultServiceName(config.stateDir);
    const storageError = () => new ApiKeyError({ reason: "storage" });
    const fullReadError = () => new ApiKeyError({ reason: "storage", detail: KEY_STORE_FULL_READ });
    const fullWriteError = () =>
      new ApiKeyError({ reason: "storage", detail: KEY_STORE_FULL_WRITE });
    const lockedError = () => new ApiKeyError({ reason: "storage", detail: KEY_STORE_LOCKED });
    // Native failures can contain library inputs. Only match static error classes; keep raw text
    // and causes out of errors, logs, and traces.
    const classifyError = (error: unknown, mode: "read" | "write"): ApiKeyError => {
      if (isApiKeyError(error)) return error;
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? String((error as { code?: unknown }).code ?? "")
          : "";
      const text = error instanceof Error ? error.message : typeof error === "string" ? error : "";
      if (code === "EDQUOT" || QUOTA_ERROR_PATTERN.test(text))
        return mode === "write" ? fullWriteError() : fullReadError();
      if (LOCKED_ERROR_PATTERN.test(text)) return lockedError();
      if (platform === "linux" && readLinuxKeyQuotaFull(mode === "write" ? 1 : 0))
        return mode === "write" ? fullWriteError() : fullReadError();
      return storageError();
    };
    const access = <A>(operation: () => Promise<A>, mode: "read" | "write" = "read") =>
      Effect.tryPromise({ try: operation, catch: (error) => classifyError(error, mode) });
    let last: Promise<unknown> = Promise.resolve();
    let unanswered = false;
    /**
     * A locked desktop keyring opens a window and keeps its thread until somebody answers, for up
     * to a year. Four such threads stop every file read of this server. So on Linux one call runs
     * after the other, and a caller that waited too long hears that the store is locked. `undo`
     * takes back what a call still did after its caller had left.
     */
    const vaultCall = <A>(
      operation: () => Promise<A>,
      mode: "read" | "write",
      undo?: () => Promise<unknown>,
    ) =>
      platform !== "linux"
        ? access(operation, mode)
        : Effect.suspend(() => {
            if (unanswered) return Effect.fail(lockedError());
            let left = false;
            let settled = false;
            const work = last.then(() => {
              if (left) throw new Error();
              return operation();
            });
            last = work
              .then(() => (left ? undo?.() : undefined))
              .catch(() => undefined)
              .finally(() => {
                settled = true;
                unanswered = false;
              });
            return access(() => work, mode).pipe(
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  left = true;
                }),
              ),
              Effect.timeoutOrElse({
                duration: UNLOCK_WAIT,
                orElse: () => {
                  if (!settled) unanswered = true;
                  return Effect.fail(lockedError());
                },
              }),
            );
          });
    // Without a desktop keyring the library keeps values in the kernel until the computer restarts,
    // or until nothing opened that store for three days. Opening any entry starts those days anew.
    if (platform === "linux")
      yield* Effect.sleep(KEEP_EVERY).pipe(
        Effect.andThen(Effect.try(() => new AsyncEntry(service, "sshcode.keep"))),
        Effect.ignore,
        Effect.forever,
        Effect.forkScoped,
      );
    return ApiKeyVault.of({
      openEnrollment: (envelope) =>
        access(
          () =>
            new Promise<Redacted.Redacted<string>>((resolve, reject) => {
              const child = NodeChildProcess.execFile(
                "/usr/bin/systemd-creds",
                ["--user", "decrypt", "--name=sshcode-enrollment", "-", "-"],
                { encoding: "utf8", timeout: 10000, maxBuffer: 4096 },
                (error, plain) => {
                  if (error || !/^[A-Za-z0-9_-]{43}$/.test(plain)) reject(new Error());
                  else resolve(Redacted.make(plain));
                },
              );
              child.stdin!.on("error", () => reject(new Error()));
              child.stdin!.end(envelope);
            }),
        ),
      get: (id) =>
        vaultCall(async () => {
          const value = await new AsyncEntry(service, id).getPassword();
          if (value !== undefined && value !== null) return Redacted.make(value);
          if (platform === "linux") {
            const status = await linuxProbeAbsence(service, id, hasDbus);
            if (status === "full") throw fullReadError();
            if (status === "locked") throw lockedError();
          }
          return undefined;
        }, "read"),
      set: (id, value) =>
        vaultCall(
          () => new AsyncEntry(service, id).setPassword(Redacted.value(value)),
          "write",
          () => new AsyncEntry(service, id).deleteCredential(),
        ),
      remove: (id) =>
        vaultCall(async () => {
          const entry = new AsyncEntry(service, id);
          if (await entry.deleteCredential()) return;
          // The library answers false both when there is no entry and when it could not delete it.
          // On macOS, a locked or denied Keychain also returns null from getPassword(), so verify
          // absence via item metadata (exit code 44 = errSecItemNotFound) before treating it as gone.
          if (platform === "darwin") {
            if (!(await macKeychainItemConfirmedAbsent(service, id))) throw lockedError();
            return;
          }
          if (platform === "linux") {
            const status = await linuxProbeAbsence(service, id, hasDbus);
            if (status === "full") throw fullReadError();
            if (status !== "missing") throw lockedError();
          }
          const remaining = await entry.getPassword();
          if (remaining !== undefined && remaining !== null) throw storageError();
        }, "read"),
    });
  }),
);

const VaultFileSchema = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
const decodeVaultFile = Schema.decodeUnknownEffect(VaultFileSchema);
const encodeVaultFile = Schema.encodeEffect(VaultFileSchema);

/**
 * Private 0600 file vault inside `config.stateDir`, deleted when the test server's base folder
 * is removed. Never touches the OS kernel keyring or macOS Keychain.
 */
export const layerFile = Layer.effect(
  ApiKeyVault,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const lock = yield* Semaphore.make(1);
    const vaultPath = path.join(config.stateDir, "sshcode-api-keys.vault.json");
    const storageError = () => new ApiKeyError({ reason: "storage" });

    const readAll = Effect.gen(function* () {
      const info = yield* Effect.try({
        try: () => NodeFS.lstatSync(vaultPath, { throwIfNoEntry: false }),
        catch: storageError,
      });
      if (info === undefined) return {} as Record<string, string>;
      if (info.isSymbolicLink() || !info.isFile()) return yield* storageError();
      const raw = yield* fs.readFileString(vaultPath).pipe(Effect.mapError(storageError));
      return { ...(yield* decodeVaultFile(raw).pipe(Effect.mapError(storageError))) };
    });

    const writeAll = (entries: Record<string, string>) =>
      Effect.gen(function* () {
        const text = yield* encodeVaultFile(entries).pipe(Effect.mapError(storageError));
        yield* Effect.scoped(
          Effect.gen(function* () {
            const tmpPath = yield* fs.makeTempFileScoped({
              directory: config.stateDir,
              prefix: ".sshcode-api-keys-vault-",
            });
            yield* fs.chmod(tmpPath, 0o600);
            const file = yield* fs.open(tmpPath, { flag: "r+" });
            yield* file.writeAll(new TextEncoder().encode(text));
            yield* file.sync;
            yield* fs.rename(tmpPath, vaultPath);
          }),
        ).pipe(Effect.mapError(storageError));
      });

    return ApiKeyVault.of({
      openEnrollment: () => Effect.fail(storageError()),
      get: (id) =>
        readAll.pipe(
          Effect.map((entries) => {
            const value = entries[id];
            return value === undefined ? undefined : Redacted.make(value);
          }),
          lock.withPermits(1),
        ),
      set: (id, value) =>
        Effect.gen(function* () {
          const entries = yield* readAll;
          entries[id] = Redacted.value(value);
          yield* writeAll(entries);
        }).pipe(lock.withPermits(1)),
      remove: (id) =>
        Effect.gen(function* () {
          const entries = yield* readAll;
          if (!Object.hasOwn(entries, id)) return;
          delete entries[id];
          yield* writeAll(entries);
        }).pipe(lock.withPermits(1)),
    });
  }),
);

/**
 * Test and development servers must never fill the account's keyring. A standalone
 * test server can run outside the test runner, with only a temporary base folder.
 * Permanent custom base folders keep their existing OS vaults.
 */
export const layerLive = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const env = yield* HostProcess.Environment;
    if (config.devUrl || env.T3CODE_QA_SANDBOX || env.VITEST) return layerFile;
    const path = yield* Path.Path;
    const temporary = [NodeOS.tmpdir(), "/tmp", "/private/tmp", "/var/tmp"].some((dir) => {
      const root = path.resolve(dir);
      return root !== path.parse(root).root && config.stateDir.startsWith(root + path.sep);
    });
    return temporary ? layerFile : layer;
  }),
);

/** External vault boundary for tests; no OS credential store is touched. */
export const layerMemory = Layer.sync(ApiKeyVault, () => {
  const values = new Map<string, Redacted.Redacted<string>>();
  return ApiKeyVault.of({
    openEnrollment: (blob) =>
      blob.startsWith("fixture:")
        ? Effect.succeed(Redacted.make(blob.slice(8)))
        : Effect.fail(new ApiKeyError({ reason: "storage" })),
    get: (id) => Effect.sync(() => values.get(id)),
    set: (id, value) =>
      Effect.sync(() => {
        values.set(id, value);
      }),
    remove: (id) =>
      Effect.sync(() => {
        values.delete(id);
      }),
  });
});
