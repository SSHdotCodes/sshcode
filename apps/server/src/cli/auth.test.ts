// @effect-diagnostics nodeBuiltinImport:off - CLI integration reads the trusted phone file it edits.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@t3tools/shared/Net";
import { useTempDirs } from "@t3tools/shared/testing/tempDirs";
import { afterEach, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestConsole from "effect/testing/TestConsole";
import { CliError, Command } from "effect/cli";

import { resetTrustedOwnerKeysForTest } from "../auth/TrustedOwnerKeys.ts";
import { cli } from "../binCli.ts";

const makeTempDir = useTempDirs();
afterEach(() => resetTrustedOwnerKeysForTest());

const runCli: (
  args: ReadonlyArray<string>,
) => Effect.Effect<
  void,
  Command.Error<typeof cli> | CliError.CliError,
  NodeServices.NodeServices | NetService.NetService
> = Command.runWith(cli, { version: "0.0.0" });

/** The last line the command printed. */
const output = (args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    yield* runCli(args);
    return (
      (yield* TestConsole.logLines).findLast((line): line is string => typeof line === "string") ??
      ""
    );
  });

const phone = "P".repeat(43);
const otherPhone = "Q".repeat(43);

it.effect("revoking an owner phone's session from the CLI removes the phone", () =>
  Effect.gen(function* () {
    const baseDir = makeTempDir("t3-cli-revoke-phone-");
    const issue = () =>
      output(["auth", "session", "issue", "--base-dir", baseDir, "--json"]).pipe(
        Effect.map((text) => (JSON.parse(text) as { readonly sessionId: string }).sessionId),
      );
    const revoked = yield* issue();
    const sameKey = yield* issue();
    const file = NodePath.join(baseDir, "userdata", "trusted-owner-keys.json");
    NodeFS.writeFileSync(
      file,
      JSON.stringify({
        keys: [
          {
            thumbprint: phone,
            trustedAt: "2026-12-19T00:00:00.000Z",
            sessions: [revoked, sameKey],
          },
          { thumbprint: otherPhone, trustedAt: "2026-12-19T00:00:00.000Z", sessions: [] },
        ],
      }),
    );

    yield* runCli(["auth", "session", "revoke", revoked, "--base-dir", baseDir]);

    const kept = (
      JSON.parse(NodeFS.readFileSync(file, "utf8")) as {
        readonly keys: ReadonlyArray<{ readonly thumbprint: string }>;
      }
    ).keys.map((key) => key.thumbprint);
    expect(kept).toEqual([otherPhone]);
    const active = JSON.parse(
      yield* output(["auth", "session", "list", "--base-dir", baseDir, "--json"]),
    ) as ReadonlyArray<{ readonly sessionId: string }>;
    expect(active.map((session) => session.sessionId)).not.toContain(revoked);
    expect(active.map((session) => session.sessionId)).not.toContain(sameKey);
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NetService.layer, TestConsole.layer))),
);
