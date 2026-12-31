// @effect-diagnostics nodeBuiltinImport:off -- Symlink and mode assertions on local file vault fixtures.
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as ServerConfig from "../config.ts";

const fake = vi.hoisted(() => ({
  value: "obviously-fake-native-key",
  services: [] as string[],
  accounts: [] as string[],
  window: undefined as Promise<void> | undefined,
  calls: [] as string[],
  missing: false,
  /** Reads work, and a delete is refused, which the library reports as `false`. */
  keeps: false,
  /** Result for macOS `/usr/bin/security find-generic-password` metadata probe: 0=exists, 44=absent, other=error. */
  securityExitCode: 44 as number,
  securityCalls: [] as Array<ReadonlyArray<string>>,
  /** Output of the Linux `/usr/bin/python3` keyctl absence probe. */
  linuxProbeOutput: "missing" as string,
  linuxProbeError: null as (Error & { code?: string }) | null,
  linuxProbeCalls: 0,
  /** Optional hook to hang or customize native AsyncEntry calls. */
  onGet: undefined as ((account: string) => Promise<string | null>) | undefined,
  onSet: undefined as ((account: string, password: string) => Promise<void>) | undefined,
  onDelete: undefined as ((account: string) => Promise<boolean>) | undefined,
}));
vi.mock("node:child_process", () => ({
  execFile: (
    command: string,
    args: ReadonlyArray<string>,
    _options: unknown,
    callback: (
      error: (Error & { code?: number | string; killed?: boolean; signal?: string | null }) | null,
      stdout: string,
    ) => void,
  ) => {
    if (command === "/usr/bin/security") {
      fake.securityCalls.push([...args]);
      if (fake.keeps || fake.securityExitCode === 0) {
        callback(null, 'keychain: "login.keychain-db"\n');
      } else {
        const err = Object.assign(new Error("security failed"), {
          code: fake.securityExitCode,
          killed: false,
          signal: null,
        });
        callback(err, "");
      }
    } else if (command === "/usr/bin/python3") {
      fake.linuxProbeCalls += 1;
      if (fake.linuxProbeError) {
        callback(fake.linuxProbeError, "");
      } else {
        callback(null, `${fake.linuxProbeOutput}\n`);
      }
    }
    return { stdin: { on: () => {}, end: () => {} } };
  },
}));
vi.mock("@napi-rs/keyring", () => ({
  AsyncEntry: class {
    readonly account: string;
    constructor(service: string, account: string) {
      this.account = account;
      fake.services.push(service);
      fake.accounts.push(account);
    }
    async getPassword() {
      fake.calls.push("get");
      if (fake.window) return fake.window.then(() => fake.value);
      if (fake.onGet) return fake.onGet(this.account);
      if (fake.missing) return null;
      if (fake.keeps) return fake.value;
      throw new Error(fake.value);
    }
    async setPassword(password: string) {
      fake.calls.push("set");
      if (fake.window) return fake.window;
      if (fake.onSet) return fake.onSet(this.account, password);
      throw new Error(fake.value);
    }
    async deleteCredential() {
      fake.calls.push("delete");
      if (fake.onDelete) return fake.onDelete(this.account);
      if (fake.missing || fake.keeps) return false;
      throw new Error(fake.value);
    }
  },
}));
import * as ApiKeyVault from "./ApiKeyVault.ts";

const layerVault = ApiKeyVault.layer.pipe(
  Layer.provide(ServerConfig.layerTest("/tmp", { prefix: "sshcode-vault-unit-" })),
  Layer.provide(NodeServices.layer),
);

it.effect("native vault failures cannot echo credentials in errors, causes, or traces", () =>
  Effect.gen(function* () {
    const vault = yield* ApiKeyVault.ApiKeyVault;
    const failures = yield* Effect.all([
      vault.get("fake-id").pipe(Effect.flip),
      vault.set("fake-id", Redacted.make(fake.value)).pipe(Effect.flip),
      vault.remove("fake-id").pipe(Effect.flip),
    ]);
    for (const failure of failures) {
      assert.equal(failure.reason, "storage");
      assert.isFalse(String(failure).includes(fake.value));
      assert.isFalse(JSON.stringify(failure).includes(fake.value));
      assert.isFalse("cause" in failure);
    }
    assert.isTrue(
      fake.services.every((service) => /^codes\.ssh\.api-keys\.[0-9a-f]{64}$/.test(service)),
    );
  }).pipe(Effect.provide(layerVault), Effect.scoped),
);

