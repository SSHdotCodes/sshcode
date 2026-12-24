import { EnvironmentHttpCommonError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpClientError, type HttpClientResponse } from "effect/http";

const decodeEnvironmentHttpCommonError = Schema.decodeUnknownEffect(
  Schema.toCodecJson(EnvironmentHttpCommonError),
);

/**
 * Reads the answer of an orchestration route whose body is large, asked for with
 * `responseMode: "response-only"`. `decode` is one of the compiled decoders, which take a fraction
 * of the generated client's time, all of it on the thread that draws. Every error these routes
 * declare is an `EnvironmentHttpCommonError`, so the credential retry still finds the one it needs.
 */
export const readOrchestrationResponse =
  <A>(decode: (json: unknown) => Effect.Effect<A, Schema.SchemaError>) =>
  (
    response: HttpClientResponse.HttpClientResponse,
  ): Effect.Effect<
    A,
    HttpClientError.HttpClientError | Schema.SchemaError | EnvironmentHttpCommonError
  > => {
    if (response.status === 200) return response.json.pipe(Effect.flatMap(decode));
    // A body that is not a declared error keeps its status, as the generated decoder reported.
    const statusError = new HttpClientError.HttpClientError({
      reason: new HttpClientError.StatusCodeError({ request: response.request, response }),
    });
    return response.json.pipe(
      Effect.flatMap(decodeEnvironmentHttpCommonError),
      Effect.matchEffect({
        onFailure: () => Effect.fail(statusError),
        onSuccess: Effect.fail,
      }),
    );
  };
