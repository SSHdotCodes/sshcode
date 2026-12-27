// @effect-diagnostics-next-line nodeBuiltinImport:off -- Names the class of a plain request.
import * as NodeHttp from "node:http";

import { hostPreviewMimeTypeFromExtension } from "@t3tools/shared/filePreview";
import { ROUTE_PREFIX as DEBUG_LOG_ROUTE_PREFIX } from "./debug/DebugLog.ts";
import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import * as Mime from "effect/http/Mime";
import {
  type AttachmentUploadStatus,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  EnvironmentHttpApi,
  FILE_SAVE_FAILURE_MESSAGES,
  FILE_SAVE_STATUS,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
} from "@t3tools/contracts";
import {
  computeDesktopBackendProof,
  DESKTOP_BACKEND_CHALLENGE_HEADER,
  DESKTOP_BACKEND_PROOF_HEADER,
  isValidDesktopBackendChallenge,
} from "@t3tools/shared/desktopBootstrapToken";
import { isDevProxiedPath } from "@t3tools/shared/devProxy";
import { injectMcpAppCookieBootstrap, injectMcpAppThemeBootstrap } from "@t3tools/shared/mcpApp";
import { redactHttpTelemetry } from "@t3tools/shared/httpObservability";
import { decodeOtlpTraceRecords } from "@t3tools/shared/observability";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { cast } from "effect/Function";
import {
  HttpClient,
  HttpClientResponse,
  HttpMiddleware,
  HttpRouter,
  HttpServerResponse,
  HttpServerRequest,
  HttpServerRespondable,
} from "effect/http";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { OtlpTracer, OtlpSerialization } from "effect/observability";

import * as CompressInOnePiece from "./compressInOnePiece.ts";
import * as ServerConfig from "./config.ts";
import {
  defineDispatch,
  registerRoute,
  ROUTE_ENTRIES,
  routeMiddleware,
  type RouteDispatch,
} from "./http/routeRegistry.ts";
import { isDirectNetworkRequest, isLoopbackHostname } from "./requestProvenance.ts";
import { ASSET_ROUTE_PREFIX, readMcpAppHtml, resolveAsset } from "./assets/AssetAccess.ts";
import { fileSaveRevision, type FileToSave, streamFileToSave } from "./assets/FileSave.ts";
import { githubMediaResponse } from "./assets/GitHubMediaFetch.ts";
import {
  statFilePath,
  statMediaFile,
  streamMediaFile,
  type OpenMediaFile,
} from "./assets/MediaFile.ts";
import {
  ATTACHMENT_UPLOAD_ROUTE_PREFIX,
  attachmentUploadReceivedBytes,
  storeAttachmentUpload,
  validateAttachmentUploadToken,
} from "./assets/AttachmentUpload.ts";
import * as BrowserTraceCollector from "./observability/BrowserTraceCollector.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as E2eRequestSession from "./auth/E2eRequestSession.ts";
import * as SessionStore from "./auth/SessionStore.ts";
import { ownerKeyRemoved } from "./auth/TrustedOwnerKeys.ts";
import * as E2eRequire from "./e2e/E2eRequire.ts";
import { traceRelayRequest } from "./cloud/traceRelayRequest.ts";
import {
  annotateEnvironmentRequest,
  failEnvironmentScopeRequired,
  failEnvironmentAuthInvalid,
  failEnvironmentInternal,
} from "./auth/http.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import { WEBHOOK_ROUTE_PREFIX } from "./scheduledTasks/ScheduledTaskService.ts";
import {
  appBrowserOrigins,
  browserApiCorsAllowedHeaders,
  browserApiCorsAllowedMethods,
  browserApiCorsExposedHeaders,
  MCP_HTTP_PATH,
  MCP_OAUTH_PATH_PREFIX,
  MCP_RELAY_PATH_PREFIX,
} from "./httpCors.ts";
import {
  fileChangeEtag,
  matchesConditionalHeaders,
  matchesIfNoneMatch,
  sha256EtagToken,
  weakFileEtag,
} from "./httpConditional.ts";
import { allowLongUpload } from "./httpResponseErrorGuard.ts";
import { routedPath } from "./auth/mcpOAuthHttp.ts";

const OTLP_TRACES_PROXY_PATH = "/api/observability/v1/traces";
const SVG_CONTENT_SECURITY_POLICY = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
// HTML previews are agent output, not the app. The sandbox gives the document an
// opaque origin: scripts run, but same-origin cookies, storage, and API calls are
// out of reach. Relative sibling assets still load through their signed URLs.
// No modals: agent HTML can open without a click (inline renders, and mobile
// loads it as the top document), and must not raise blocking dialogs. Downloads
// stay allowed so download links and buttons in the page work.
const HTML_CONTENT_SECURITY_POLICY =
  "sandbox allow-scripts allow-forms allow-popups allow-downloads";
const WORKSPACE_HTML_CONTENT_SECURITY_POLICY =
  "sandbox allow-forms allow-popups allow-downloads; script-src 'none'";

const XML_DOCUMENT_MIME_TYPE_PATTERN = /(?:\/xml(?:$|-)|\+xml$)/i;
// Proxies may strip disposition; force document-capable downloads to octet-stream.
const DOWNLOAD_MIME_TYPE_PATTERN = /^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/;
const isSafeDownloadMimeType = (mimeType: string): boolean =>
  DOWNLOAD_MIME_TYPE_PATTERN.test(mimeType) &&
  !/^text\/html$/i.test(mimeType.trim()) &&
  !XML_DOCUMENT_MIME_TYPE_PATTERN.test(mimeType.trim());