it.effect("a value the vault did not delete is not taken for deleted", () =>
  Effect.gen(function* () {
    const vault = yield* ApiKeyVault.ApiKeyVault;
    try {
      fake.keeps = true;
      assert.equal((yield* vault.remove("fake-id").pipe(Effect.flip)).reason, "storage");
      fake.keeps = false;
      fake.missing = true;
      yield* vault.remove("fake-id");
    } finally {
      fake.keeps = fake.missing = false;
    }
  }).pipe(Effect.provide(layerVault), Effect.scoped),
);

it.effect("normalizes the native macOS null for a missing credential", () =>
  Effect.gen(function* () {
    fake.missing = true;
    try {
      assert.isUndefined(yield* (yield* ApiKeyVault.ApiKeyVault).get("missing-fake-id"));
    } finally {
      fake.missing = false;
    }
  }).pipe(Effect.provide(layerVault), Effect.scoped),
);

it.effect(
  "on macOS, deleteCredential=false + getPassword=null fails unless security confirms errSecItemNotFound (44)",
  () =>
    Effect.gen(function* () {
      const vault = yield* ApiKeyVault.ApiKeyVault;
      fake.missing = true;
      fake.securityCalls.length = 0;
      try {
        // Locked/denied Keychain: deleteCredential returns false and getPassword returns null,
        // while metadata lookup exits 0 (item still exists). Must fail closed.
        fake.securityExitCode = 0;
        assert.equal((yield* vault.remove("locked-key").pipe(Effect.flip)).reason, "storage");

        // Keychain error (e.g. exit 36 errSecAuthFailed): cannot verify absence -> must fail closed.
        fake.securityExitCode = 36;
        assert.equal((yield* vault.remove("locked-key").pipe(Effect.flip)).reason, "storage");

        // Genuine absence (exit 44 = errSecItemNotFound): remove succeeds without reading secret (-w).
        fake.securityExitCode = 44;
        yield* vault.remove("missing-key");
        assert.isTrue(
          fake.securityCalls.every(
            (args) => args[0] === "find-generic-password" && !args.includes("-w"),
          ),
        );
      } finally {
        fake.missing = false;
        fake.securityExitCode = 44;
      }
    }).pipe(
      Effect.provide(layerVault.pipe(Layer.provide(Layer.succeed(HostProcess.Platform, "darwin")))),
      Effect.scoped,
    ),
);

it.effect("on Linux, renews the kernel keyring every six hours without storing a key", () =>
  Effect.gen(function* () {
    fake.accounts.length = 0;
    yield* ApiKeyVault.ApiKeyVault;
    const keeps = () => fake.accounts.filter((a) => a === "sshcode.keep").length;
    assert.equal(keeps(), 0);
    yield* TestClock.adjust("5 hours");
    assert.equal(keeps(), 0);
    yield* TestClock.adjust("1 hour");
    assert.equal(keeps(), 1);
    yield* TestClock.adjust("6 hours");
    assert.equal(keeps(), 2);
  }).pipe(
    Effect.provide(layerVault.pipe(Layer.provide(Layer.succeed(HostProcess.Platform, "linux")))),
    Effect.scoped,
  ),
);

