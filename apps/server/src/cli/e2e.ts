import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ControlClient from "@t3tools/shared/e2e/controlClient";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Terminal from "effect/Terminal";
import { Argument, Command, Flag } from "effect/cli";
import { FetchHttpClient } from "effect/http";

import { deviceIdPattern } from "../e2e/E2eDeviceStore.ts";
import { renderTerminalQrCode } from "../startupAccess.ts";
import { baseDirFlag } from "./config.ts";
import { discoverPairTarget } from "./pair.ts";

class E2eConfirmationError extends Schema.TaggedError<E2eConfirmationError>()(
  "E2eConfirmationError",
  { reason: Schema.Literals(["yes-required", "name-mismatch"]) },
) {
  override get message(): string {
    return this.reason === "yes-required"
      ? "Pass --yes to confirm when running without a terminal."
      : "The machine name did not match. Request cancelled.";
  }
}


/** Require the machine name from an interactive terminal and explicit consent from scripts. */
export const confirmE2eChange = Effect.fnUntraced(function* (input: {
  readonly isTty: boolean;
  readonly yes: boolean;
}) {
  if (!input.isTty) {
    if (!input.yes) return yield* new E2eConfirmationError({ reason: "yes-required" });
    return;
  }
  const hostname = yield* HostProcess.Hostname;
  const terminal = yield* Terminal.Terminal;
  yield* Console.log(`Type the machine name (${hostname}) to confirm.`);
  const name = yield* terminal.readLine.pipe(Effect.orElseSucceed(() => ""));
  if (name !== hostname) return yield* new E2eConfirmationError({ reason: "name-mismatch" });
});

const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

class E2eCommandError extends Schema.TaggedError<E2eCommandError>()("E2eCommandError", {
  reason: Schema.Literals(["invalid-id", "invalid-response", "enrollment-ended"]),
}) {
  override get message(): string {
    switch (this.reason) {
      case "invalid-id":
        return "Enter a device ID from t3 e2e devices list.";
      case "invalid-response":
        return "The local server returned an invalid enrollment response.";
      case "enrollment-ended":
        return "The enrollment ended before a device was added.";
    }
  }
}

const confirmOwnerChange = (yes: boolean) =>
  Effect.suspend(() =>
    confirmE2eChange({
      isTty: Boolean(process.stdin.isTTY && process.stdout.isTTY),
      yes,
    }),
  );

/** Against the running server only (control channel); offline edits are not built yet. */
const ownerRequest = (baseDir: Option.Option<string>, route: `/${string}`, body?: string) =>
  Effect.gen(function* () {
    const target = yield* discoverPairTarget(Option.getOrUndefined(baseDir));
    yield* ControlClient.request({
      runtimeStatePath: target.statePath,
      method: "POST",
      route,
      ...(body === undefined ? {} : { body }),
    });
  });

const readCommand = (command: "status" | "preflight" | "devices" | "list", description: string) =>
  Command.make(command, { baseDir: baseDirFlag }).pipe(
    Command.withDescription(description),
    Command.withHandler(({ baseDir }) =>
      Effect.gen(function* () {
        const target = yield* discoverPairTarget(Option.getOrUndefined(baseDir));
        const route = command === "list" ? "devices" : command;
        const result = yield* ControlClient.request({
          runtimeStatePath: target.statePath,
          method: "GET",
          route: `/e2e/${route}`,
          ...(route === "devices" ? { maxResponseBytes: 8 * 1024 * 1024 + 4096 } : {}),
        });
        yield* Console.log(result);
      }).pipe(Effect.provide(FetchHttpClient.layer)),
    ),
  );

const typed = Flag.Boolean("typed").pipe(Flag.withDefault(false));
const yes = Flag.Boolean("yes").pipe(
  Flag.withDescription("Confirm a change when running without a terminal."),
  Flag.withDefault(false),
);

const EnrollmentReply = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(deviceIdPattern)),
  environmentId: Schema.String.check(
    Schema.isBetweenLength(1, 255),
    Schema.isPattern(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u),
  ),
  qrPayload: Schema.optional(Schema.String.check(Schema.isPattern(/^T3E2E1:[0-9A-HJKMNP-TV-Z]+$/))),
  typedCode: Schema.optional(
    Schema.String.check(Schema.isPattern(/^(?:[0-9A-HJKMNP-TV-Z]{4}-){4}[0-9A-HJKMNP-TV-Z*~$=U]$/)),
  ),
});
const decodeEnrollmentReply = Schema.decodeUnknownOption(Schema.fromJsonString(EnrollmentReply));