// The served type and its sandbox policy come from this one answer, so they cannot disagree.
const inlineAssetMimeType = (filePath: string, claimed: string | undefined): string => {
  const claimedType = claimed?.split(";", 1)[0]?.trim().toLowerCase();
  if (claimedType !== undefined && DOWNLOAD_MIME_TYPE_PATTERN.test(claimedType)) return claimedType;
  return (
    hostPreviewMimeTypeFromExtension(/\.[^./\\]+$/.exec(filePath)?.[0] ?? "") ??
    Option.getOrElse(Mime.getType(filePath), () => "application/octet-stream")
  );
};

/** RFC 6266 disposition with an ASCII fallback name plus a UTF-8 `filename*`. */
export function downloadContentDisposition(fileName?: string): string {
  if (fileName === undefined) {
    return "attachment";
  }
  // toWellFormed: encodeURIComponent throws URIError on unpaired surrogates.
  const sanitized = fileName.toWellFormed().replace(/[\p{Cc}"\\]/gu, "_");
  const asciiFallback = sanitized.replace(/[^\u0020-\u007e]/g, "_");
  const needsExtended = asciiFallback !== sanitized;
  const extendedName = encodeURIComponent(sanitized).replace(
    /['()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${asciiFallback}"${
    needsExtended ? `; filename*=UTF-8''${extendedName}` : ""
  }`;
}

export function assetResponseHeaders(
  filePath: string,
  options?: {
    readonly download?: boolean;
    readonly fileName?: string;
    readonly mimeType?: string;
    readonly workspaceHtmlScriptsAllowed?: boolean;
  },
): Record<string, string> {
  const base = { "Cache-Control": "private, max-age=3600", "X-Content-Type-Options": "nosniff" };
  if (options?.download) {
    return {
      ...base,
      "Content-Disposition": downloadContentDisposition(options.fileName),
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Content-Type":
        options.mimeType !== undefined && isSafeDownloadMimeType(options.mimeType)
          ? options.mimeType
          : "application/octet-stream",
    };
  }
  const mimeType = inlineAssetMimeType(filePath, options?.mimeType);
  if (mimeType === "text/html") {
    return {
      ...base,
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy":
        options?.workspaceHtmlScriptsAllowed === false
          ? WORKSPACE_HTML_CONTENT_SECURITY_POLICY
          : HTML_CONTENT_SECURITY_POLICY,
    };
  }
  return {
    ...base,
    "Content-Type": mimeType,
    // XML types render as documents, so they get the same policy as SVG.
    ...(XML_DOCUMENT_MIME_TYPE_PATTERN.test(mimeType)
      ? { "Content-Security-Policy": SVG_CONTENT_SECURITY_POLICY }
      : {}),
  };
}

/** A single byte range for native media readers; unsupported range syntax uses the full file. */
function assetByteRange(header: string, size: bigint) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match || (!match[1] && !match[2])) return null;
  const first = match[1] ? BigInt(match[1]) : null;
  const last = match[2] ? BigInt(match[2]) : null;
  if (first !== null && last !== null && last < first) return null;
  if (size === 0n || (first !== null && first >= size) || (first === null && last === 0n)) {
    return { _tag: "Unsatisfiable" as const };
  }
  const start = first ?? (last! >= size ? 0n : size - last!);
  const end = first === null || last === null || last >= size ? size - 1n : last;
  if (!Number.isSafeInteger(Number(start)) || !Number.isSafeInteger(Number(end))) {
    return { _tag: "Unsatisfiable" as const };
  }
  return {
    _tag: "Range" as const,
    offset: start,
    bytesToRead: end - start + 1n,
    contentRange: `bytes ${start}-${end}/${size}`,
  };
}

const bytesOrHeadResponse = (
  body: Uint8Array,
  headers: Record<string, string>,
  method: "GET" | "HEAD",
  contentType?: string,
) =>
  method === "HEAD"
    ? HttpServerResponse.stream(Stream.empty, {
        status: 200,
        headers,
        contentLength: body.byteLength,
        ...(contentType !== undefined ? { contentType } : {}),
      })
    : HttpServerResponse.uint8Array(body, {
        headers,
        ...(contentType !== undefined ? { contentType } : {}),
      });

export const assetFileResponse = Effect.fn("assetFileResponse")(function* (
  asset: {
    readonly path: string;
    readonly download?: boolean;
    readonly fileName?: string;
    readonly mimeType?: string;
    readonly file?: OpenMediaFile;
    readonly renderIntent?: "mcp-app";
    readonly workspaceHtmlScriptsAllowed?: boolean;
  },
  rangeHeader?: string,
  ifRangeHeader?: string,
  method: "GET" | "HEAD" = "GET",
  conditionalHeaders?: {
    readonly ifNoneMatch?: string | undefined;
    readonly ifModifiedSince?: string | undefined;
  },
  /** Runs when the file got shorter on the way, since the promised length can't be kept then. */
  onBroken: Effect.Effect<void> = Effect.void,
) {
  const headers = assetResponseHeaders(asset.path, asset);
  if (
    asset.renderIntent === "mcp-app" &&
    !asset.download &&
    headers["Content-Type"] === "text/html; charset=utf-8"
  ) {
    const bytes = yield* readMcpAppHtml(asset.path);
    if (bytes === null) {
      return HttpServerResponse.text("MCP app is too large to preview.", { status: 413 });
    }
    const body = new TextEncoder().encode(
      injectMcpAppCookieBootstrap(injectMcpAppThemeBootstrap(new TextDecoder().decode(bytes))),
    );
    return bytesOrHeadResponse(body, headers, method);
  }
  const mediaFile = asset.file;
  const mediaInfo = mediaFile ? yield* statMediaFile(asset.path, mediaFile) : undefined;
  const isMedia = /^(?:audio|video)\//i.test(asset.mimeType ?? "");
  if (isMedia) {
    // Host media can change in place. Do not invite conditional range requests
    // with validators that cannot establish byte-for-byte identity. Attachment media
    // carries no `file`, and must not outlive the signed URL that granted it either.
    headers["Cache-Control"] = "private, no-store";
  }
  if (!isMedia) {
    // Workspace previews change in place, so the validator carries the change time.
    const info = mediaInfo ?? (yield* statFilePath(asset.path));
    headers["Last-Modified"] = info.mtime.toUTCString();
    headers.ETag = fileChangeEtag(info);
    // Same-second overwrites share HTTP-date precision; only revalidate signed files with ETag.
    if (matchesIfNoneMatch(conditionalHeaders?.ifNoneMatch, headers.ETag)) {
      return HttpServerResponse.empty({
        status: 304,
        headers: { ...headers, Vary: "Accept-Encoding" },
      });
    }
  }
  let status = 200;
  let offset = 0n;
  let bytesToRead: bigint | undefined;
  if (isMedia) {
    headers["Accept-Ranges"] = "bytes";
    // If-Range requires a matching validator. A full response is safe when we cannot validate it.
    if (method === "GET" && rangeHeader && ifRangeHeader === undefined) {
      const fs = yield* FileSystem.FileSystem;
      const info = mediaInfo ?? (yield* fs.stat(asset.path));
      const range = assetByteRange(rangeHeader, info.size);
      if (range?._tag === "Unsatisfiable") {
        return HttpServerResponse.empty({
          status: 416,
          headers: { ...headers, "Content-Range": `bytes */${info.size}` },
        });
      }
      if (range?._tag === "Range") {
        status = 206;
        offset = range.offset;
        bytesToRead = range.bytesToRead;
        headers["Content-Range"] = range.contentRange;
      }
    }
  }
  if (mediaFile && mediaInfo) {
    const size = bytesToRead ?? mediaInfo.size;
    headers["Content-Length"] = String(size);
    if (method === "HEAD" || size === 0n) {
      return HttpServerResponse.stream(Stream.empty, { status, headers });
    }
    const body = streamMediaFile(mediaFile, offset, size);
    if (!body) {
      return HttpServerResponse.text("File is too large to preview.", { status: 413 });
    }
    return HttpServerResponse.stream(body.pipe(Stream.tapError(() => onBroken)), {
      status,
      headers,
    });
  }
  const response = yield* HttpServerResponse.file(asset.path, {
    status,
    offset,
    bytesToRead,
    headers,
  });
  if (isMedia || headers.ETag === undefined) {
    return response.pipe(
      HttpServerResponse.removeHeader("etag"),
      HttpServerResponse.removeHeader("last-modified"),
    );
  }
  return HttpServerResponse.setHeader(response, "etag", headers.ETag);
});

/**
 * A file handed out to be saved: always a download of plain bytes, never a page or a picture of
 * the app's own address. A `Range` continues a download that broke off. `onBroken` runs when the
 * file changed on the way, since the promised length can't be kept then.
 */
export const fileSaveResponse = Effect.fn("fileSaveResponse")(function* (
  asset: FileToSave,
  request: {
    readonly method: "GET" | "HEAD";
    readonly range?: string | undefined;
    readonly reusePieces: boolean;
  },
  onBroken: Effect.Effect<void> = Effect.void,
  invalidated?: Effect.Effect<void>,
) {
  const headers: Record<string, string> = {
    ...assetResponseHeaders(asset.path, { download: true, fileName: asset.fileName }),
    "Cache-Control": "private, no-store, no-transform",
  };
  if (typeof asset.file === "string") {
    return HttpServerResponse.text(FILE_SAVE_FAILURE_MESSAGES[asset.file], {
      status: FILE_SAVE_STATUS[asset.file],
      headers: { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" },
    });
  }
  const info = yield* statMediaFile(asset.path, asset.file);
  headers["Accept-Ranges"] = "bytes";
  const size = Number(info.size);
  // Only "from here to the end" is asked for, by a download that goes on.
  const from =
    request.method === "GET"
      ? /^bytes=(\d{1,15})-$/.exec(request.range?.trim() ?? "")?.[1]
      : undefined;
  if (
    from !== undefined &&
    asset.fileRevision !== undefined &&
    fileSaveRevision(info) !== asset.fileRevision
  ) {
    return HttpServerResponse.text(FILE_SAVE_FAILURE_MESSAGES.changed, {
      status: FILE_SAVE_STATUS.changed,
      headers: { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" },
    });
  }
  const offset = Number(from ?? 0);
  if (from !== undefined && offset >= size) {
    return HttpServerResponse.empty({
      status: 416,
      headers: { ...headers, "Content-Range": `bytes */${size}` },
    });
  }
  if (from !== undefined) headers["Content-Range"] = `bytes ${offset}-${size - 1}/${size}`;
  headers["Content-Length"] = String(size - offset);
  const rawBody =
    request.method === "HEAD"
      ? Stream.empty
      : streamFileToSave(asset.path, asset.file, info, offset, request.reusePieces).pipe(
          Stream.tapError(() => onBroken),
        );
  const body =
    request.method === "HEAD" || invalidated === undefined
      ? rawBody
      : rawBody.pipe(Stream.interruptWhen(invalidated.pipe(Effect.tap(() => onBroken))));
  return HttpServerResponse.stream(body, { status: from === undefined ? 200 : 206, headers });
});

/**
 * Ends the connection of a response that can't be finished. Its promised length would otherwise
 * keep the other side waiting for bytes that never come. Inside the encrypted connection the
 * stream is reset by its own writer.
 */
const breakConnection = (request: HttpServerRequest.HttpServerRequest) =>
  Effect.sync(() => {
    const { source } = request;
    if (source instanceof NodeHttp.IncomingMessage) source.socket.destroy();
  });

export const layerHttpCompression = routeMiddleware(
  "httpCompression",
  HttpRouter.middleware(
    CompressInOnePiece.compression({
      algorithms: ["zstd", "br", "gzip", "deflate"],
      levels: { zstd: 5, br: 5, gzip: 6 },
      minSize: 512,
    }),
    {
      global: true,
    },
  ),
);

export const layerBrowserApiCors = routeMiddleware(
  "browserApiCors",
  Layer.unwrap(
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const devOrigin = config.devUrl?.origin;
      const appOrigins = appBrowserOrigins(config);
      // Dev uses credentialed requests from Vite or the Electron custom origin, so both must be
      // explicit. Packaged desktop omits credentials and uses Effect's default wildcard origin.
      //
      // T3CODE_DEV_ALLOWED_ORIGINS covers dev servers reached from a second
      // origin — a tailnet name, a LAN IP, a phone. Browser dev normally proxies
      // through Vite and is same-origin (no preflight at all), so this is a
      // safety net for the desktop renderer and any direct-to-backend caller.
      const corsOptions = {
        allowedMethods: browserApiCorsAllowedMethods,
        allowedHeaders: browserApiCorsAllowedHeaders,
        exposedHeaders: browserApiCorsExposedHeaders,
        maxAge: 600,
        ...(devOrigin ? { credentials: true } : {}),
      };
      const cors = HttpMiddleware.cors({
        ...corsOptions,
        ...(devOrigin ? { allowedOrigins: [...appOrigins] } : {}),
      });
      // Outside apps call MCP OAuth from their own processes, and the approval page is
      // the server's own, so no other site may read these answers.
      const mcpOAuthCors = HttpMiddleware.cors({
        ...corsOptions,
        allowedOrigins: (origin) => appOrigins.has(origin),
      });
      return HttpRouter.middleware(
        (app) =>
          Effect.gen(function* () {
            const request = yield* HttpServerRequest.HttpServerRequest;
            const path = routedPath(request.url);
            // Token-only capture accepts browser posts without the app's credentials, and MCP
            // refuses every browser Origin itself.
            if (
              path.startsWith(`${DEBUG_LOG_ROUTE_PREFIX}/`) ||
              path === MCP_HTTP_PATH ||
              path.startsWith(MCP_RELAY_PATH_PREFIX)
            ) {
              return yield* app;
            }
            return yield* path.startsWith(MCP_OAUTH_PATH_PREFIX) ? mcpOAuthCors(app) : cors(app);
          }),
        { global: true },
      );
    }),
  ),
);

export function resolveDevRedirectUrl(devUrl: URL, requestUrl: URL): string {
  const redirectUrl = new URL(devUrl.toString());
  redirectUrl.pathname = requestUrl.pathname;
  redirectUrl.search = requestUrl.search;
  redirectUrl.hash = requestUrl.hash;
  return redirectUrl.toString();
}

const authenticateRawRouteWithScope = (
  scope: typeof AuthOrchestrationReadScope | typeof AuthOrchestrationOperateScope,
) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
    const session = yield* serverAuth.authenticateHttpRequest(request).pipe(
      Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
        failEnvironmentAuthInvalid(
          EnvironmentAuth.serverAuthCredentialReason(error),
          EnvironmentAuth.serverAuthDpopFailureReason(error),
        ),
      ),
      Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
        failEnvironmentInternal("internal_error", error),
      ),
    );
    if (!session.scopes.includes(scope)) {
      return yield* failEnvironmentScopeRequired(scope);
    }
  });

/** Computes the desktop backend proof header when both the bootstrap secret and a valid challenge are present. */
export function desktopBackendProofHeader(
  desktopBootstrapSecret: string | undefined,
  challengeHeader: unknown,
): Record<string, string> | undefined {
  if (
    desktopBootstrapSecret === undefined ||
    typeof challengeHeader !== "string" ||
    !isValidDesktopBackendChallenge(challengeHeader)
  ) {
    return undefined;
  }
  return {
    [DESKTOP_BACKEND_PROOF_HEADER]: computeDesktopBackendProof(
      desktopBootstrapSecret,
      challengeHeader,
    ),
  };
}

export const layerServerEnvironmentHttpApi = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "metadata",
  Effect.fnUntraced(function* (handlers) {
    const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
    const serverConfig = yield* ServerConfig.ServerConfig;
    // Read once, as the socket route is mounted once: the two must agree until a restart.
    const withSessionCapability = yield* E2eRequire.sessionCapability;
    return handlers.handle(
      "descriptor",
      Effect.fn("environment.metadata.descriptor")(function* (args) {
        yield* annotateEnvironmentRequest(args.endpoint.name);
        const request = yield* HttpServerRequest.HttpServerRequest;
        const proofHeaders = desktopBackendProofHeader(
          serverConfig.desktopBootstrapSecret,
          request.headers[DESKTOP_BACKEND_CHALLENGE_HEADER],
        );
        if (proofHeaders !== undefined) {
          yield* HttpEffect.appendPreResponseHandler((_request, response) =>
            Effect.succeed(HttpServerResponse.setHeaders(response, proofHeaders)),
          );
        }
        return withSessionCapability(yield* serverEnvironment.getDescriptor);
      }, traceRelayRequest),
    );
  }),
);

class DecodeOtlpTraceRecordsError extends Data.TaggedError("DecodeOtlpTraceRecordsError")<{
  readonly cause: unknown;
}> {}

// Renderers export up to once a second while they have spans buffered, so
// tracing this proxy would add more server spans than it forwards.
// withTracerEnabled(false) drops the handler's spans, including the forward.
// untracedRequestsLayer drops the HTTP server span.
export const layerOtlpTracesProxyRoute = registerRoute(
  "otlpTraces",
  "POST",
  OTLP_TRACES_PROXY_PATH,
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
    const request = yield* HttpServerRequest.HttpServerRequest;
    const config = yield* ServerConfig.ServerConfig;
    const otlpTracesUrl = config.otlpTracesUrl;
    const otlpHeaders = config.otlpTracesExport.headers;
    const browserTraceCollector = yield* BrowserTraceCollector.BrowserTraceCollector;
    const httpClient = yield* HttpClient.HttpClient;
    const serialization = yield* OtlpSerialization.OtlpSerialization;
    const bodyJson = cast<unknown, OtlpTracer.TraceData>(redactHttpTelemetry(yield* request.json));

    yield* Effect.try({
      try: () => decodeOtlpTraceRecords(bodyJson),
      catch: (cause) => new DecodeOtlpTraceRecordsError({ cause }),
    }).pipe(
      Effect.flatMap((records) => browserTraceCollector.record(records)),
      Effect.catch((cause) => Effect.logWarning("Failed to decode browser OTLP traces", { cause })),
    );

    if (otlpTracesUrl === undefined) {
      return HttpServerResponse.empty({ status: 204 });
    }

    return yield* httpClient
      .post(otlpTracesUrl, {
        body: serialization.traces(bodyJson),
        headers: otlpHeaders,
      })
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.as(HttpServerResponse.empty({ status: 204 })),
        Effect.tapError((cause) =>
          Effect.logWarning("Failed to export browser OTLP traces", {
            cause,
            otlpTracesUrl,
          }),
        ),
        Effect.orElseSucceed(() =>
          HttpServerResponse.text("Trace export failed.", { status: 502 }),
        ),
      );
  }).pipe(
    Effect.catchTags({
      EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
      EnvironmentInternalError: HttpServerRespondable.toResponse,
      EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
    }),
    Effect.withTracerEnabled(false),
  ),
);

const requestPath = (request: HttpServerRequest.HttpServerRequest) => {
  const queryIndex = request.url.indexOf("?");
  return queryIndex === -1 ? request.url : request.url.slice(0, queryIndex);
};

const isSignedUrlRequest = (path: string) =>
  path.startsWith(`${ASSET_ROUTE_PREFIX}/`) ||
  path.startsWith(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`) ||
  path.startsWith(`${WEBHOOK_ROUTE_PREFIX}/`) ||
  path.startsWith(`${DEBUG_LOG_ROUTE_PREFIX}/`);

// Signed URLs carry credentials in the path. Exclude them from HTTP spans and access logs.
const layerUntracedRequests = Layer.succeed(HttpMiddleware.TracerDisabledWhen)((request) => {
  const path = requestPath(request);
  return path === OTLP_TRACES_PROXY_PATH || isSignedUrlRequest(path);
});

export const layerUnloggedSignedRequests = routeMiddleware(
  "unloggedSignedRequests",
  HttpRouter.middleware(
    (httpEffect) =>
      Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) =>
        isSignedUrlRequest(requestPath(request))
          ? HttpMiddleware.withLoggerDisabled(httpEffect)
          : httpEffect,
      ),
    { global: true },
  ),
);

export const withUntracedRequests = Layer.provide(layerUntracedRequests);

// The asset path contains the signed claims and stays out of request logs.
export const layerAssetRoute = registerRoute(
  "assets",
  "GET",
  `${ASSET_ROUTE_PREFIX}/*`,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = HttpServerRequest.toURL(request);
    if (Option.isNone(url)) {
      return HttpServerResponse.text("Bad Request", { status: 400 });
    }

    const suffix = url.value.pathname.slice(`${ASSET_ROUTE_PREFIX}/`.length);
    const separatorIndex = suffix.indexOf("/");
    if (separatorIndex <= 0) {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }

    const asset = yield* resolveAsset(
      suffix.slice(0, separatorIndex),
      suffix.slice(separatorIndex + 1),
    );
    if (!asset) {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }
    if (asset.kind === "bytes") {
      const etag = `W/"b-${sha256EtagToken(asset.bytes)}"`;
      const headers = {
        "cache-control": "private, max-age=3600",
        "x-content-type-options": "nosniff",
        etag,
      };
      if (matchesIfNoneMatch(request.headers["if-none-match"], etag)) {
        return HttpServerResponse.empty({
          status: 304,
          headers: { ...headers, vary: "Accept-Encoding" },
        });
      }
      return bytesOrHeadResponse(
        asset.bytes,
        headers,
        request.method === "HEAD" ? "HEAD" : "GET",
        asset.mimeType,
      );
    }
    if (asset.kind === "github-media") {
      return yield* githubMediaResponse(asset, request.headers).pipe(
        Effect.tapError(({ reason }) =>
          Effect.logWarning("Failed to fetch GitHub media.", {
            host: new URL(asset.url).hostname,
            reason: reason._tag,
          }),
        ),
        Effect.orElseSucceed(() =>
          HttpServerResponse.empty({
            status: 502,
            headers: { "cache-control": "private, no-store", "x-content-type-options": "nosniff" },
          }),
        ),
      );
    }
    if (asset.kind === "file-save") {
      const inside = yield* E2eRequestSession.isInside;
      const sessions = Option.getOrUndefined(
        yield* Effect.serviceOption(SessionStore.SessionStore),
      );
      const waiters: Array<Effect.Effect<void>> = [];
      if (!inside && sessions !== undefined && asset.sessionId !== undefined) {
        waiters.push(
          sessions
            .awaitInvalidation(AuthSessionId.make(asset.sessionId), asset.trustedOwnerKey)
            .pipe(Effect.orElseSucceed(() => undefined)),
        );
      }
      if (!inside && asset.trustedOwnerKey !== undefined) {
        waiters.push(ownerKeyRemoved(asset.trustedOwnerKey));
      }
      const invalidated =
        waiters.length === 0
          ? undefined
          : waiters.length === 1
            ? waiters[0]
            : Effect.raceAll(waiters);
      return yield* fileSaveResponse(
        asset,
        {
          method: request.method === "HEAD" ? "HEAD" : "GET",
          range: request.headers.range,
          // Only the encrypted stream copies each chunk synchronously before pulling the next;
          // Node HTTP and stream combinators can hold a chunk past the next pull.
          reusePieces: inside,
        },
        breakConnection(request),
        invalidated,
      ).pipe(
        Effect.orElseSucceed(() =>
          HttpServerResponse.text(FILE_SAVE_FAILURE_MESSAGES.unreadable, {
            status: FILE_SAVE_STATUS.unreadable,
          }),
        ),
      );
    }
    return yield* assetFileResponse(
      asset,
      request.method === "GET" ? request.headers.range : undefined,
      request.headers["if-range"],
      request.method === "HEAD" ? "HEAD" : "GET",
      {
        ifNoneMatch: request.headers["if-none-match"],
        ifModifiedSince: request.headers["if-modified-since"],
      },
      breakConnection(request),
    ).pipe(
      Effect.orElseSucceed(() => HttpServerResponse.text("Internal Server Error", { status: 500 })),
    );
  }).pipe(HttpMiddleware.withLoggerDisabled),
);

