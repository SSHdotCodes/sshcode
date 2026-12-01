import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderInstanceId, type ProviderAuthState } from "@t3tools/contracts";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import {
  checkStepCodeAuth,
  makeStepCodeAuth,
  parseStepCodeAccount,
  readStepCodeAccount,
} from "./stepCodeAccount.ts";

const checkedAt = "2026-11-30T12:00:00.000Z";
const credits = "Updated Nov 30 at 12:00 PM GMT\nSubscription Credits:  [▆▆▆] 83.7% left\n";
const owner = "step-sign-in-test";

it.effect("reads readiness and monthly credits through the fake Step binary", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "step-account-" });
    const binaryPath = writeFakeCli({
      directory: cwd,
      name: "step",
      source: `
        import { createInterface } from "node:readline";
        const args = process.argv.slice(2);
        if (!args.includes("--no-update-check") || process.env.STEPCODE_DISABLE_TELEMETRY !== "1") process.exit(2);
        if (args[0] === "auth" && args[1] === "check" && args.includes("--json")) {
          const ready = process.env.STEP_FIXTURE_READY === "1";
          console.log(JSON.stringify({ provider: "step", status: ready ? "ready" : "not_ready" }));
          process.exit(ready ? 0 : 1);
        }
        if (args.includes("--mode") && args.includes("rpc")) {
          for await (const line of createInterface({ input: process.stdin })) {
            const request = JSON.parse(line);
            const reply = (data) => console.log(JSON.stringify({
              id: request.id, type: "response", command: request.type, success: true, data,
            }));
            if (request.type === "get_commands") reply({ commands: [{ name: "usage" }] });
            else if (request.type === "prompt" && request.message === "/usage account") {
              console.log(JSON.stringify({
                type: "extension_ui_request", method: "notify", message: ${JSON.stringify("Usage\nPlan · Step Plan\n" + credits)},
              }));
              reply();
            }
          }
          process.exit(0);
        }
        process.exit(2);
      `,
    });
    const input = { binaryPath, environment: { ...process.env }, cwd };
    expect((yield* checkStepCodeAuth(input)).status).toBe("unauthenticated");
    const signedIn = { ...input, environment: { ...input.environment, STEP_FIXTURE_READY: "1" } };
    expect(yield* checkStepCodeAuth(signedIn)).toEqual({
      status: "authenticated",
      canLogout: false,
    });
    const account = yield* readStepCodeAccount(signedIn, checkedAt);
    expect(account.planLabel).toBe("Step Plan");
    expect(account.usageLimits.windows).toEqual([
      { id: "subscription", kind: "monthly", label: "Monthly credits", usedPercent: 16.3 },
    ]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it("leaves stale, ambiguous and invalid subscription percentages unavailable", () => {
  for (const output of [
    credits.replace("Updated", "Stale · Updated"),
    credits + credits,
    credits.replace("83.7", "120.0"),
    "No personal plan or credit buckets",
  ]) {
    expect(parseStepCodeAccount(output, checkedAt).usageLimits).toMatchObject({
      windows: [],
      unavailable: { reason: "probeFailed" },
    });
  }
});

it.each(["", "Plan · Name unavailable\n", "Plan · NONE\n", "Plan · TOKEN\n", "Plan · CODING\n"])(
  "leaves authentication unlabelled when Step Code reports no plan name (%j)",
  (plan) => {
    expect(parseStepCodeAccount(plan + credits, checkedAt).planLabel).toBeUndefined();
  },
);

it.layer(NodeServices.layer)("Step Code terminal sign-in", (it) => {
  it.effect.each([
    { scenario: "verifies a successful exit", exitCode: 0, signedIn: true, expected: "succeeded" },
    {
      scenario: "rejects a successful exit without auth",
      exitCode: 0,
      signedIn: false,
      expected: "failed",
    },
    {
      scenario: "handles exit 1 without refreshing",
      exitCode: 1,
      signedIn: false,
      expected: "failed",
    },
    {
      scenario: "cancels and reaps the login process",
      exitCode: null,
      signedIn: false,
      expected: "cancelled",
    },
    { scenario: "reports no PTY", exitCode: undefined, signedIn: false, expected: "failed" },
  ] as const)("$scenario", ({ exitCode, signedIn, expected }) =>
    Effect.gen(function* () {
      const registered =
        yield* Deferred.make<(status: { exitCode: number; signal: null }) => void>();
      const killed = yield* Deferred.make<void>();
      let refreshes = 0;
      const pty = PtyAdapter.PtyAdapter.of({
        spawn: (input) =>
          Effect.sync(() => {
            expect(input.args).toEqual(["login", "--no-browser"]);
            expect(input.env.STEPCODE_DISABLE_UPDATE_CHECK).toBe("1");
            expect(input.env.STEPCODE_DISABLE_TELEMETRY).toBe("1");
            return {
              pid: 0,
              write: () => {},
              resize: () => {},
              kill: () => {
                Deferred.doneUnsafe(killed, Effect.void);
              },
              onData: () => () => {},
              onExit: (callback) => {
                Deferred.doneUnsafe(registered, Effect.succeed(callback));
                return () => {};
              },
            };
          }),
      });
      const makeAuth = makeStepCodeAuth({
        instanceId: ProviderInstanceId.make("stepCode"),
        authPath: "/fixture/auth.json",
        binaryPath: "/fixture/step",
        cwd: "/fixture",
        environment: {},
        checkCanSignIn: Effect.succeed(true),
        refresh: Effect.sync(() => {
          refreshes++;
          return { auth: { status: signedIn ? "authenticated" : "unauthenticated" } };
        }),
      });
      const auth = yield* exitCode === undefined
        ? makeAuth
        : makeAuth.pipe(Effect.provideService(PtyAdapter.PtyAdapter, pty));
      const updates = yield* Queue.unbounded<ProviderAuthState>();
      yield* auth.subscribe(owner).pipe(
        Stream.runForEach((state) => Queue.offer(updates, state)),
        Effect.forkScoped,
      );
      yield* Queue.take(updates);
      const started = yield* auth.start(owner);
      if (exitCode !== undefined) {
        const callback = yield* Deferred.await(registered);
        if (exitCode === null) yield* auth.cancel(owner, started.flowId!);
        else callback({ exitCode, signal: null });
        yield* Deferred.await(killed);
      }
      const final = yield* Queue.take(updates).pipe(
        Effect.repeat({ until: (state) => state.phase === expected }),
      );
      expect(final.phase).toBe(expected);
      expect(refreshes).toBe(exitCode === 0 ? 1 : 0);
    }).pipe(Effect.scoped),
  );
});
