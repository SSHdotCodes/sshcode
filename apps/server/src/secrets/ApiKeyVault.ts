import { AsyncEntry } from "@napi-rs/keyring";
import { ApiKeyError } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { vaultServiceName } from "@t3tools/shared/browserPeer";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Keep credential bytes on private pipes outside ProcessRunner logging.
import * as NodeChildProcess from "node:child_process";

import * as ServerConfig from "../config.ts";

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

export const layer = Layer.effect(
  ApiKeyVault,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const service = vaultServiceName(config.stateDir);
    // Native failures can contain library inputs. Keep causes out of logs and traces.
    const access = <A>(operation: () => Promise<A>) =>
      Effect.tryPromise({
        try: operation,
        catch: () => new ApiKeyError({ reason: "storage" }),
      });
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
        access(async () => {
          const value = await new AsyncEntry(service, id).getPassword();
          return value === undefined || value === null ? undefined : Redacted.make(value);
        }),
      set: (id, value) =>
        access(() => new AsyncEntry(service, id).setPassword(Redacted.value(value))),
      remove: (id) =>
        access(async () => {
          const entry = new AsyncEntry(service, id);
          // The library answers false both when there is no entry and when it could not delete it.
          if (!(await entry.deleteCredential()) && (await entry.getPassword())) throw new Error();
        }),
    });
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
