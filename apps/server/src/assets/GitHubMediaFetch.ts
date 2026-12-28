import * as Mime from "effect/http/Mime";
import { githubMediaFileName } from "@t3tools/shared/githubMedia";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpServerResponse,
  type HttpClientResponse,
} from "effect/http";

import * as GitHubCredentials from "@t3tools/source-control-github/server/GitHubCredentials";

/**
 * Exactly the hosts the credential is for. Everything a redirect leads to — the presigned
 * object stores GitHub hands assets off to — authorizes with its own signature, and some of
 * them reject a request that also carries a bearer token.
 */
const CREDENTIALED_HOSTS = new Set([
  "github.com",
  "www.github.com",
  "raw.githubusercontent.com",
  "media.githubusercontent.com",
]);
const isCredentialedHost = (url: string) => {
  try {
    return CREDENTIALED_HOSTS.has(new URL(url).hostname.toLowerCase());
  } catch {
    return false;
  }
};

/**
 * Hosts GitHub redirects media assets to: its own hosts, GitHub CDN, and the S3 / Azure Blob
 * object stores holding presigned uploads. Refuses loopback, private, credentialed, non-443,
 * and off-storage targets.
 */
const ALLOWED_REDIRECT_HOST_PATTERNS = [
  /^(?:[a-z0-9-]+\.)*github\.com$/,
  /^(?:[a-z0-9-]+\.)+githubusercontent\.com$/,
  /^(?:[a-z0-9-]+\.)+githubassets\.com$/,
  /^(?:[a-z0-9-]+\.)?s3(?:\.[a-z0-9-]+)?\.amazonaws\.com$/,
  /^[a-z0-9-]+\.blob\.core\.windows\.net$/,
] as const;

const isAllowedRedirectTarget = (next: URL): boolean => {
  if (next.protocol !== "https:") return false;
  if (next.username !== "" || next.password !== "") return false;
  if (next.port !== "" && next.port !== "443") return false;
  const host = next.hostname.toLowerCase();
  return ALLOWED_REDIRECT_HOST_PATTERNS.some((pattern) => pattern.test(host));
};

