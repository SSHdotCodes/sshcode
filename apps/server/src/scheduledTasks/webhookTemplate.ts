/**
 * Renders a webhook task's prompt from the request that triggered it. The
 * rendered prompt is the only thing the agent receives, so a user who wants
 * the whole request writes `{{request}}` or `{{body}}` themselves.
 *
 * The syntax is deliberately just `{{path}}` lookups — no conditionals,
 * defaults, filters or escaping — so it never grows into a template language:
 *
 * - `{{body.a.b.0}}`   a field of a JSON or form-encoded body
 * - `{{headers.name}}` a request header (case-insensitive)
 * - `{{query.name}}`   a URL query parameter
 * - `{{body}}`         the raw body text
 * - `{{request}}`      method, path, query, headers and body
 *
 * Strings and numbers render as text, objects and arrays as JSON. A path with
 * no value renders empty and is reported in `missing`.
 *
 * Credential-looking headers and query parameters are redacted wherever the
 * whole set renders (`{{request}}`, `{{headers}}`, `{{query}}`), as in the
 * delivery log. Naming one (`{{headers.authorization}}`) gives its raw value.
 */

export interface WebhookRequest {
  readonly method: string;
  readonly path: string;
  /** Raw query string without the leading `?`. */
  readonly query: string;
  /** Lowercased header names. */
  readonly headers: Readonly<Record<string, string>>;
  readonly bodyText: string;
}

export interface RenderedWebhookPrompt {
  readonly prompt: string;
  readonly missing: ReadonlyArray<string>;
}

/** Header and query parameter names that commonly carry credentials. */
const CREDENTIAL_NAME =
  /^(authorization|proxy-authorization|cookie|set-cookie)$|token|secret|signature|key|password|auth/i;
const REDACTED = "[redacted]";

export function redactHeaders(headers: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [
      name,
      CREDENTIAL_NAME.test(name) ? REDACTED : value,
    ]),
  );
}

/** Redacts credential-named values in a raw query string, keeping the rest as sent. */
export function redactQuery(query: string): string {
  if (query === "") return query;
  return query
    .split("&")
    .map((part) => {
      const separator = part.indexOf("=");
      if (separator === -1) return part;
      const name = part.slice(0, separator);
      let decoded = name;
      try {
        decoded = decodeURIComponent(name.replaceAll("+", " "));
      } catch {
        // A malformed escape is matched as sent.
      }
      return CREDENTIAL_NAME.test(decoded) ? `${name}=${REDACTED}` : part;
    })
    .join("&");
}

export type WebhookUnsignedPartsMode = "allow" | "strip" | "mark";

/** Agent-facing prefix applied to individual unsigned header/query values when opted in (A-E7b.4). */
export const WEBHOOK_UNSIGNED_VALUE_PREFIX = "[unsigned, may have been changed in transit] ";

/** Agent-facing header line applied to `{{headers}}`, `{{query}}`, and `{{request}}` when opted in (A-E7b.4). */
export const WEBHOOK_UNSIGNED_BLOCK_HEADER = "Not signed; may have been changed in transit:";

/** Reports whether a webhook prompt template references any unsigned request part (headers, query, or full request). */
export function templateUsesUnsignedRequestParts(template: string): boolean {
  for (const match of template.matchAll(PLACEHOLDER)) {
    const root = match[1]!.trim().split(".")[0];
    if (root === "headers" || root === "query" || root === "request") {
      return true;
    }
  }
  return false;
}

// Trim after matching so unclosed placeholders cannot backtrack over whitespace partitions.
const PLACEHOLDER = /\{\{([^{}]*)\}\}/g;

function parseBody(request: WebhookRequest, unsignedMode: WebhookUnsignedPartsMode): unknown {
  // Under required E2E encryption, unsigned headers (including content-type) must not steer parsing.
  if (unsignedMode === "allow") {
    const contentType = (request.headers["content-type"] ?? "").toLowerCase();
    if (contentType.includes("application/x-www-form-urlencoded")) {
      return Object.fromEntries(new URLSearchParams(request.bodyText));
    }
  }
  // Senders are inconsistent about content types, so any body that parses
  // as JSON is addressable.
  try {
    return JSON.parse(request.bodyText) as unknown;
  } catch {
    return undefined;
  }
}