it.effect(
  "on Linux, a locked keyring times out after 25s, fails fast while blocked, and undoes late writes",
  () =>
    Effect.gen(function* () {
      const vault = yield* ApiKeyVault.ApiKeyVault;
      const deleted: string[] = [];
      let markUndone!: () => void;
      const undone = new Promise<void>((resolve) => {
        markUndone = resolve;
      });
      let releaseFirst!: () => void;
      let calls = 0;
      fake.onSet = () => {
        calls += 1;
        if (calls === 1) {
          return new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        return Promise.resolve();
      };
      fake.onDelete = async (account) => {
        deleted.push(account);
        markUndone();
        return true;
      };
      fake.onGet = async () => "after-unlock";
      try {
        const writing = yield* vault
          .set("slow-key", Redacted.make("fixture-secret"))
          .pipe(Effect.flip, Effect.forkChild);
        yield* Effect.yieldNow;
        yield* TestClock.adjust("25 seconds");
        const timedOut = yield* Fiber.join(writing);
        assert.equal(timedOut.reason, "storage");
        // While the locked prompt still occupies the slot, callers fail immediately without stacking calls.
        const blocked = yield* vault
          .set("second-key", Redacted.make("fixture-2"))
          .pipe(Effect.flip);
        assert.equal(blocked.reason, "storage");
        assert.equal(calls, 1);
        // Once the first prompt resolves after the caller timed out, its write is undone and the vault recovers.
        releaseFirst();
        yield* Effect.promise(() => undone);
        for (let i = 0; i < 10; i++) yield* Effect.promise(() => Promise.resolve());
        assert.deepStrictEqual(deleted, ["slow-key"]);
        const recovered = yield* vault.get("after-key");
        assert.equal(recovered ? Redacted.value(recovered) : undefined, "after-unlock");
      } finally {
        fake.onGet = undefined;
        fake.onSet = undefined;
        fake.onDelete = undefined;
      }
    }).pipe(
      Effect.provide(layerVault.pipe(Layer.provide(Layer.succeed(HostProcess.Platform, "linux")))),
      Effect.scoped,
    ),
);

it.effect("on Linux, a full or refusing store never looks like a missing key", () =>
  Effect.gen(function* () {
    const vault = yield* ApiKeyVault.ApiKeyVault;
    fake.missing = true;
    try {
      // Full kernel keyring: get() and remove() report full store, never undefined/deleted.
      fake.linuxProbeOutput = "full";
      const fullRead = yield* vault.get("real-key").pipe(Effect.flip);
      assert.equal(fullRead.reason, "storage");
      assert.equal(fullRead.message, ApiKeyVault.KEY_STORE_FULL_READ);
      const fullRemove = yield* vault.remove("real-key").pipe(Effect.flip);
      assert.equal(fullRemove.reason, "storage");
      assert.equal(fullRemove.message, ApiKeyVault.KEY_STORE_FULL_READ);

      // Session keyring cannot be linked / refusing store: reports locked, never missing.
      fake.linuxProbeOutput = "locked";
      const lockedRead = yield* vault.get("real-key").pipe(Effect.flip);
      assert.equal(lockedRead.reason, "storage");
      assert.equal(lockedRead.message, ApiKeyVault.KEY_STORE_LOCKED);
      const lockedRemove = yield* vault.remove("real-key").pipe(Effect.flip);
      assert.equal(lockedRemove.reason, "storage");
      assert.equal(lockedRemove.message, ApiKeyVault.KEY_STORE_LOCKED);

      // Genuine absence confirmed by keyctl probe -> undefined and remove succeeds.
      fake.linuxProbeOutput = "missing";
      assert.isUndefined(yield* vault.get("absent-key"));
      yield* vault.remove("absent-key");

      // Save into a full store fails with actionable words and never echoes the secret.
      fake.onSet = async () => {
        throw new Error(`Platform failure: QuotaExceeded (${fake.value})`);
      };
      const fullWrite = yield* vault.set("new-key", Redacted.make(fake.value)).pipe(Effect.flip);
      assert.equal(fullWrite.reason, "storage");
      assert.equal(fullWrite.message, ApiKeyVault.KEY_STORE_FULL_WRITE);
      assert.isFalse(fullWrite.message.includes(fake.value));
    } finally {
      fake.missing = false;
      fake.linuxProbeOutput = "missing";
      fake.onSet = undefined;
    }
  }).pipe(
    Effect.provide(layerVault.pipe(Layer.provide(Layer.succeed(HostProcess.Platform, "linux")))),
    Effect.scoped,
  ),
);

it.effect("parseLinuxKeyQuotaFull detects key-count and byte-count exhaustion for the user", () =>
  Effect.sync(() => {
    const healthy = " 1000:    55 55/55 54/200 10903/20000\n";
    const fullBytes = " 1000:    55 55/55 54/200 20000/20000\n";
    const nearFullBytes = " 1000:    55 55/55 54/200 19990/20000\n";
    const fullKeys = " 1000:   200 200/200 200/200 12000/20000\n";
    assert.isFalse(ApiKeyVault.parseLinuxKeyQuotaFull(healthy, 1000));
    assert.isTrue(ApiKeyVault.parseLinuxKeyQuotaFull(fullBytes, 1000));
    assert.isFalse(ApiKeyVault.parseLinuxKeyQuotaFull(nearFullBytes, 1000, 0));
    assert.isTrue(ApiKeyVault.parseLinuxKeyQuotaFull(nearFullBytes, 1000, 16));
    assert.isTrue(ApiKeyVault.parseLinuxKeyQuotaFull(fullKeys, 1000));
    assert.isFalse(ApiKeyVault.parseLinuxKeyQuotaFull(fullBytes, 1001));
  }),
);

const onLinux = layerVault.pipe(Layer.provide(Layer.succeed(HostProcess.Platform, "linux")));
/** Shows the unlock window for as long as `body` runs or until it is answered. */
const unlockWindow = <A, E, R>(body: (answer: () => void) => Effect.Effect<A, E, R>) =>
  Effect.suspend(() => {
    let answer = () => {};
    fake.calls.length = 0;
    fake.window = new Promise((resolve) => {
      answer = () => {
        fake.window = undefined;
        resolve();
      };
    });
    return body(() => answer()).pipe(Effect.ensuring(Effect.sync(() => answer())));
  });

it.effect("a locked desktop keyring nobody answers is reported, and holds one call at most", () =>
  unlockWindow((answer) =>
    Effect.gen(function* () {
      const vault = yield* ApiKeyVault.ApiKeyVault;
      const first = yield* Effect.forkChild(vault.get("fake-id").pipe(Effect.flip), {
        startImmediately: true,
      });
      yield* TestClock.adjust("25 seconds");
      assert.equal((yield* Fiber.join(first)).reason, "storage");
      // Everyone after that hears it at once, and no further window or thread waits.
      for (let again = 0; again < 5; again++)
        assert.equal((yield* vault.get("fake-id").pipe(Effect.flip)).reason, "storage");
      assert.deepEqual(fake.calls, ["get"]);

      // Unlocked: the store works again by itself.
      answer();
      yield* Effect.promise(() => new Promise((resolve) => setImmediate(resolve)));
      fake.missing = true;
      assert.isUndefined(yield* vault.get("fake-id"));
    }).pipe(Effect.ensuring(Effect.sync(() => void (fake.missing = false)))),
  ).pipe(Effect.provide(onLinux), Effect.scoped),
);

it.effect("callers that leave a locked keyring do not pile up", () =>
  unlockWindow(() =>
    Effect.gen(function* () {
      const vault = yield* ApiKeyVault.ApiKeyVault;
      for (let caller = 0; caller < 5; caller++) {
        const asking = yield* Effect.forkChild(vault.get("fake-id"), { startImmediately: true });
        yield* Effect.promise(() => new Promise((resolve) => setImmediate(resolve)));
        yield* Fiber.interrupt(asking);
      }
      assert.deepEqual(fake.calls, ["get"]);
    }),
  ).pipe(Effect.provide(onLinux), Effect.scoped),
);

it.effect("a value stored after its save was given up does not stay behind", () =>
  unlockWindow((answer) =>
    Effect.gen(function* () {
      const vault = yield* ApiKeyVault.ApiKeyVault;
      // As the store saves: a window that closes must not stop it halfway.
      const saving = yield* Effect.forkChild(
        Effect.uninterruptible(vault.set("fake-id", Redacted.make(fake.value)).pipe(Effect.flip)),
        { startImmediately: true },
      );
      yield* TestClock.adjust("25 seconds");
      assert.equal((yield* Fiber.join(saving)).reason, "storage");
      fake.missing = true;
      answer();
      yield* Effect.promise(() => new Promise((resolve) => setImmediate(resolve)));
      assert.deepEqual(fake.calls, ["set", "delete"]);
    }).pipe(Effect.ensuring(Effect.sync(() => void (fake.missing = false)))),
  ).pipe(Effect.provide(onLinux), Effect.scoped),
);

it.effect("keys kept by the kernel of a Linux server without a keyring are not forgotten", () =>
  Effect.gen(function* () {
    // The kernel drops a store nobody opened for three days, and no chat may use a key that long.
    yield* ApiKeyVault.ApiKeyVault;
    for (const _ of [1, 2, 3]) {
      fake.services.length = 0;
      yield* TestClock.adjust("2 days");
      assert.isAbove(fake.services.length, 0);
    }
  }).pipe(Effect.provide(onLinux), Effect.scoped),
);

it.effect(
  "layerFile and layerLive keep test-server keys in a 0600 file inside stateDir, off the OS store",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "sshcode-file-vault-" });
      const configLayer = ServerConfig.layerTest(dir, dir);
      fake.services.length = 0;

      // A disposable server without the test runner or QA flag also stays off the OS store.
      const stateDir = yield* Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const vault = yield* ApiKeyVault.ApiKeyVault;
        yield* vault.set("k1", Redacted.make("fake-dev-secret"));
        assert.equal(Redacted.value((yield* vault.get("k1"))!), "fake-dev-secret");
        assert.isUndefined(yield* vault.get("missing"));
        return config.stateDir;
      }).pipe(
        Effect.provide(
          ApiKeyVault.layerLive.pipe(
            Layer.provideMerge(configLayer),
            Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
            Layer.provide(Layer.succeed(HostProcess.Environment, { HOME: "/home/alex" })),
          ),
        ),
      );
      // OS keyring was never touched.
      assert.lengthOf(fake.services, 0);

      const vaultFile = NodePath.join(stateDir, "sshcode-api-keys.vault.json");
      const stat = NodeFS.lstatSync(vaultFile);
      assert.equal(stat.mode & 0o777, 0o600);

      // Survives reopening against the same baseDir, and delete removes the entry.
      yield* Effect.gen(function* () {
        const vault = yield* ApiKeyVault.ApiKeyVault;
        assert.equal(Redacted.value((yield* vault.get("k1"))!), "fake-dev-secret");
        yield* vault.remove("k1");
        assert.isUndefined(yield* vault.get("k1"));
      }).pipe(Effect.provide(ApiKeyVault.layerFile.pipe(Layer.provide(configLayer))));
      assert.lengthOf(fake.services, 0);

      // Refuses a symlink in the vault file's place.
      const decoy = NodePath.join(dir, "decoy.json");
      NodeFS.writeFileSync(decoy, "{}", { mode: 0o600 });
      NodeFS.rmSync(vaultFile);
      NodeFS.symlinkSync(decoy, vaultFile);
      const symlinkErr = yield* Effect.gen(function* () {
        const vault = yield* ApiKeyVault.ApiKeyVault;
        return yield* vault.get("k1").pipe(Effect.flip);
      }).pipe(Effect.provide(ApiKeyVault.layerFile.pipe(Layer.provide(configLayer))));
      assert.equal(symlinkErr.reason, "storage");

      // Installed server via layerLive (matching accountHome/.sshcode/userdata with VITEST unset) uses OS store.
      const baseCfg = yield* Effect.provide(ServerConfig.ServerConfig, configLayer);
      const accountHome = "/Users/alex";
      fake.services.length = 0;
      fake.missing = true;
      try {
        yield* Effect.gen(function* () {
          const vault = yield* ApiKeyVault.ApiKeyVault;
          assert.isUndefined(yield* vault.get("absent-installed-key"));
        }).pipe(
          Effect.provide(
            ApiKeyVault.layerLive.pipe(
              Layer.provide(
                Layer.succeed(ServerConfig.ServerConfig, {
                  ...baseCfg,
                  stateDir: NodePath.join(accountHome, ".sshcode", "userdata"),
                  devUrl: undefined,
                }),
              ),
              Layer.provide(Layer.succeed(HostProcess.Platform, "darwin")),
              Layer.provide(Layer.succeed(HostProcess.Environment, { HOME: accountHome })),
            ),
          ),
        );
        assert.isAbove(fake.services.length, 0);
      } finally {
        fake.missing = false;
      }
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
