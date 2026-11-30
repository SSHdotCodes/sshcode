/**
 * What the main listener decides before Effect's router sees a request: only
 * refusals that do not depend on which route it reaches (A-E0a.3 target forms
 * and size). Which entry a request reaches is the router's decision; the guard
 * for that runs at dispatch (`guardRoutes` in `routeRegistry.ts`).
 *
 * `gateRouteRequests` wraps the bare Node server's `emit` only when the server
 * is assembled in observe mode. With the gate off it returns the server as it
 * was given: no wrapper, no reads, no allocation.
 */
// @effect-diagnostics nodeBuiltinImport:off
import type * as NodeHttp from "node:http";

import { markNodeRequest, markNodeUpgrade, type RouteGateSettings } from "./routeRegistry.ts";

export interface StructuralInput {
  readonly method: string;
  /** The raw request target, as received (`IncomingMessage.url`). */
  readonly target: string;
  /** Node emitted `upgrade` rather than `request`. */
  readonly nodeUpgrade: boolean;
}

const MAX_TARGET_BYTES = 4096;
const CANONICAL_BASE = "http://gate.invalid";
/** Escapes the router would decode into a character a literal segment can contain. */
const ENCODED_UNRESERVED_OR_SEPARATOR =
  /%(2[dDeEfF]|3[0-9]|[46][1-9a-fA-F]|[57][0-9aA]|5[cCfF]|7[eE])/;

/**
 * Why `target` is not canonical, or undefined when it is (A-E0a.3 with A-E6.1's
 * pathname rules). Nothing is normalized. These forms are refused whatever
 * route they would reach: repeated or trailing slashes, dot segments,
 * escapes of characters a route literal can hold (letters, digits, `-._~`,
 * `/`, `\`), escapes that do not decode, and targets the URL parser rewrites.
 * Require mode answers 400.
 */
export const nonCanonicalReason = (target: string): string | undefined => {
  if (target.length > MAX_TARGET_BYTES) return "too long";
  if (!target.startsWith("/") || target.startsWith("//")) return "not origin-form";
  if (target.includes("#")) return "fragment";
  const queryAt = target.indexOf("?");
  const pathname = queryAt === -1 ? target : target.slice(0, queryAt);
  if (!/^[\x21-\x7e]+$/.test(pathname)) return "non-ASCII or control character";
  if (pathname.includes("\\")) return "backslash";
  if (pathname.includes(";")) return "semicolon";
  if (ENCODED_UNRESERVED_OR_SEPARATOR.test(pathname)) return "escaped character with a plain form";
  const segments = pathname.slice(1).split("/");
  if (pathname !== "/" && segments.some((segment) => segment === "")) return "empty segment";
  if (segments.some((segment) => segment === "." || segment === "..")) return "dot segment";
  if (pathname.includes("%")) {
    try {
      for (const segment of segments) decodeURIComponent(segment);
    } catch {
      return "undecodable escape";
    }
  }
  let parsed: URL;
  try {
    parsed = new URL(target, CANONICAL_BASE);
  } catch {
    return "unparsable";
  }
  if (parsed.origin !== CANONICAL_BASE || parsed.pathname + parsed.search !== target) {
    return "URL parser rewrites it";
  }
  return undefined;
};

/** Why require mode refuses `target` before routing, or undefined (`OPTIONS *` goes on to CORS). */
export const structuralReason = (method: string, target: string) =>
  method === "OPTIONS" && target === "*" ? undefined : nonCanonicalReason(target);

/**
 * What require mode will answer before routing: 400 for a non-canonical
 * target. Asterisk-form `OPTIONS *` is the one exception: the CORS middleware
 * answers it today, so it goes on to that responder's own guard. Upgrades are
 * not refused here: whether an upgrade fits is a property of the entry, so the
 * dispatch guard decides it from Node's event and the `Upgrade` header together.
 */
export const structuralRefusalStatus = (method: string, target: string) =>
  structuralReason(method, target) === undefined ? undefined : 400;

/**
 * In observe mode, checks every `request` and `upgrade` the server emits before
 * any listener, and marks the Node request so the dispatch guard can tell an
 * upgrade from an ordinary request with an `Upgrade` header. Install it on the
 * bare server so it wraps every later listener. Off: returns `server` untouched.
 */
export function gateRouteRequests<S extends NodeHttp.Server>(
  server: S,
  settings: RouteGateSettings,
  options: {
    readonly onStructural?: (input: StructuralInput, reason: string | undefined) => void;
  } = {},
): S {
  if (settings.mode === "off") return server;
  const decided = new WeakSet<NodeHttp.IncomingMessage>();
  const emit = server.emit;
  server.emit = function (this: S, event: string | symbol) {
    if (event === "request" || event === "upgrade") {
      const request = arguments[1] as NodeHttp.IncomingMessage;
      // Requests held before the routes attached are emitted again; decide once.
      if (!decided.has(request)) {
        decided.add(request);
        markNodeRequest(request);
        if (event === "upgrade") markNodeUpgrade(request);
        const input: StructuralInput = {
          method: request.method ?? "",
          target: request.url ?? "",
          nodeUpgrade: event === "upgrade",
        };
        options.onStructural?.(input, structuralReason(input.method, input.target));
      }
    }
    return emit.apply(this, arguments as unknown as Parameters<S["emit"]>);
  } as S["emit"];
  return server;
}
