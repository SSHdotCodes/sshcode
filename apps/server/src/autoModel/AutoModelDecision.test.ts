import { expect, it } from "@effect/vitest";
import { AuthSessionId, AuthSettingsWriteScope } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { FetchHttpClient } from "effect/http";
import { describe } from "vite-plus/test";

import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import * as ApiKeyStore from "../secrets/ApiKeyStore.ts";
import { AUTO_MODEL_DECISION_KEY_NAMES, makeAutoModelDecider } from "./AutoModelDecision.ts";
import {
  AUTO_MODEL_DECISION_MODELS,
  AUTO_MODEL_DECISION_URL,
  GEMINI_DECISION_URL,
  GEMINI_DECISION_KEY,
  autoModelDecisionQuick,
  autoModelDecisionRequest,
} from "./decision.logic.ts";

const owner: AuthenticatedSession = {
  sessionId: AuthSessionId.make("owner"),
  subject: "one-time-token",
  method: "browser-session-cookie",
  scopes: [AuthSettingsWriteScope],
};
const [first, second] = AUTO_MODEL_DECISION_MODELS;
const answer = (quick: number) =>
  `{"answers":{"need":{"type":"choice","choice":"${quick >= 0.5 ? "quick" : "power"}","probabilities":{"quick":${quick},"power":${1 - quick}}}}}`;

type Call = {
  url: string;
  authorization: string | null;
  googleKey: string | null;
  redirect: string;
  body: any;
};
const harness = (
  reply: (model: string) => Response | Promise<Response>,
  savedKeys: ReadonlyArray<string> = [...AUTO_MODEL_DECISION_KEY_NAMES, GEMINI_DECISION_KEY],
) => {
  const calls: Array<Call> = [];
  const fetch = (async (url: any, init: any) => {
    const body = JSON.parse(String(init?.body));
    calls.push({
      url: String(url),
      authorization: new Headers(init?.headers).get("authorization"),
      googleKey: new Headers(init?.headers).get("x-goog-api-key"),
      redirect: init?.redirect,
      body,
    });
    return reply(body.model);
  }) as typeof globalThis.fetch;
  const keys = Layer.mock(ApiKeyStore.ApiKeyStore)({
    shared: (name) =>
      Effect.succeed(savedKeys.includes(name) ? Redacted.make(` secret-${name} `) : undefined),
  });
  const decide = makeAutoModelDecider();
  const ask = (text: string, options: { session?: AuthenticatedSession; enabled?: boolean } = {}) =>
    decide(
      options.session ?? owner,
      { text, attachmentCount: 0 },
      Effect.succeed(options.enabled ?? true),
    ).pipe(Effect.provide(keys), Effect.provideService(FetchHttpClient.Fetch, fetch));
  return { calls, ask };
};

