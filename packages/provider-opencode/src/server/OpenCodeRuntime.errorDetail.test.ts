import * as NodeAssert from "node:assert/strict";

import * as NodeUtil from "node:util";

import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { describe, it } from "@effect/vitest";

import {
  OpenCodeRuntimeError,
  openCodeRuntimeErrorDetail,
  runOpenCodeSdk,
} from "./OpenCodeRuntime.ts";

describe("openCodeRuntimeErrorDetail", () => {
  it("formats an Effect TimeoutError constructed without a message", () => {
    const detail = openCodeRuntimeErrorDetail(new Cause.TimeoutError());
    NodeAssert.equal(typeof detail, "string");
    NodeAssert.match(detail, /TimeoutError/);
  });

  it("returns the detail of an OpenCodeRuntimeError", () => {
    const error = new OpenCodeRuntimeError({ operation: "session.abort", detail: "aborted" });
    NodeAssert.equal(openCodeRuntimeErrorDetail(error), "aborted");
    NodeAssert.equal(error.message, "aborted");
  });

  it("returns a trimmed Error message", () => {
    NodeAssert.equal(openCodeRuntimeErrorDetail(new Error("  timed out  ")), "timed out");
  });

  it("reads an Error message getter only once", () => {
    const error = new Error();
    let reads = 0;
    Object.defineProperty(error, "message", {
      get() {
        reads += 1;
        if (reads > 1) throw new Error("message was read twice");
        return "  timed out  ";
      },
    });

    NodeAssert.equal(openCodeRuntimeErrorDetail(error), "timed out");
    NodeAssert.equal(reads, 1);
  });

  it("does not throw for an Error whose message is undefined", () => {
    // Effect's TimeoutError constructed without an argument arrives this way.
    const error = new Error("placeholder");
    Object.defineProperty(error, "message", { value: undefined, writable: true });
    const detail = openCodeRuntimeErrorDetail(error);
    NodeAssert.equal(typeof detail, "string");
    NodeAssert.ok(detail.length > 0);
  });

  it("does not throw for an Error whose message is not a string", () => {
    const error = new Error("placeholder");
    Object.defineProperty(error, "message", { value: { code: 42 }, writable: true });
    const detail = openCodeRuntimeErrorDetail(error);
    NodeAssert.equal(typeof detail, "string");
    NodeAssert.ok(detail.length > 0);
  });

  it("falls through to the object fallback for an Error with an empty message", () => {
    const error = Object.assign(new Error(""), { response: { status: 503 }, error: "down" });
    NodeAssert.equal(openCodeRuntimeErrorDetail(error), 'status=503 body="down"');
  });

  it("formats SDK response shapes", () => {
    NodeAssert.equal(
      openCodeRuntimeErrorDetail({ response: { status: 500 }, error: { message: "boom" } }),
      'status=500 body={"message":"boom"}',
    );
  });

  it("names the file and the mistake when OpenCode cannot read a project's settings", () => {
    // Answers of OpenCode 1.19.5, wrapped the way its client does.
    const refused = (name: string, data: Record<string, unknown>) =>
      openCodeRuntimeErrorDetail(
        new Error(typeof data.message === "string" ? data.message : name, {
          cause: { body: { name, data }, status: 400 },
        }),
      );
    const path = "/work/opencode.json";
    NodeAssert.equal(
      refused("ConfigInvalidError", {
        path,
        issues: [{ path: ["agent", "build"], message: "Expected string | undefined, got 5" }],
      }),
      "OpenCode cannot read its settings in /work/opencode.json: agent.build: Expected string | undefined, got 5",
    );
    const text = '{"apiKey": "sk-secret",, }';
    NodeAssert.equal(
      refused("ConfigJsonError", {
        path,
        message: `\n--- JSONC Input ---\n${text}\n--- Errors ---\nPropertyNameExpected at line 1, column 24\n   Line 1: ${text}\n                                 ^\n--- End ---`,
      }),
      "OpenCode cannot read its settings in /work/opencode.json: PropertyNameExpected at line 1, column 24",
    );
    // Cut off in the middle of the file.
    NodeAssert.equal(
      refused("ConfigJsonError", { path, message: `Not valid\n--- JSONC Input ---\n${text}` }),
      "OpenCode cannot read its settings in /work/opencode.json: Not valid",
    );
    // Cut off at the start so `--- JSONC Input ---` is gone, leaving the tail and errors.
    const frontCut = refused("ConfigJsonError", {
      path,
      message: `${text}\n--- Errors ---\nPropertyNameExpected at line 1, column 24\n   Line 1: ${text}\n                                 ^\n--- End ---`,
    });
    NodeAssert.equal(
      frontCut,
      "OpenCode cannot read its settings in /work/opencode.json: PropertyNameExpected at line 1, column 24",
    );
    // Cut off past `--- Errors ---` so only the echoed line and `--- End ---` remain.
    const endOnly = refused("ConfigJsonError", {
      path,
      message: `   Line 1: ${text}\n                                 ^\n--- End ---`,
    });
    NodeAssert.ok(!endOnly.includes("sk-secret"), endOnly);
    // CRLF line endings (Windows).
    NodeAssert.equal(
      refused("ConfigJsonError", {
        path,
        message: `\r\n--- JSONC Input ---\r\n${text}\r\n--- Errors ---\r\nPropertyNameExpected at line 1, column 24\r\n   Line 1: ${text}\r\n--- End ---`,
      }),
      "OpenCode cannot read its settings in /work/opencode.json: PropertyNameExpected at line 1, column 24",
    );
    // Multiple JSONC blocks in one message.
    const twoBlocks = refused("ConfigJsonError", {
      path,
      message: [
        "--- JSONC Input ---",
        '{"apiKey": "sk-secret-1",, }',
        "--- Errors ---",
        "PropertyNameExpected at line 1, column 26",
        '   Line 1: {"apiKey": "sk-secret-1",, }',
        "--- End ---",
        "--- JSONC Input ---",
        '{"apiKey": "sk-secret-2",, }',
        "--- Errors ---",
        "ValueExpected at line 2, column 4",
        '   Line 2: {"apiKey": "sk-secret-2",, }',
        "--- End ---",
      ].join("\n"),
    });
    NodeAssert.ok(!twoBlocks.includes("sk-secret-1"), twoBlocks);
    NodeAssert.ok(!twoBlocks.includes("sk-secret-2"), twoBlocks);
    NodeAssert.ok(twoBlocks.includes("PropertyNameExpected at line 1, column 26"), twoBlocks);
    NodeAssert.ok(twoBlocks.includes("ValueExpected at line 2, column 4"), twoBlocks);
    // Plain Error and SDK v2 plain-object shapes containing a JSONC dump.
    const plainErrorDetail = openCodeRuntimeErrorDetail(
      new Error(
        `Config failed\n--- JSONC Input ---\n${text}\n--- Errors ---\nPropertyNameExpected at line 1, column 24\n   Line 1: ${text}\n--- End ---`,
      ),
    );
    NodeAssert.ok(!plainErrorDetail.includes("sk-secret"), plainErrorDetail);
    NodeAssert.ok(
      plainErrorDetail.includes("PropertyNameExpected at line 1, column 24"),
      plainErrorDetail,
    );
    const sdkObjectDetail = openCodeRuntimeErrorDetail({
      response: { status: 400 },
      error: {
        name: "ConfigJsonError",
        data: {
          path,
          message: `\n--- JSONC Input ---\n${text}\n--- Errors ---\nPropertyNameExpected at line 1, column 24\n   Line 1: ${text}\n--- End ---`,
        },
      },
    });
    NodeAssert.equal(
      sdkObjectDetail,
      "OpenCode cannot read its settings in /work/opencode.json: PropertyNameExpected at line 1, column 24",
    );
  });

  it("leaves out a settings file that is printed inside an encoded error", () => {
    const text = '{ "apiKey": "sk-secret-1" x }';
    const dump = `Not valid: \n--- JSONC Input ---\n${text}\n--- Errors ---\nCommaExpected at line 1, column 26\n   Line 1: ${text}\n--- End ---`;
    const wrapped = (message: string) => [
      openCodeRuntimeErrorDetail({ response: { status: 400 }, error: { message } }),
      openCodeRuntimeErrorDetail({ error: { name: "Other", data: { message, tag: "after" } } }),
      openCodeRuntimeErrorDetail(new Error(JSON.stringify({ message }))),
    ];
    // Whole, cut off in the middle, and cut off at the start.
    for (const message of [dump, dump.slice(0, 60), dump.slice(40), dump.slice(-45)])
      for (const detail of wrapped(message)) {
        NodeAssert.ok(!detail.includes("sk-secret"), detail);
        NodeAssert.ok(!detail.includes("apiKey"), detail);
      }
    NodeAssert.match(wrapped(dump)[1]!, /^status=\? body=.*Not valid: .*left out\].*after/);
  });

  it("drops echoed settings lines even when a line ends with a line/column location", () => {
    const line = '{ "apiKey": "sk-secret-echo" } // check at line 1, column 5';
    const detail = openCodeRuntimeErrorDetail(
      new Error(
        `Config failed\n--- JSONC Input ---\n${line}\n--- Errors ---\nCommaExpected at line 1, column 30\n   Line 1: ${line}\n--- End ---`,
      ),
    );
    NodeAssert.ok(!detail.includes("sk-secret-echo"), detail);
    NodeAssert.ok(!detail.includes("apiKey"), detail);
    NodeAssert.ok(detail.includes("CommaExpected at line 1, column 30"), detail);
  });

  it("hides a second truncated encoded settings dump and keeps error locations and surrounding text", () => {
    const first =
      '--- JSONC Input ---\n{"apiKey":"sk-secret-first"}\n--- Errors ---\nCommaExpected at line 1, column 26\n   Line 1: {"apiKey":"sk-secret-first"}\n--- End ---';
    const secondTruncated = '--- JSONC Input ---\n{"apiKey":"sk-secret-second"';
    const repeated = openCodeRuntimeErrorDetail({
      response: { status: 400 },
      error: { first, between: "keep-between", second: secondTruncated },
    });
    NodeAssert.ok(!repeated.includes("sk-secret-first"), repeated);
    NodeAssert.ok(!repeated.includes("sk-secret-second"), repeated);
    NodeAssert.ok(!repeated.includes("apiKey"), repeated);
    NodeAssert.ok(repeated.includes("CommaExpected at line 1, column 26"), repeated);
    NodeAssert.ok(repeated.includes("keep-between"), repeated);

    // A cut-off-at-start encoded dump still keeps its error location and fields after `--- End ---`.
    const cutAtStart = openCodeRuntimeErrorDetail({
      error: { name: "Other", data: { message: first.slice(30), tag: "after" } },
    });
    NodeAssert.ok(!cutAtStart.includes("sk-secret-first"), cutAtStart);
    NodeAssert.ok(cutAtStart.includes("CommaExpected at line 1, column 26"), cutAtStart);
    NodeAssert.ok(cutAtStart.includes("after"), cutAtStart);
  });

  it("stringifies primitives", () => {
    NodeAssert.equal(openCodeRuntimeErrorDetail("plain"), "plain");
    NodeAssert.equal(openCodeRuntimeErrorDetail(undefined), "undefined");
  });
});