/** The signed upload a request names, or the response that refuses it. */
const requestedAttachmentUpload = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = HttpServerRequest.toURL(request);
  if (Option.isNone(url)) return HttpServerResponse.text("Bad Request", { status: 400 });
  const token = url.value.pathname.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length);
  const claims = token ? yield* validateAttachmentUploadToken(token) : null;
  if (!claims) return HttpServerResponse.text("Not Found", { status: 404 });
  return { claims, offset: url.value.searchParams.get("offset") };
});

/** Tells a client whose upload broke off how many bytes to skip when it sends the rest. */
export const layerAttachmentUploadStatusRoute = registerRoute(
  "attachmentUploadStatus",
  "GET",
  `${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/*`,
  Effect.gen(function* () {
    const upload = yield* requestedAttachmentUpload;
    if (HttpServerResponse.isHttpServerResponse(upload)) return upload;
    return HttpServerResponse.jsonUnsafe(
      {
        receivedBytes: yield* attachmentUploadReceivedBytes(upload.claims),
      } satisfies AttachmentUploadStatus,
      { headers: { "cache-control": "no-store" } },
    );
  }),
);

export const layerAttachmentUploadRoute = registerRoute(
  "attachmentUpload",
  "POST",
  `${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/*`,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const upload = yield* requestedAttachmentUpload;
    if (HttpServerResponse.isHttpServerResponse(upload)) return upload;
    const { claims } = upload;
    const offset = upload.offset === null ? undefined : Number(upload.offset);
    if (
      offset !== undefined &&
      (!/^\d{1,15}$/.test(upload.offset!) || offset >= claims.sizeBytes)
    ) {
      return HttpServerResponse.text("The offset is outside the upload.", { status: 400 });
    }

    const contentLengthHeader = request.headers["content-length"];
    if (
      contentLengthHeader !== undefined &&
      (!/^\d{1,15}$/.test(contentLengthHeader) ||
        Number(contentLengthHeader) !== claims.sizeBytes - (offset ?? 0))
    ) {
      return HttpServerResponse.text("Content-Length must match the upload size.", {
        status: 400,
      });
    }

    const large = claims.sizeBytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES;
    const encrypted = yield* E2eRequestSession.isInside;
    // A tunnel limits one plain request's body. An encrypted session sends small records instead.
    if (large && !encrypted && !isDirectNetworkRequest(request)) {
      return HttpServerResponse.text("This connection accepts files up to 50 MB.", {
        status: 413,
      });
    }

    // The store reads the body only after it accepts the upload, so a refused upload is not read
    // and keeps its time limit. The request stream stays in the route scope until the response
    // is sent.
    const scope = yield* Effect.scope;
    const stored = yield* storeAttachmentUpload(
      claims,
      Stream.fromPull(
        Effect.suspend(() => {
          if (large && !encrypted) {
            allowLongUpload(NodeHttpServerRequest.toIncomingMessage(request));
          }
          return Stream.toPull(request.stream);
        }).pipe(Effect.provideService(Scope.Scope, scope)),
      ),
      offset,
    );
    return stored.ok
      ? HttpServerResponse.empty({ status: 204 })
      : HttpServerResponse.text(stored.detail, { status: stored.status });
  }),
);