const enroll = (name: "enroll" | "add-device") =>
  Command.make(name, { typed, baseDir: baseDirFlag }).pipe(
    Command.withDescription("Start a local enrollment and wait for the device."),
    Command.withHandler(({ typed, baseDir }) =>
      Effect.gen(function* () {
        const target = yield* discoverPairTarget(Option.getOrUndefined(baseDir));
        const runtimeStatePath = target.statePath;
        const result = decodeEnrollmentReply(
          yield* ControlClient.request({
            runtimeStatePath,
            method: "POST",
            route: "/e2e/enroll",
            body: encodeJson({ mode: typed ? "typed" : "qr" }),
          }),
        );
        if (Option.isNone(result))
          return yield* new E2eCommandError({ reason: "invalid-response" });
        const { id, environmentId, qrPayload, typedCode } = result.value;
        return yield* Effect.gen(function* () {
          const terminal = yield* Terminal.Terminal;
          if (typed && typedCode) {
            yield* Console.log(
              `Environment ${environmentId}. Type this code only into SSHCode or a web browser allowed on this Mac.`,
            );
            yield* terminal.display(typedCode + "\n");
          } else if (!typed && qrPayload) {
            yield* terminal.display(renderTerminalQrCode(qrPayload) + "\n");
          } else {
            return yield* new E2eCommandError({ reason: "invalid-response" });
          }
          let added = false;
          yield* ControlClient.requestLines({
            runtimeStatePath,
            route: `/e2e/enroll/${id}/events`,
          }).pipe(
            Stream.runForEach((line) => {
              const wrongAttempts = /^attempt-failed ([0-9]{1,6})$/.exec(line)?.[1];
              if (wrongAttempts)
                return Console.log(
                  `${wrongAttempts} wrong attempts. If that wasn't you, someone may be trying codes. The code still works for you.`,
                );
              if (line.startsWith("added ")) {
                added = true;
                return Console.log(`Added ${line.slice(6)}.`);
              }
              return Effect.void;
            }),
            Effect.timeoutOrElse({
              duration: "11 minutes",
              orElse: () => Effect.fail(new E2eCommandError({ reason: "enrollment-ended" })),
            }),
          );
          if (!added) return yield* new E2eCommandError({ reason: "enrollment-ended" });
        }).pipe(
          Effect.onError(() =>
            ControlClient.request({
              runtimeStatePath,
              method: "DELETE",
              route: `/e2e/enroll/${id}`,
            }).pipe(Effect.ignore),
          ),
        );
      }).pipe(Effect.provide(FetchHttpClient.layer)),
    ),
  );

export const e2eCommand = Command.make("e2e").pipe(
  Command.withDescription("Manage end-to-end encryption for the local server."),
  Command.withSubcommands([
    readCommand("status", "Show this server build's encryption capabilities."),
    readCommand("preflight", "Check blockers before requiring end-to-end encryption."),
    enroll("add-device"),
    enroll("enroll"),
    Command.make("enroll-key", {
      publicKey: Argument.String("public-key"),
      label: Argument.String("label"),
      baseDir: baseDirFlag,
    }).pipe(
      Command.withHandler(({ publicKey, label, baseDir }) =>
        Effect.gen(function* () {
          const target = yield* discoverPairTarget(Option.getOrUndefined(baseDir));
          const result = yield* ControlClient.request({
            runtimeStatePath: target.statePath,
            method: "POST",
            route: "/e2e/enroll-key",
            body: encodeJson({ publicKey, label }),
          });
          yield* Console.log(result);
        }).pipe(Effect.provide(FetchHttpClient.layer)),
      ),
    ),
    readCommand("devices", "List this server's end-to-end devices.").pipe(
      Command.withSubcommands([readCommand("list", "List this server's end-to-end devices.")]),
    ),
    Command.make("remove", { id: Argument.String("id"), yes, baseDir: baseDirFlag }).pipe(
      Command.withHandler(({ id, yes, baseDir }) =>
        Effect.gen(function* () {
          if (!deviceIdPattern.test(id))
            return yield* new E2eCommandError({ reason: "invalid-id" });
          yield* confirmE2eChange({
            isTty: Boolean(process.stdin.isTTY && process.stdout.isTTY),
            yes,
          });
          const target = yield* discoverPairTarget(Option.getOrUndefined(baseDir));
          yield* ControlClient.request({
            runtimeStatePath: target.statePath,
            method: "DELETE",
            route: `/e2e/devices/${id}`,
          });
          yield* Console.log("Device removed.");
        }).pipe(Effect.provide(FetchHttpClient.layer)),
      ),
    ),
    Command.make("require", {
      mode: Argument.Literals("mode", ["on", "off"]),
      yes,
      baseDir: baseDirFlag,
    }).pipe(
      Command.withHandler(({ mode, yes, baseDir }) =>
        Effect.gen(function* () {
          if (mode === "off") yield* confirmOwnerChange(yes);
          yield* ownerRequest(baseDir, "/e2e/require", encodeJson({ require: mode === "on" }));
          yield* Console.log(
            mode === "on"
              ? "This server now requires end-to-end encryption."
              : "This server no longer requires end-to-end encryption.",
          );
        }).pipe(Effect.provide(FetchHttpClient.layer)),
      ),
    ),
    Command.make("reset", { yes, baseDir: baseDirFlag }).pipe(
      Command.withHandler(({ yes, baseDir }) =>
        Effect.gen(function* () {
          yield* confirmOwnerChange(yes);
          yield* ownerRequest(baseDir, "/e2e/reset");
          yield* Console.log("End-to-end identity reset. Add your devices again.");
        }).pipe(Effect.provide(FetchHttpClient.layer)),
      ),
    ),
  ]),
);
