/**
 * Default no-op `#model-routing-extension` target when no optional local
 * model routing package is installed.
 */
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { RpcGroup } from "effect/rpc";

import type {
  ModelRoutingExtensionMcpTools,
  ModelRoutingHookShape,
  ModelRoutingHost,
} from "./ModelRoutingHook.ts";

export const nativeDependencies: Readonly<Record<string, string>> = {};

const NOOP_HOOK: ModelRoutingHookShape = {
  enabled: false,
  suggest: () => Effect.succeed(null),
  shadowAutoDecision: () => Effect.void,
};

export const createModelRoutingHook = (
  _host: ModelRoutingHost,
): Effect.Effect<ModelRoutingHookShape> => Effect.succeed(NOOP_HOOK);

export const extensionRpcGroup = RpcGroup.make();

export const makeExtensionRpcLayer = (_ctx: unknown) => Layer.empty;

export const extensionMcpTools: ModelRoutingExtensionMcpTools | null = null;

export const extensionAnswersFile: string | null = null;