/** GitHub answers an asset request with a 302 to a signed object URL that needs no credential. */
const MAX_REDIRECTS = 3;
/** Following the redirect here, rather than in `fetch`, is what keeps the token on GitHub. */
const MANUAL_REDIRECT: RequestInit = { redirect: "manual" };
/** Passed through so a seek in a long video costs one upstream range request, not a full download. */
const FORWARDED_REQUEST_HEADERS = [
  "range",
  "if-range",
  "if-none-match",
  "if-modified-since",
] as const;
const FORWARDED_304_RESPONSE_HEADERS = ["etag", "last-modified"] as const;
const FORWARDED_RESPONSE_HEADERS = [
  "content-type",
  "content-length",
  "content-range",
  "accept-ranges",
  "etag",
  "last-modified",
] as const;
/** A pull request embeds pictures and recordings. Anything else is not served from our origin. */
const MEDIA_CONTENT_TYPE_PATTERN = /^(?:image|video|audio)\/[\w!#$&^.+-]+$/i;
const XML_DOCUMENT_MIME_TYPE_PATTERN = /(?:\/xml(?:$|-)|\+xml$)/i;
// Any XML/SVG media type renders as a document: same policy the asset route gives workspace XML/SVG,
// so one embedded in a body cannot run script against this origin.
const SVG_CONTENT_SECURITY_POLICY = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

/**
 * The github.com credential, or null without one: a public asset still loads, and a private one
 * fails the way it does in a browser that is not signed in.
 */
const githubToken = GitHubCredentials.GitHubCredentials.pipe(
  Effect.flatMap((credentials) => credentials.get("github.com")),
  Effect.map((credential) => credential.token),
  Effect.orElseSucceed(() => null),
);

/**
 * Follows GitHub's redirect to the signed object itself, and never carries the credential off
 * GitHub: the object URL authorizes with its own signature, and the store it lives in has no
 * business seeing a token.
 */
const fetchFollowingRedirects = Effect.fn("GitHubMediaFetch.fetchFollowingRedirects")(function* (
  url: string,
  headers: Record<string, string>,
  token: Redacted.Redacted | null,
) {
  const httpClient = HttpClient.withScope(yield* HttpClient.HttpClient);
  let target = url;
  for (let hop = 0; ; hop += 1) {
    // The credential rides only on a request to GitHub itself. A redirect leads to a signed
    // object URL that authorizes on its own, and the store it lives in has no business seeing
    // a token — deciding that from the target, not from the hop count, is what makes it so.
    const authorization =
      token !== null && isCredentialedHost(target) ? `Bearer ${Redacted.value(token)}` : null;
    const response: HttpClientResponse.HttpClientResponse = yield* httpClient
      .execute(
        HttpClientRequest.get(target).pipe(
          HttpClientRequest.setHeaders({
            ...headers,
            // The bytes are streamed straight through, so never let an encoding layer in.
            "accept-encoding": "identity",
            ...(authorization === null ? {} : { authorization }),
          }),
        ),
      )
      .pipe(Effect.provideService(FetchHttpClient.RequestInit, MANUAL_REDIRECT));
    const location = response.headers.location;
    if (response.status === 304 || response.status < 300 || response.status >= 400) return response;
    // A chain this long is not GitHub answering with bytes, and its body is not the media.
    if (!location || hop >= MAX_REDIRECTS) return null;
    const next = URL.parse(location, target);
    if (!next || !isAllowedRedirectTarget(next)) return null;
    target = next.toString();
  }
});

/**
 * Serves media a pull request body points at on GitHub through the `gh` credential, which is the
 * only thing that distinguishes a readable private attachment from a 404.
 */
export const githubMediaResponse = Effect.fn("GitHubMediaFetch.githubMediaResponse")(function* (
  asset: { readonly url: string; readonly cwd: string; readonly expiresAt: number },
  requestHeaders: Record<string, string | undefined>,
) {
  // Both media hosts are served by github.com's account, which is the host `gh` stores it under.
  const token = yield* githubToken;
  const forwarded: Record<string, string> = {};
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = requestHeaders[name];
    if (value !== undefined) forwarded[name] = value;
  }
  // Upstream URLs can carry credentials in their query, including on redirects.
  const response = yield* fetchFollowingRedirects(asset.url, forwarded, token).pipe(
    Effect.withTracerEnabled(false),
  );
  // An upload GitHub hosts never changes under its URL, so the only thing a cached copy must
  // not outlive is the signed URL that granted it — which is the same bound the URL itself has.
  const remainingSeconds = Math.floor((asset.expiresAt - (yield* Clock.currentTimeMillis)) / 1000);
  const headers: Record<string, string> = {
    "cache-control":
      remainingSeconds > 0 ? `private, max-age=${remainingSeconds}` : "private, no-store",
    "x-content-type-options": "nosniff",
  };
  // A refusal can change on the next try, even while the same link is still good.
  const failure = (status: number) =>
    HttpServerResponse.empty({
      status,
      headers: { ...headers, "cache-control": "private, no-store" },
    });
  if (response === null) return failure(502);
  if (response.status === 304) {
    for (const name of FORWARDED_304_RESPONSE_HEADERS) {
      const value = response.headers[name];
      if (value !== undefined) headers[name] = value;
    }
    return HttpServerResponse.empty({ status: 304, headers });
  }
  // An upstream refusal is the client's answer, not this server's fault; only a broken hop is.
  // It carries none of the upstream entity headers: a `content-length` with no body behind it
  // holds the connection open until the browser gives up on it.
  if (response.status >= 400) {
    return failure(response.status >= 500 ? 502 : response.status);
  }
  // Only pictures and recordings leave this origin, and never on GitHub's word alone: the raw
  // host labels every committed binary `application/octet-stream`, so the name decides those.
  const upstreamType =
    response.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  const contentType = MEDIA_CONTENT_TYPE_PATTERN.test(upstreamType)
    ? upstreamType
    : Option.getOrElse(Mime.getType(githubMediaFileName(asset.url)), () => "").toLowerCase();
  if (!MEDIA_CONTENT_TYPE_PATTERN.test(contentType)) {
    return failure(415);
  }
  for (const name of FORWARDED_RESPONSE_HEADERS) {
    const value = response.headers[name];
    if (value !== undefined) headers[name] = value;
  }
  headers["content-type"] = contentType;
  if (XML_DOCUMENT_MIME_TYPE_PATTERN.test(contentType)) {
    headers["content-security-policy"] = SVG_CONTENT_SECURITY_POLICY;
  }
  return HttpServerResponse.stream(
    response.stream.pipe(Stream.mapError(() => new Error("GitHub media stream failed."))),
    { status: response.status, headers, contentType },
  );
});
