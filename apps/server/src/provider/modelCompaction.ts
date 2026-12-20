import type { ModelCompaction, ServerProviderModel } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { configuredCompactLimit } from "./harnessProfile.ts";

export const CodexCacheRow = Schema.Struct({
  slug: Schema.String,
  context_window: Schema.optional(Schema.Unknown),
  max_context_window: Schema.optional(Schema.Unknown),
  auto_compact_token_limit: Schema.optional(Schema.Unknown),
});
export function codexCompaction(
  config: {
    readonly model_context_window?: number | null;
    readonly model_auto_compact_token_limit?: number | null;
    readonly model_auto_compact_token_limit_scope?: string | null;
  },
  reportedWindow: number | undefined,
  catalog?: typeof CodexCacheRow.Type,
): ModelCompaction | undefined {
  // config/read includes -c launch arguments. The native 90% default is an
  // estimate. Neither the publisher's maximum nor a usage meter is a trigger.
  const limit = configuredCompactLimit(
    config.model_auto_compact_token_limit ?? catalog?.auto_compact_token_limit,
  );
  const configured = configuredCompactLimit(config.model_context_window);
  if (configured === undefined || limit === undefined) return;
  const window = configured ?? reportedWindow ?? configuredCompactLimit(catalog?.context_window);
  const maximum = configuredCompactLimit(catalog?.max_context_window);
  const ceiling = window ? Math.floor((Math.min(window, maximum ?? window) * 9) / 10) : undefined;
  if (config.model_auto_compact_token_limit_scope === "body_after_prefix")
    return limit ? { kind: "body", tokens: Math.min(limit, ceiling ?? limit) } : undefined;
  if (limit && (!ceiling || limit <= ceiling)) return { kind: "limit", tokens: limit };
  return ceiling ? { kind: "estimate", tokens: ceiling } : undefined;
}

export function claudeCompaction(
  override: string,
  defaults: {
    readonly compact?: number | null | undefined;
    readonly automatic?: boolean | undefined;
  },
): ModelCompaction | undefined {
  if (defaults.automatic === false) return { kind: "off" };
  // Claude reserves space inside this window. Only a running session
  // reports the actual trigger.
  const tokens = configuredCompactLimit(Number(override)) ?? defaults.compact;
  return tokens ? { kind: "window", tokens } : undefined;
}

/**
 * agy summarizes a 1M-token conversation by itself at about 510K (measured on real chats,
 * Nov 29) and offers no setting for it. Smaller windows have no measured point.
 */
export function antigravityCompaction(window: number | undefined): ModelCompaction | undefined {
  return window !== undefined && window >= 1_000_000
    ? { kind: "estimate", tokens: 510_000 }
    : undefined;
}

export function withModelCompaction(
  model: ServerProviderModel,
  compaction: ModelCompaction | undefined,
): ServerProviderModel {
  return compaction ? { ...model, capabilities: { ...model.capabilities, compaction } } : model;
}
