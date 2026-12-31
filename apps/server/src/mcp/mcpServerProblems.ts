import type { ResolvedMcpServer } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { ChildProcessSpawner } from "effect/process";

import { loginShellEnvironmentCache } from "../os-jank.ts";
import * as ApiKeyStore from "../secrets/ApiKeyStore.ts";
import { missingKeyReasons } from "../secrets/ConnectedTools.ts";
import {
  environmentReferenceNames,
  expandEnvironmentReferences,
} from "./mcpEnvironmentReferences.ts";

/** Reads the variables servers name, from this computer or its login shell. */
export const makeReferenceReader = Effect.gen(function* () {
  const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
  const environment = yield* HostProcess.Environment;
  const readLoginShellVariables = yield* loginShellEnvironmentCache;
  return Effect.fn("mcpReferenceReader")(function* (servers: ReadonlyArray<ResolvedMcpServer>) {
    const unset = environmentReferenceNames(servers).filter(
      (name) => !name.startsWith("key:") && environment[name] === undefined,
    );
    const shell: Readonly<Record<string, string>> =
      unset.length > 0 && Option.isSome(spawner)
        ? yield* readLoginShellVariables(unset).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner.value),
          )
        : {};
    return (name: string) => (name.startsWith("key:") ? "" : (environment[name] ?? shell[name]));
  });
});

/**
 * Why servers that are on would stay out of a new chat, by name: the check a session makes before
 * it starts, for the settings page. Starts no server and reads no key.
 */
export const make = Effect.gen(function* () {
  const keys = yield* Effect.serviceOption(ApiKeyStore.ApiKeyStore);
  const readReferences = yield* makeReferenceReader;
  return Effect.fn("mcpServerProblems")(function* (servers: ReadonlyArray<ResolvedMcpServer>) {
    const { leftOut } = expandEnvironmentReferences(servers, yield* readReferences(servers));
    const problems = yield* missingKeyReasons(servers, Option.getOrUndefined(keys)).pipe(
      Effect.orElseSucceed(() => new Map<string, string>()),
    );
    for (const { name, reason } of leftOut) problems.set(name, reason);
    return problems as ReadonlyMap<string, string>;
  });
});