const decodeBuildManifest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        file: Schema.String,
        css: Schema.optional(Schema.Array(Schema.String)),
        assets: Schema.optional(Schema.Array(Schema.String)),
      }),
    ),
  ),
);

const loadImmutableBuildAssets = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const staticDir =
    config.staticDir ?? (config.devUrl ? yield* ServerConfig.resolveStaticDir() : undefined);
  if (!staticDir) return new Set<string>();
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fileSystem.readFileString(path.join(staticDir, ".vite", "manifest.json")).pipe(
    Effect.flatMap(decodeBuildManifest),
    Effect.map(
      (manifest) =>
        new Set(
          Object.values(manifest).flatMap((entry) => [
            entry.file,
            ...(entry.css ?? []),
            ...(entry.assets ?? []),
          ]),
        ),
    ),
    Effect.orElseSucceed(() => new Set<string>()),
  );
});

const openStaticFile = Effect.fn("openStaticFile")(function* (filePath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  // Reject directories and special files before opening. Response metadata comes from the handle.
  const pathInfo = yield* fileSystem.stat(filePath).pipe(Effect.orElseSucceed(() => null));
  if (pathInfo?.type !== "File") return null;
  const file = yield* fileSystem.open(filePath, { flag: "r" });
  const info = yield* file.stat;
  return info.type === "File" ? { file, info } : null;
});

