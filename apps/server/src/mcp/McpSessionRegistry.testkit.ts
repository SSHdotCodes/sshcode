import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as McpSessionRegistry from "./McpSessionRegistry.ts";

export const atEndpoint = (endpoint: string) =>
  Layer.succeed(
    McpSessionRegistry.McpSessionRegistry,
    McpSessionRegistry.McpSessionRegistry.of({
      issue: ({ threadId, providerInstanceId }) =>
        Effect.succeed({
          config: {
            environmentId: EnvironmentId.make("environment:mcp-test"),
            threadId,
            providerSessionId: `mcp-test:${threadId}`,
            providerInstanceId,
            endpoint,
            authorizationHeader: `Bearer mcp-test:${threadId}`,
            browserToolsAvailable: true,
          },
        }),
      resolve: () => Effect.succeed(undefined),
      revokeProviderSession: () => Effect.succeed(true),
      revokeThread: () => Effect.void,
      askWhetherHeld: () => Effect.void,
      revokeAll: Effect.void,
    }),
  );

export const layer = atEndpoint("http://127.0.0.1/mcp");
