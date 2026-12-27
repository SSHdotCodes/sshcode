import {
  EnvironmentAuthorizationError,
  EnvironmentInternalError,
  EnvironmentRequestInvalidError,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { RpcClientError } from "effect/rpc";
import { Socket } from "effect/socket";
import { describe, expect, it } from "vite-plus/test";

import { failureMessage, plainFailure } from "./plainFailure.ts";
import { gotNoAnswer, isTransportConnectionErrorMessage } from "./transport.ts";

const lostSocket = () =>
  new RpcClientError.RpcClientError({ reason: new Socket.SocketCloseError({ code: 1006 }) });

describe("plainFailure", () => {
  it("hides the transport's own words for a lost connection and still counts as one", () => {
    const plain = plainFailure(lostSocket());
    const message = failureMessage(lostSocket(), "");
    expect(message).not.toMatch(/Socket|1006|Rpc/);
    expect(isTransportConnectionErrorMessage(message)).toBe(true);
    expect(gotNoAnswer(plain)).toBe(true);
    expect((plain as Error).cause).toBeInstanceOf(RpcClientError.RpcClientError);
  });

  it("tells an answer it cannot read from a lost connection", () => {
    const unreadable = failureMessage(
      new RpcClientError.RpcClientError({
        reason: new RpcClientError.RpcClientDefect({
          message: "Error decoding message",
          cause: new Error("Unexpected end of JSON input"),
        }),
      }),
      "",
    );
    let schemaError: unknown;
    try {
      Schema.decodeUnknownSync(Schema.Struct({ sequence: Schema.Number }))({ sequence: "7" });
    } catch (error) {
      schemaError = error;
    }
    expect(unreadable).not.toBe(failureMessage(lostSocket(), ""));
    expect(unreadable).not.toContain("decoding");
    expect(failureMessage(schemaError, "")).toBe(unreadable);
  });

  it("says what a connection may not do instead of naming the permission", () => {
    for (const message of [
      "This connection requires terminal:operate.",
      "The authenticated token is missing required scope: terminal:operate.",
    ]) {
      const plain = plainFailure(
        new EnvironmentAuthorizationError({ message, requiredScope: "terminal:operate" }),
      );
      expect(plain).toBeInstanceOf(EnvironmentAuthorizationError);
      expect(failureMessage(plain, "")).toBe("This connection cannot use terminals.");
    }
    const own = new EnvironmentAuthorizationError({
      message: "This only works in SSHCode on the computer itself, or on a phone you added.",
      requiredScope: "access:write",
    });
    expect(plainFailure(own)).toBe(own);
  });

  it("keeps the refusal of a chat that is too long to attach, which its caller recognizes", () => {
    const refused = (reason: "thread_transcript_too_large" | "invalid_command") =>
      new EnvironmentRequestInvalidError({ code: "invalid_request", reason, traceId: "trace-1" });
    const tooLong = refused("thread_transcript_too_large");
    expect(plainFailure(tooLong)).toBe(tooLong);
    expect(failureMessage(refused("invalid_command"), "")).toContain("did not understand");
  });

  it("leaves out the reason codes of a web request and keeps every other failure", () => {
    const failed = new EnvironmentInternalError({
      code: "internal_error",
      reason: "orchestration_snapshot_failed",
      traceId: "trace-1",
    });
    expect(failureMessage(failed, "")).not.toContain("_");
    const refusal = new Error("This branch is already checked out.");
    expect(plainFailure(refusal)).toBe(refusal);
    expect(failureMessage({ sequence: 1 }, "Could not save.")).toBe("Could not save.");
  });

  it("says in plain words what the engine, the browser or a library threw", () => {
    const engine = new TypeError("Cannot read properties of undefined (reading 'id')");
    const fromServer = Object.assign(new Error("x is not iterable"), { name: "TypeError" });
    for (const error of [engine, fromServer]) {
      const plain = plainFailure(error) as Error;
      expect(plain.message).toBe(
        "Something in SSHCode went wrong. Try again, or reload the window.",
      );
      expect(plain.cause).toBe(error);
    }
    expect(failureMessage(new Error("Schema validation failed"), "")).toBe(
      "This could not be read. Reload SSHCode, or update it on both computers.",
    );
    for (const words of ["Failed to fetch", "Load failed", "fetch failed"]) {
      expect(failureMessage(new TypeError(words), "")).toBe(
        "No answer came. Check the connection, then try again.",
      );
    }
    expect(failureMessage(new Cause.TimeoutError("Operation timed out after '10s'"), "")).toBe(
      "This took too long. Try again.",
    );
    expect(failureMessage(new Error("NotFound: FileSystem.open (/home/me/x)"), "")).not.toContain(
      "FileSystem",
    );
  });
});