const streamStaticFile = (file: FileSystem.File, size: bigint) =>
  Stream.unfold(
    0n,
    Effect.fnUntraced(function* (offset: bigint) {
      if (offset >= size) return;
      const remaining = size - offset;
      const bytes = yield* file.readAlloc(Number(remaining < 65_536n ? remaining : 65_536n));
      if (Option.isNone(bytes)) return;
      return [bytes.value, offset + BigInt(bytes.value.byteLength)] as const;
    }),
  );

const RESERVED_FIRST_SEGMENTS = new Set(
  ROUTE_ENTRIES.find((entry) => entry.id === "web.static")?.excludeFirstSegments,
);

/**
 * The static handler's dispatch, which the handler branches on and the route
 * guard reads: the dev server's own paths (404), the dev redirect, or a file.
 */
export const dispatchStaticAndDev = (url: URL, devUrl: URL | undefined) => {
  if (devUrl && isDevProxiedPath(url.pathname)) return { branch: "dev-proxied" } as const;
  if (devUrl && isLoopbackHostname(url.hostname))
    return { branch: "dev-redirect", devUrl } as const;
  return { branch: "file" } as const;
};

/**
 * The page a static answer belongs to, for the route guard only; it does not
 * change what is served. It reads the path as the router does (`routedPath`:
 * decoded, lowercased, slashes collapsed, `;...` dropped). The handler serves
 * the app shell for `//connect-agent` and `/%63onnect-agent`, and the client
 * router shows the approval page there, so both are labelled that page;
 * `//api/x` is a reserved prefix no route served.
 */
