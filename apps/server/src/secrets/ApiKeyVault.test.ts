import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Redacted from "effect/Redacted";
import * as ServerConfig from "../config.ts";

const fake = vi.hoisted(() => ({
  value: "obviously-fake-native-key",
  services: [] as string[],
  missing: false,
  /** Reads work, and a delete is refused, which the library reports as `false`. */
  keeps: false,
  /** Result for macOS `/usr/bin/security find-generic-password` metadata probe: 0=exists, 44=absent, other=error. */
  securityExitCode: 44 as number,
  securityCalls: [] as Array<ReadonlyArray<string>>,
}));
vi.mock("node:child_process", () => ({
  execFile: (
    command: string,
    args: ReadonlyArray<string>,
    _options: unknown,
    callback: (
      error: (Error & { code?: number; killed?: boolean; signal?: string | null }) | null,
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
    }
    return { stdin: { on: () => {}, end: () => {} } };
  },
}));
vi.mock("@napi-rs/keyring", () => ({
  AsyncEntry: class {
    constructor(service: string) {
      fake.services.push(service);
    }
    async getPassword() {
      if (fake.missing) return null;
      if (fake.keeps) return fake.value;
      throw new Error(fake.value);
    }
    async setPassword() {
      throw new Error(fake.value);
    }
    async deleteCredential() {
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
