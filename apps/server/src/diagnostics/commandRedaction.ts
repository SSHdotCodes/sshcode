// @effect-diagnostics-next-line nodeBuiltinImport:off -- Synchronous cache keys must never retain the raw command.
import * as NodeCrypto from "node:crypto";
import type {
  ResourceTelemetryHealth,
  ResourceTelemetryHistory,
  ResourceTelemetryProcessIdentity,
  ResourceTelemetrySnapshot,
} from "@t3tools/contracts";
import { sanitizeDiagnosticText, sanitizeProcessCommand } from "@t3tools/shared/secretText";
import * as Option from "effect/Option";

const COMMAND_CACHE_MAX_ENTRIES = 2_048;

/** Key by process identity and a digest so a changed argv is rechecked,
 * and exiting a process never leaves its raw secrets in the cache. */
export function createProcessCommandSanitizer(
  maxEntries = COMMAND_CACHE_MAX_ENTRIES,
  sanitize = sanitizeProcessCommand,
) {
  const cache = new Map<string, { readonly digest: string; readonly value: string }>();
  return (identity: ResourceTelemetryProcessIdentity, rawCommand: string): string => {
    if (maxEntries <= 0 || rawCommand.length > 32_768) return sanitize(rawCommand);
    const key = `${identity.pid}:${identity.startTimeMs}`;
    const digest = NodeCrypto.createHash("sha256").update(rawCommand, "utf16le").digest("base64");
    const cached = cache.get(key);
    if (cached?.digest === digest) return cached.value;
    const value = sanitize(rawCommand);
    if (!cached && cache.size >= maxEntries) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, { digest, value });
    return value;
  };
}

const sharedProcessCommandSanitizer = createProcessCommandSanitizer();

export function sanitizeProcessCommandForIdentity(
  identity: ResourceTelemetryProcessIdentity,
  rawCommand: string,
): string {
  return sharedProcessCommandSanitizer(identity, rawCommand);
}

function sanitizeTelemetryHealth(health: ResourceTelemetryHealth): ResourceTelemetryHealth {
  return {
    ...health,
    native: {
      ...health.native,
      lastError: Option.map(health.native.lastError, sanitizeDiagnosticText),
    },
    desktop: {
      ...health.desktop,
      lastError: Option.map(health.desktop.lastError, sanitizeDiagnosticText),
    },
  };
}

export function sanitizeResourceTelemetrySnapshot(
  snapshot: ResourceTelemetrySnapshot,
): ResourceTelemetrySnapshot {
  return {
    ...snapshot,
    processes: snapshot.processes.map((entry) => ({
      ...entry,
      command: sanitizeProcessCommandForIdentity(entry.identity, entry.command),
    })),
    health: sanitizeTelemetryHealth(snapshot.health),
  };
}

export function sanitizeResourceTelemetryHistory<T extends ResourceTelemetryHistory>(
  history: T,
): T {
  return {
    ...history,
    topProcesses: history.topProcesses.map((entry) => ({
      ...entry,
      command: sanitizeProcessCommandForIdentity(entry.identity, entry.command),
    })),
    health: sanitizeTelemetryHealth(history.health),
  };
}