function lookup(root: unknown, segments: ReadonlyArray<string>): unknown {
  let current = root;
  for (const segment of segments) {
    if (current === null || typeof current !== "object") return undefined;
    if (!Object.hasOwn(current, segment)) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function stringify(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value, null, 2);
}

function formatWebhookRequest(request: WebhookRequest): string {
  const headerLines = Object.entries(redactHeaders(request.headers)).map(
    ([name, value]) => `${name}: ${value}`,
  );
  const query = redactQuery(request.query);
  return [
    `${request.method} ${request.path}${query ? `?${query}` : ""}`,
    ...headerLines,
    "",
    request.bodyText,
  ].join("\n");
}

export function renderWebhookPrompt(
  template: string,
  request: WebhookRequest,
  unsignedMode: WebhookUnsignedPartsMode = "allow",
): RenderedWebhookPrompt {
  const { prompt, missing } = previewWebhookPrompt(
    template,
    request,
    Number.MAX_SAFE_INTEGER,
    unsignedMode,
  );
  return { prompt, missing };
}

/** Counts the full expansion while retaining only the requested prefix. */
export function previewWebhookPrompt(
  template: string,
  request: WebhookRequest,
  limit: number,
  unsignedMode: WebhookUnsignedPartsMode = "allow",
) {
  const missing: string[] = [];
  let body: { parsed: unknown } | undefined;
  const parsedBody = () => (body ??= { parsed: parseBody(request, unsignedMode) }).parsed;

  const resolve = (expression: string): unknown => {
    const [root, ...segments] = expression.split(".");
    switch (root) {
      case "request": {
        if (segments.length !== 0) return undefined;
        if (unsignedMode === "strip") return request.bodyText;
        const formatted = formatWebhookRequest(request);
        return unsignedMode === "mark"
          ? `${WEBHOOK_UNSIGNED_BLOCK_HEADER}\n${formatted}`
          : formatted;
      }
      case "body":
        return segments.length === 0 ? request.bodyText : lookup(parsedBody(), segments);
      case "headers": {
        if (unsignedMode === "strip") return undefined;
        if (segments.length === 0) {
          const redacted = redactHeaders(request.headers);
          return unsignedMode === "mark"
            ? `${WEBHOOK_UNSIGNED_BLOCK_HEADER}\n${stringify(redacted)}`
            : redacted;
        }
        const value = request.headers[segments.join(".").toLowerCase()];
        if (value === undefined) return undefined;
        return unsignedMode === "mark" ? `${WEBHOOK_UNSIGNED_VALUE_PREFIX}${value}` : value;
      }
      case "query": {
        if (unsignedMode === "strip") return undefined;
        if (segments.length === 0) {
          const redacted = Object.fromEntries(new URLSearchParams(redactQuery(request.query)));
          return unsignedMode === "mark"
            ? `${WEBHOOK_UNSIGNED_BLOCK_HEADER}\n${stringify(redacted)}`
            : redacted;
        }
        const value = new URLSearchParams(request.query).get(segments.join(".")) ?? undefined;
        if (value === undefined) return undefined;
        return unsignedMode === "mark" ? `${WEBHOOK_UNSIGNED_VALUE_PREFIX}${value}` : value;
      }
      default:
        return undefined;
    }
  };

  const chunks: string[] = [];
  const values = new Map<string, string>();
  let characterCount = 0;
  let retained = 0;
  let firstContent: number | undefined;
  let lastContent = 0;
  const append = (value: string) => {
    const leading = value.trimStart();
    if (firstContent === undefined && leading.length > 0)
      firstContent = characterCount + value.length - leading.length;
    const trailing = value.trimEnd();
    if (trailing.length > 0) lastContent = characterCount + trailing.length;
    characterCount += value.length;
    if (retained < limit) {
      const chunk = value.slice(0, limit - retained);
      chunks.push(chunk);
      retained += chunk.length;
    }
  };
  let offset = 0;
  for (const match of template.matchAll(PLACEHOLDER)) {
    append(template.slice(offset, match.index));
    const expression = match[1]!.trim();
    let value = values.get(expression);
    if (value === undefined) {
      const resolved = resolve(expression);
      if (resolved === undefined || resolved === null) {
        missing.push(expression);
        value = "";
      } else value = stringify(resolved);
      values.set(expression, value);
    }
    append(value);
    offset = match.index + match[0].length;
  }
  append(template.slice(offset));
  return {
    prompt: chunks.join(""),
    missing,
    characterCount,
    trimmedCharacterCount: firstContent === undefined ? 0 : lastContent - firstContent,
    truncated: characterCount > retained,
  };
}