describe("Auto decision model", () => {
  it("keeps the same capped task and choice on both routes and requires ZDR on OpenRouter", () => {
    const request = autoModelDecisionRequest(first, "x".repeat(9000), 2);
    const google = autoModelDecisionRequest(second, "x".repeat(9000), 2);
    expect(first).toBe("perplexity/pplx-decider-v1.3:free");
    expect(second).toBe("gemini-decision-2");
    expect(request.provider).toEqual({ zdr: true, data_collection: "deny" });
    expect(request.state).toBe("Attachments: 2\nMessage:\n" + "x".repeat(2500));
    expect(google).toEqual({ model: second, input: request.state, questions: request.questions });
  });

  it("reads the probability and refuses anything else", () => {
    expect(autoModelDecisionQuick(answer(0.82))).toBeCloseTo(0.82);
    expect(autoModelDecisionQuick('{"answers":{"need":{"choice":"power"}}}')).toBe(0.1);
    expect(autoModelDecisionQuick('{"answers":{"need":{"choice":"other"}}}')).toBeUndefined();
    expect(autoModelDecisionQuick('{"error":{"message":"No endpoints found"}}')).toBeUndefined();
    expect(autoModelDecisionQuick("not json")).toBeUndefined();
  });

  it.effect("asks the first model with the saved key and remembers the answer", () =>
    Effect.gen(function* () {
      const { calls, ask } = harness(() => new Response(answer(0.03)));
      const decision = yield* ask("  build a black hole simulation  ");
      expect(decision).toEqual({ quick: 0.03, model: first });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.url).toBe(AUTO_MODEL_DECISION_URL);
      expect(calls[0]!.authorization).toBe("Bearer secret-OPENROUTER_API_KEY");
      expect(calls[0]!.body.provider).toEqual({ zdr: true, data_collection: "deny" });
      expect(calls[0]!.body.state).toBe("Attachments: 0\nMessage:\nbuild a black hole simulation");
      // The same draft is not sent twice.
      expect(yield* ask("build a black hole simulation")).toEqual(decision);
      expect(calls).toHaveLength(1);
    }),
  );

  it.effect("moves to the next model when one fails, and lets the failed one rest", () =>
    Effect.gen(function* () {
      const { calls, ask } = harness((model) =>
        model === first
          ? new Response('{"error":{"message":"No endpoints found matching your data policy"}}', {
              status: 404,
            })
          : new Response(answer(0.95)),
      );
      expect(yield* ask("what time is it in tokyo")).toEqual({ quick: 0.95, model: second });
      expect(calls.map((call) => call.body.model)).toEqual([first, second]);
      expect(calls[0]?.body.provider).toEqual({ zdr: true, data_collection: "deny" });
      expect(calls[0]?.googleKey).toBeNull();
      expect(calls[1]).toEqual({
        url: "https://generativelanguage.googleapis.com/v1beta/decisions",
        authorization: null,
        googleKey: "secret-GEMINI_API_KEY_ULTRA",
        redirect: "error",
        body: { model: second, input: calls[0]?.body.state, questions: calls[0]?.body.questions },
      });
      for (const call of calls) {
        expect(call.redirect).toBe("error");
        expect(call.url + JSON.stringify(call.body)).not.toContain("secret-");
      }
      yield* ask("rename foo to itemCount in utils.ts");
      expect(calls.map((call) => call.body.model)).toEqual([first, second, second]);
    }),
  );

  it.effect("keeps credential lookup and failures independent across routes", () =>
    Effect.gen(function* () {
      const googleOnly = harness(() => new Response(answer(0.5)), [GEMINI_DECISION_KEY]);
      expect(yield* googleOnly.ask("can you build a black hole.")).toEqual({
        quick: 0.5,
        model: second,
      });
      expect(googleOnly.calls.map((call) => call.url)).toEqual([GEMINI_DECISION_URL]);
      const routerOnly = harness(
        () => new Response("invalid"),
        ["OPENROUTER_API_KEY", "GEMINI_API_KEY"],
      );
      expect(yield* routerOnly.ask("debug this build issue")).toBeNull();
      expect(routerOnly.calls.map((call) => call.url)).toEqual([AUTO_MODEL_DECISION_URL]);
      const invalid = harness((model) =>
        model === first ? new Response("{}") : new Response(answer(0.21)),
      );
      expect(yield* invalid.ask("debug this build issue")).toEqual({ quick: 0.21, model: second });
      expect(invalid.calls).toHaveLength(2);
    }),
  );

  it.effect("answers null when no model answers", () =>
    Effect.gen(function* () {
      const { calls, ask } = harness(() => new Response("busy", { status: 503 }));
      expect(yield* ask("what time is it in tokyo")).toBeNull();
      expect(calls).toHaveLength(2);
      // Both rest now, so the next draft costs no request at all.
      expect(yield* ask("rename foo to itemCount in utils.ts")).toBeNull();
      expect(calls).toHaveLength(2);
    }),
  );

  it.effect("sends nothing when switched off, without a key, or for a few characters", () =>
    Effect.gen(function* () {
      const off = harness(() => new Response(answer(0.5)));
      expect(yield* off.ask("what time is it in tokyo", { enabled: false })).toBeNull();
      expect(yield* off.ask("hi there")).toBeNull();
      expect(off.calls).toHaveLength(0);
      const noKey = harness(() => new Response(answer(0.5)), []);
      expect(yield* noKey.ask("what time is it in tokyo")).toBeNull();
      expect(noKey.calls).toHaveLength(0);
    }),
  );

  it.effect("refuses guests and agents before reading anything", () =>
    Effect.gen(function* () {
      const { calls, ask } = harness(() => new Response(answer(0.5)));
      for (const session of [
        { ...owner, subject: "guest:share" },
        { ...owner, subject: "mcp-client" },
        { ...owner, scopes: [] },
      ]) {
        const denied = yield* ask("what time is it in tokyo", { session }).pipe(Effect.flip);
        expect(denied._tag).toBe("EnvironmentAuthorizationError");
      }
      expect(calls).toHaveLength(0);
    }),
  );
});