describe("runOpenCodeSdk", () => {
  const secret = "c2VjcmV0LXBhc3N3b3Jk";
  const request = { method: "GET", headers: { Authorization: `Basic ${secret}` } };
  const failWith = (cause: unknown) =>
    Effect.flip(runOpenCodeSdk("session.get", () => Promise.reject(cause)));
  /** Everything a log line or a saved error could show of it. */
  const shown = (error: OpenCodeRuntimeError) =>
    [
      NodeUtil.inspect(error, { depth: Infinity, showHidden: true }),
      Cause.pretty(Cause.fail(error)),
      JSON.stringify(error),
      error.detail,
    ].join("\n");

  it.effect("keeps the request's headers out of the error and says what went wrong", () =>
    Effect.gen(function* () {
      for (const cause of [
        Object.assign(new Error("boom"), { request, cause: { status: 500, request } }),
        { request, response: { status: 500, headers: request.headers } },
        { request, response: { status: 500 }, error: { message: "boom" } },
        { response: { status: 500 }, cause: { status: 500, request } },
        {
          request,
          response: { status: 500 },
          error: { message: "boom", request, headers: request.headers },
        },
        Object.assign(new TypeError("fetch failed"), {
          cause: Object.assign(new Error("connect ECONNREFUSED"), {
            code: "ECONNREFUSED",
            request,
          }),
        }),
      ]) {
        const error = yield* failWith(cause);
        NodeAssert.ok(!shown(error).includes(secret), shown(error));
        NodeAssert.ok(error.cause instanceof Error);
        NodeAssert.equal(error.cause.message, error.detail);
      }
    }),
  );

  it.effect("keeps the text of a settings file OpenCode cannot read out of the error", () =>
    Effect.gen(function* () {
      const message = `Not valid\n--- JSONC Input ---\n{"apiKey": "${secret}",, }`;
      const body = { name: "ConfigJsonError", data: { path: "/work/opencode.json", message } };
      const error = yield* failWith(new Error(message, { cause: { body, status: 400 } }));
      NodeAssert.ok(!shown(error).includes(secret), shown(error));
      NodeAssert.equal(
        error.detail,
        "OpenCode cannot read its settings in /work/opencode.json: Not valid",
      );
      NodeAssert.deepEqual((error.cause as Error).cause, { name: "ConfigJsonError", status: 400 });
    }),
  );

  it.effect("keeps what callers decide by: status, code, name and why a connection failed", () =>
    Effect.gen(function* () {
      const body = { name: "NotFoundError", data: { message: "Session not found" } };
      const gone = yield* failWith(
        new Error("Session not found", { cause: { body, status: 404 } }),
      );
      NodeAssert.deepEqual((gone.cause as Error).cause, { name: "NotFoundError", status: 404 });

      const refused = yield* failWith(
        new TypeError("fetch failed", {
          cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:4096"), {
            code: "ECONNREFUSED",
          }),
        }),
      );
      NodeAssert.equal(refused.detail, "fetch failed");
      NodeAssert.equal((refused.cause as Error).name, "TypeError");
      NodeAssert.deepEqual((refused.cause as Error).cause, {
        code: "ECONNREFUSED",
        message: "connect ECONNREFUSED 127.0.0.1:4096",
      });
    }),
  );
});