export const staticEntry = (requestUrl: string) => {
  const path = routedPath(requestUrl);
  if (RESERVED_FIRST_SEGMENTS.has(path.split("/", 2)[1] ?? "")) return "web.reservedFallback";
  return path === "/connect-agent" ? "web.connectAgent" : "web.static";
};

defineDispatch("staticAndDev", (request) =>
  Effect.map(Effect.serviceOption(ServerConfig.ServerConfig), (config): RouteDispatch => {
    const url = HttpServerRequest.toURL(request);
    const devUrl = Option.isSome(config) ? config.value.devUrl : undefined;
    return Option.isNone(url) || dispatchStaticAndDev(url.value, devUrl).branch === "dev-proxied"
      ? { entry: null }
      : { entry: staticEntry(request.url) };
  }),
);

const handleStaticAndDevRequest = Effect.fn("handleStaticAndDevRequest")(
  function* (immutableBuildAssets: ReadonlySet<string>) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = HttpServerRequest.toURL(request);

    if (Option.isNone(url)) {
      return HttpServerResponse.text("Bad Request", { status: 400 });
    }

    const config = yield* ServerConfig.ServerConfig;
    const dispatch = dispatchStaticAndDev(url.value, config.devUrl);
    if (dispatch.branch === "dev-proxied") {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }

    if (dispatch.branch === "dev-redirect") {
      return HttpServerResponse.redirect(resolveDevRedirectUrl(dispatch.devUrl, url.value), {
        status: 302,
      });
    }

    const staticDir =
      config.staticDir ?? (config.devUrl ? yield* ServerConfig.resolveStaticDir() : undefined);
    if (!staticDir) {
      return HttpServerResponse.text("No static directory configured and no dev URL set.", {
        status: 503,
      });
    }

    const path = yield* Path.Path;
    const staticRoot = path.resolve(staticDir);
    const staticRequestPath = url.value.pathname === "/" ? "/index.html" : url.value.pathname;
    const rawStaticRelativePath = staticRequestPath.replace(/^[/\\]+/, "");
    const hasRawLeadingParentSegment = rawStaticRelativePath.startsWith("..");
    const staticRelativePath = path.normalize(rawStaticRelativePath).replace(/^[/\\]+/, "");
    const hasPathTraversalSegment = staticRelativePath.startsWith("..");
    if (
      staticRelativePath.length === 0 ||
      hasRawLeadingParentSegment ||
      hasPathTraversalSegment ||
      staticRelativePath.includes("\0")
    ) {
      return HttpServerResponse.text("Invalid static file path", { status: 400 });
    }

    const isWithinStaticRoot = (candidate: string) =>
      candidate === staticRoot ||
      candidate.startsWith(staticRoot.endsWith(path.sep) ? staticRoot : `${staticRoot}${path.sep}`);

    let filePath = path.resolve(staticRoot, staticRelativePath);
    if (!isWithinStaticRoot(filePath)) {
      return HttpServerResponse.text("Invalid static file path", { status: 400 });
    }

    const ext = path.extname(filePath);
    if (!ext) {
      filePath = path.resolve(filePath, "index.html");
      if (!isWithinStaticRoot(filePath)) {
        return HttpServerResponse.text("Invalid static file path", { status: 400 });
      }
    }

    let opened = yield* openStaticFile(filePath);
    if (!opened) {
      filePath = path.resolve(staticRoot, "index.html");
      opened = yield* openStaticFile(filePath);
      if (!opened) {
        return HttpServerResponse.text("Not Found", { status: 404 });
      }
    }
    const fileInfo = opened.info;
    const mimeType = Option.getOrElse(Mime.getType(filePath), () => "application/octet-stream");
    const isHtml = mimeType === "text/html";

    // A hash-like name is not enough: custom static files can use the same naming pattern.
    const relativePath = path.relative(staticRoot, filePath).replaceAll("\\", "/");
    const immutable =
      !isHtml &&
      /^assets\/.+-[\w-]{8}\.[^/]+$/.test(relativePath) &&
      immutableBuildAssets.has(relativePath);
    const headers: Record<string, string> = {
      "Cache-Control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
      // The app's pages approve agents and pair devices with the owner's cookie,
      // so no other site may frame them or retain an opener handle to them;
      // allow-popups keeps same-origin chat pop-outs and OAuth sign-in popups working.
      ...(isHtml
        ? {
            "Content-Security-Policy": "frame-ancestors 'none'",
            "X-Frame-Options": "DENY",
            "Cross-Origin-Opener-Policy": "same-origin-allow-popups",
          }
        : {}),
    };
    // Deployments can preserve HTML size and mtime while changing its bundle URLs.
    const modifiedAt = isHtml ? undefined : Option.getOrUndefined(fileInfo.mtime);
    const etag = modifiedAt ? weakFileEtag(fileInfo.size, modifiedAt.getTime()) : undefined;
    if (etag !== undefined && modifiedAt !== undefined) {
      headers.ETag = etag;
      headers["Last-Modified"] = modifiedAt.toUTCString();
    }

    // If-None-Match takes precedence over dates and uses weak comparison for
    // GET/HEAD, including when compression changes the transferred bytes.
    const unchanged = matchesConditionalHeaders({
      ifNoneMatch: request.headers["if-none-match"],
      ifModifiedSince: request.headers["if-modified-since"],
      etag,
      lastModified: headers["Last-Modified"],
    });
    if (!isHtml && unchanged) {
      return HttpServerResponse.empty({
        status: 304,
        headers: { ...headers, Vary: "Accept-Encoding" },
      });
    }

    const contentType = isHtml ? "text/html; charset=utf-8" : mimeType;
    // The request scope closes the handle for GET, HEAD, 304, errors, and cancellation.
    // HEAD still passes through compression, which selects headers without reading the stream.
    return HttpServerResponse.stream(streamStaticFile(opened.file, fileInfo.size), {
      headers,
      contentType,
      contentLength: Number(fileInfo.size),
    });
  },
  Effect.catchTags({
    PlatformError: () =>
      Effect.succeed(HttpServerResponse.text("Internal Server Error", { status: 500 })),
  }),
);

// Read the installed build's manifest once. Unknown files use revalidation.
export const layerStaticAndDevRoute = Layer.unwrap(
  loadImmutableBuildAssets.pipe(
    Effect.map((assets) =>
      registerRoute("staticAndDev", "GET", "*", handleStaticAndDevRequest(assets)),
    ),
  ),
);
