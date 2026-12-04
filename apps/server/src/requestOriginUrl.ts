import * as Option from "effect/Option";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";

/**
 * Resolves a request target against its `Host` header and scheme, refusing any
 * target (`https://other/...`, `//other/...`, `/\other/...`) whose resolved
 * origin differs from that `Host` and scheme.
 */
export const requestOriginUrl = (
  request: HttpServerRequest.HttpServerRequest,
): Option.Option<URL> => {
  const host = request.headers.host ?? "localhost";
  if (/[/\\?#@\s]/.test(host)) return Option.none();
  const protocol = request.headers["x-forwarded-proto"] === "https" ? "https" : "http";
  try {
    const base = new URL(`${protocol}://${host}`);
    if (base.username || base.password || base.pathname !== "/") return Option.none();
    const resolved = new URL(request.url, base);
    return resolved.origin === base.origin ? Option.some(resolved) : Option.none();
  } catch {
    return Option.none();
  }
};
