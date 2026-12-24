// @effect-diagnostics-next-line nodeBuiltinImport:off -- Synchronous cache keys must never retain the raw command.
import * as NodeCrypto from "node:crypto";
import type {
  ResourceTelemetryHealth,
  ResourceTelemetryHistory,
  ResourceTelemetryProcessIdentity,
  ResourceTelemetrySnapshot,
} from "@t3tools/contracts";
import * as Option from "effect/Option";

const REDACTED = "[REDACTED]";
const COMMAND_CACHE_MAX_ENTRIES = 2_048;

const BENIGN_TOKEN_COUNT_RE =
  /^(?:max|min|num|n|total|input|output|prompt|completion|cache|cached|reasoning|context|target|budget|used|remaining|avg|mean)[-_]?tokens?$/i;

const BENIGN_OPTION_SUFFIX_RE =
  /[-_](?:file|path|dir|directory|stdin|stdout|prompt|mode|type|method|scheme|provider|store|backend|enabled|disabled|required|optional|check|verify|timeout|ttl|expiry|expiration|limit|count|budget|size|length|name|header|env|var|url|uri|endpoint|host|port|issuer|audience|scope|scopes|format|kind|source|status|state|level|policy|version|interval|window|rate|id)$/i;

const BOOLEAN_PREFIX_RE =
  /^(?:no|disable|enable|require|skip|allow|without|show|print|hide|check|verify|ignore|force|auto)[-_]/i;

const BENIGN_KEY_ENV_RE =
  /^(?:public|pub|ssh_public|gpg|pgp|sort|primary|foreign|cache|order|group|index|partition|idempotency|process|project|thread|object|storage|s3|bucket|metric|span|lookup|map|row|column|hotkey|hot|shortcut|routing|shard|dedup|dedupe|build|version|release|env|locale|lang|theme|icon|tab|panel|view|item|node|entry|record|field|attr|prop|option|flag|config)_key$/i;

// A sensitive word ends the name, or is followed only by a qualifier such as
// `SECRET_KEY_BASE`, `MY_TOKEN_VALUE` or `--api-key-v2`.
const SENSITIVE_NAME_RE =
  /(?:^|[-_])(?:token|secret|password|passwd|passphrase|api[-_]?key|apikey|access[-_]?key|secret[-_]?key|private[-_]?key|signing[-_]?key|encryption[-_]?key|master[-_]?key|auth[-_]?key|client[-_]?key|session[-_]?key|webhook[-_]?key|license[-_]?key|provision(?:ing)?[-_]?key|service[-_]?key|ssh[-_]?key|tls[-_]?key|ssl[-_]?key|jwt[-_]?key|hmac[-_]?key|app[-_]?key|consumer[-_]?key|credential|credentials|bearer|oauth2?[-_]?bearer|cookie|cookies|dpop|jwt|basic[-_]?auth|authorization|proxy[-_]?authorization)(?:[-_](?:base|value|v?\d+))?$|^(?:auth|pass|pat|pgpassword|pgpass|mysql[-_]?pwd|(?:db|redis|smtp|ldap|proxy|auth)[-_]?pwd|x[-_]?api[-_]?key|x[-_]?auth[-_]?token)$/i;

const SENSITIVE_QUERY_NAME_RE =
  /(?:token|ticket|signature|credential|secret|password|passwd|authorization|proof|api.?key|^sig$|^code$|^dpop$|^auth$|^key$)/i;

const SENSITIVE_HEADER_RE =
  /^(authorization|proxy-authorization|x-api-key|x-auth-token|api-key|apikey|cookie|set-cookie|dpop|x-webhook-secret|x-webhook-token|x-hub-signature(?:-256)?|x-access-token|x-session-token|x-csrf-token|x-secret|private-token|x-gitlab-token|x-amz-security-token|x-goog-api-key|x-openai-[a-z0-9-]+|x-anthropic-[a-z0-9-]+|x-t3-[a-z0-9-]+|x-sshcode-[a-z0-9-]+)(\s*:\s*)(.*)$/i;

const AUTH_SCHEME_WORD_RE = /^(?:Bearer|Basic|DPoP|Token|ApiKey|Digest)$/i;

const INLINE_SENSITIVE_HEADER_RE =
  /(?:\b|(?<=-H))(authorization|proxy-authorization|x-api-key|x-auth-token|api-key|dpop|x-webhook-secret|x-webhook-token|x-hub-signature(?:-256)?|x-access-token|x-session-token|x-csrf-token|private-token|x-gitlab-token|x-amz-security-token|x-goog-api-key)(\s*:\s*)(?:(Bearer|Basic|DPoP|Token|ApiKey|Digest)(\s+))?([^\s\r\n'"`,};]+)/gi;

const INLINE_COOKIE_HEADER_RE =
  /(?:\b|(?<=-H))(cookie|set-cookie)(\s*:\s*)(?!\[REDACTED\])((?:[^\s\r\n'"`,};]+=[^\s\r\n'"`,};]*)(?:\s*;\s*[^\s\r\n'"`,};]+=[^\s\r\n'"`,};]*)*|[^\s\r\n'"`,};]+)/gi;

const BEARER_OR_DPOP_SCHEME_RE = /\b(Bearer|DPoP)(\s+)(?!\[REDACTED\])([A-Za-z0-9._~+/=-]{8,})/gi;

const BASIC_SCHEME_RE = /\b(Basic)(\s+)(?!\[REDACTED\])([A-Za-z0-9+/=-]{8,})/g;

const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;

const KNOWN_TOKEN_RE =
  /\b(?:sk-(?:proj|ant|live|test|svcacct|admin)-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|npm_[A-Za-z0-9]{20,}|hf_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_-]{20,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}|eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b/g;

function normalizeKey(raw: string): string {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .trim()
    .toLowerCase();
}

function isSensitiveName(raw: string): boolean {
  const normalized = normalizeKey(raw);
  if (!normalized || BENIGN_TOKEN_COUNT_RE.test(normalized) || BOOLEAN_PREFIX_RE.test(normalized)) {
    return false;
  }
  if (BENIGN_OPTION_SUFFIX_RE.test(normalized)) {
    return false;
  }
  return SENSITIVE_NAME_RE.test(normalized);
}

function isSensitiveEnvName(raw: string): boolean {
  if (isSensitiveName(raw)) return true;
  const normalized = normalizeKey(raw);
  if (
    !normalized ||
    BENIGN_OPTION_SUFFIX_RE.test(normalized) ||
    BENIGN_KEY_ENV_RE.test(normalized)
  ) {
    return false;
  }
  return /^[a-z0-9_]+_key$/i.test(normalized);
}

function isSensitiveQueryName(name: string): boolean {
  let decoded = name;
  try {
    decoded = decodeURIComponent(name.replace(/\+/g, " "));
  } catch {
    return true;
  }
  const normalized = normalizeKey(decoded);
  if (BENIGN_TOKEN_COUNT_RE.test(normalized)) return false;
  return SENSITIVE_QUERY_NAME_RE.test(decoded);
}

function looksLikeBearerToken(value: string): boolean {
  // Plain lowercase words such as "validation" or "required" are prose, not bearer tokens.
  return !(/^[a-z]+$/.test(value) && value.length < 24);
}

function looksLikeBasicCredential(value: string): boolean {
  if (value.length < 8) return false;
  return (
    value.includes("=") || /[0-9+/]/.test(value) || (/[a-z]/.test(value) && /[A-Z]/.test(value))
  );
}

function stripOuterQuotes(token: string): {
  readonly quote: '"' | "'" | "";
  readonly inner: string;
} {
  if (token.length >= 2) {
    const first = token[0];
    const last = token[token.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return { quote: first, inner: token.slice(1, -1) };
    }
  }
  return { quote: "", inner: token };
}

function wrapWithQuote(quote: '"' | "'" | "", value: string): string {
  return quote ? `${quote}${value}${quote}` : value;
}

function redactHeaderValue(header: string): string {
  const match = SENSITIVE_HEADER_RE.exec(header);
  if (!match) return header;
  const [, name, sep, value] = match;
  const trimmed = value!.trim();
  if (trimmed.length === 0) return header;
  const schemeMatch = /^(Bearer|Basic|DPoP|Token|ApiKey|Digest)(\s+).+$/i.exec(trimmed);
  if (schemeMatch) {
    return `${name}${sep}${schemeMatch[1]}${schemeMatch[2]}${REDACTED}`;
  }
  return `${name}${sep}${REDACTED}`;
}

function redactUserColonSecret(raw: string): string {
  const colon = raw.indexOf(":");
  if (colon === -1) return raw;
  return `${raw.slice(0, colon + 1)}${REDACTED}`;
}

function redactUrls(text: string): string {
  return text
    .replace(
      /(\/api\/(?:assets|attachments\/upload|webhooks|debug-log)\/)[^/?#\s'"]+/gi,
      `$1${REDACTED}`,
    )
    .replace(/(\/api\/hooks\/[^/?#\s'"]+\/)[^/?#\s'"]+/gi, `$1${REDACTED}`)
    .replace(/(https?:\/\/|wss?:\/\/)[^/@\s'"?#]+@/gi, `$1${REDACTED}@`)
    .replace(
      /(?<![a-zA-Z0-9+.-])([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/:@\s'"?#]*:)[^/@\s'"?#]+@/g,
      `$1${REDACTED}@`,
    )
    .replace(/([?&#])([^=&#\s'"]+)=([^&#\s'"]*)/g, (match, sep: string, name: string) =>
      isSensitiveQueryName(name) ? `${sep}${name}=${REDACTED}` : match,
    );
}

function sanitizeInlineSecrets(text: string): string {
  let result = text.replace(PEM_PRIVATE_KEY_RE, REDACTED);
  result = redactUrls(result);

  // Redact sensitive HTTP headers (including inside nested shell strings or error text).
  result = result
    .replace(
      INLINE_SENSITIVE_HEADER_RE,
      (_match, name: string, sep: string, scheme: string | undefined, space: string | undefined) =>
        scheme ? `${name}${sep}${scheme}${space ?? " "}${REDACTED}` : `${name}${sep}${REDACTED}`,
    )
    .replace(INLINE_COOKIE_HEADER_RE, `$1$2${REDACTED}`);

  // Redact standalone Bearer/DPoP/Basic credentials without mangling prose like "basic validation".
  result = result
    .replace(BEARER_OR_DPOP_SCHEME_RE, (match, scheme: string, space: string, value: string) =>
      looksLikeBearerToken(value) ? `${scheme}${space}${REDACTED}` : match,
    )
    .replace(BASIC_SCHEME_RE, (match, scheme: string, space: string, value: string) =>
      looksLikeBasicCredential(value) ? `${scheme}${space}${REDACTED}` : match,
    );

  // Redact inline sensitive KEY=VALUE assignments (e.g. inside `sh -c "OPENAI_API_KEY=... ..."`).
  result = result.replace(
    /(^|[\s"'`;(&|])([A-Za-z_][A-Za-z0-9_]*)=("[^"]*"|'[^']*'|[^\s"'`;)&|]+)/g,
    (match, prefix: string, name: string, rawValue: string) => {
      if (!isSensitiveEnvName(name) || rawValue === REDACTED) return match;
      const { quote } = stripOuterQuotes(rawValue);
      return `${prefix}${name}=${wrapWithQuote(quote, REDACTED)}`;
    },
  );

  // Redact inline `--secret-flag=value` and `-secret-flag=value` forms.
  result = result.replace(
    /(^|[\s"'`;(&|])(--?[A-Za-z][A-Za-z0-9_-]*)=("[^"]*"|'[^']*'|[^\s"'`;)&|]+)/g,
    (match, prefix: string, flag: string, rawValue: string) => {
      const stripped = flag.replace(/^-+/, "");
      const { quote, inner } = stripOuterQuotes(rawValue);
      if (/^header$/i.test(stripped)) {
        const redacted = redactHeaderValue(inner);
        return redacted === inner ? match : `${prefix}${flag}=${wrapWithQuote(quote, redacted)}`;
      }
      if (/^(?:user|proxy-user)$/i.test(stripped)) {
        const redacted = redactUserColonSecret(inner);
        return redacted === inner ? match : `${prefix}${flag}=${wrapWithQuote(quote, redacted)}`;
      }
      if (!isSensitiveName(stripped) || inner === REDACTED) return match;
      return `${prefix}${flag}=${wrapWithQuote(quote, REDACTED)}`;
    },
  );

  // Redact inline space-separated `--secret-flag value` inside nested shell commands.
  result = result.replace(
    /(^|[\s"'`;(&|])(--[A-Za-z][A-Za-z0-9_-]*)(\s+)("[^"]*"|'[^']*'|[^\s"'`;)&|-][^\s"'`;)&|]*)/g,
    (match, prefix: string, flag: string, space: string, rawValue: string) => {
      const stripped = flag.replace(/^-+/, "");
      const { quote, inner } = stripOuterQuotes(rawValue);
      if (/^header$/i.test(stripped)) {
        const redacted = redactHeaderValue(inner);
        return redacted === inner
          ? match
          : `${prefix}${flag}${space}${wrapWithQuote(quote, redacted)}`;
      }
      if (/^(?:user|proxy-user)$/i.test(stripped)) {
        const redacted = redactUserColonSecret(inner);
        return redacted === inner
          ? match
          : `${prefix}${flag}${space}${wrapWithQuote(quote, redacted)}`;
      }
      if (!isSensitiveName(stripped) || inner === REDACTED) return match;
      return `${prefix}${flag}${space}${wrapWithQuote(quote, REDACTED)}`;
    },
  );

  // Redact JSON string properties whose keys look like credentials or tokens.
  result = result.replace(
    /("(?:\\.|[^"\\]){1,80}")(\s*:\s*)"((?:\\.|[^"\\])*)"/g,
    (match, quotedKey: string, sep: string, value: string) => {
      const key = quotedKey.slice(1, -1);
      if (!isSensitiveName(key) || value === REDACTED) return match;
      return `${quotedKey}${sep}"${REDACTED}"`;
    },
  );

  // Redact high-confidence vendor tokens and JWTs anywhere in the string.
  result = result.replace(KNOWN_TOKEN_RE, REDACTED);

  return result;
}

interface CommandPart {
  readonly isSpace: boolean;
  value: string;
}

function splitCommandPreservingQuotes(command: string): Array<CommandPart> {
  const parts: Array<CommandPart> = [];
  let index = 0;
  while (index < command.length) {
    if (command[index] === " ") {
      let end = index + 1;
      while (end < command.length && command[end] === " ") end += 1;
      parts.push({ isSpace: true, value: command.slice(index, end) });
      index = end;
      continue;
    }
    let end = index;
    let quote: '"' | "'" | null = null;
    while (end < command.length) {
      const ch = command[end]!;
      if (quote !== null) {
        if (ch === "\\" && quote === '"' && end + 1 < command.length) {
          end += 2;
          continue;
        }
        if (ch === quote) quote = null;
        end += 1;
        continue;
      }
      if (ch === " ") break;
      // Native argv is joined with spaces. Don't open a shell quote at
      // an apostrophe in ordinary text such as "don't".
      if (
        (ch === '"' || ch === "'") &&
        (end === index || !/[\p{L}\p{N}]/u.test(command[end - 1]!))
      ) {
        quote = ch;
      } else if (ch === "\\" && end + 1 < command.length) {
        end += 2;
        continue;
      }
      end += 1;
    }
    parts.push({ isSpace: false, value: command.slice(index, end) });
    index = end;
  }
  return parts;
}

function commandBasename(token: string): string {
  const { inner } = stripOuterQuotes(token);
  const slash = Math.max(inner.lastIndexOf("/"), inner.lastIndexOf("\\"));
  return (slash === -1 ? inner : inner.slice(slash + 1)).toLowerCase();
}

function collapseControlChars(text: string): string {
  let out = "";
  let inControl = false;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      if (!inControl) {
        out += " ";
        inControl = true;
      }
    } else {
      out += text[i]!;
      inControl = false;
    }
  }
  return out.trim();
}

function isUrlToken(value: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value);
}

/**
 * Redacts split unquoted header values following `-H Name:` or `--header=Name:`,
 * as produced by the native resource monitor joining `/proc/cmdline` with spaces.
 * Returns the number of extra value tokens consumed.
 */
function redactSplitHeaderValueTokens(
  headerName: string,
  parts: Array<CommandPart>,
  tokenIndices: ReadonlyArray<number>,
  valueStartTokenIdx: number,
): number {
  if (valueStartTokenIdx >= tokenIndices.length) return 0;
  const firstPart = parts[tokenIndices[valueStartTokenIdx]!]!;
  const { quote: firstQuote, inner: firstInner } = stripOuterQuotes(firstPart.value);
  if (firstInner.length === 0 || firstInner.startsWith("-")) return 0;

  if (/^(?:cookie|set-cookie)$/i.test(headerName)) {
    let consumed = 0;
    let prevEndedWithSemi = false;
    while (valueStartTokenIdx + consumed < tokenIndices.length) {
      const candidate = parts[tokenIndices[valueStartTokenIdx + consumed]!]!;
      const { quote, inner } = stripOuterQuotes(candidate.value);
      if (inner.length === 0 || inner.startsWith("-") || isUrlToken(inner)) break;
      if (consumed > 0 && !prevEndedWithSemi && !inner.includes("=")) break;
      prevEndedWithSemi = inner.endsWith(";");
      candidate.value = wrapWithQuote(quote, REDACTED);
      consumed += 1;
    }
    return consumed;
  }

  if (AUTH_SCHEME_WORD_RE.test(firstInner)) {
    if (valueStartTokenIdx + 1 < tokenIndices.length) {
      const secretPart = parts[tokenIndices[valueStartTokenIdx + 1]!]!;
      const { quote: secretQuote, inner: secretInner } = stripOuterQuotes(secretPart.value);
      if (secretInner.length > 0 && !secretInner.startsWith("-")) {
        secretPart.value = wrapWithQuote(secretQuote, REDACTED);
        return 2;
      }
    }
    return 1;
  }

  firstPart.value = wrapWithQuote(firstQuote, REDACTED);
  return 1;
}

/**
 * Redacts secret-looking arguments, headers, inline environment variables, URL
 * credentials, and known token formats from a process command line while keeping
 * non-secret flags, paths, and subcommands intact for diagnostics.
 */
export function sanitizeProcessCommand(command: string): string {
  return redactCommand(command, 0);
}

const SECRET_FLAGS_BY_PROGRAM = new Set([
  "curl",
  "sshpass",
  "mysql",
  "mariadb",
  "mysqldump",
  "redis-cli",
]);
function redactCommand(command: string, depth: number): string {
  // Collapse control characters (including NULs and newlines from /proc/cmdline).
  const normalized = collapseControlChars(command);
  if (normalized.length === 0) return "";

  const parts = splitCommandPreservingQuotes(normalized);
  const tokenIndices: Array<number> = [];
  for (let i = 0; i < parts.length; i += 1) {
    if (!parts[i]!.isSpace) tokenIndices.push(i);
  }

  let executable = "";

  for (let t = 0; t < tokenIndices.length; t += 1) {
    const part = parts[tokenIndices[t]!]!;
    const token = part.value;

    // The process may be a shell, timeout, sudo, or env. Inspect the
    // wrapped program too. Split only shell bodies, never arbitrary prose.
    const base = commandBasename(token);
    if (SECRET_FLAGS_BY_PROGRAM.has(base)) executable = base;
    if (/^-[a-zA-Z]*c$/.test(token) && t + 1 < tokenIndices.length) {
      const body = parts[tokenIndices[t + 1]!]!;
      const { quote, inner } = stripOuterQuotes(body.value);
      if (quote && inner.includes(" ")) {
        body.value = wrapWithQuote(quote, depth < 3 ? redactCommand(inner, depth + 1) : REDACTED);
        t++;
        continue;
      }
    }
    if (token === "&&" || token === ";" || token === "||" || token === "|") executable = "";

    // `sshpass -p<password>` or `sshpass -p <password>`
    if (executable === "sshpass" && token.startsWith("-p")) {
      if (token.length > 2) {
        part.value = `-p${REDACTED}`;
      } else if (t + 1 < tokenIndices.length) {
        const next = parts[tokenIndices[t + 1]!]!;
        const { quote } = stripOuterQuotes(next.value);
        next.value = wrapWithQuote(quote, REDACTED);
        t += 1;
      }
      continue;
    }

    // `mysql`/`mariadb`/`mysqldump` `-p<password>` (bare `-p` prompts interactively; leave next arg alone)
    if (
      (executable === "mysql" || executable === "mariadb" || executable === "mysqldump") &&
      token.startsWith("-p") &&
      token.length > 2
    ) {
      part.value = `-p${REDACTED}`;
      continue;
    }

    // `redis-cli -a <password>` or `redis-cli -a<password>`
    if (executable === "redis-cli" && token.startsWith("-a")) {
      if (token.length > 2) {
        part.value = `-a${REDACTED}`;
      } else if (t + 1 < tokenIndices.length) {
        const next = parts[tokenIndices[t + 1]!]!;
        const { quote, inner } = stripOuterQuotes(next.value);
        if (inner.length > 0 && !inner.startsWith("-")) {
          next.value = wrapWithQuote(quote, REDACTED);
          t += 1;
        }
      }
      continue;
    }

    // Inline env assignment: `OPENAI_API_KEY=sk-...`, `PGPASSWORD=...`, `MYSQL_PWD=...`, `STRIPE_KEY=...`
    const envMatch = /^([A-Za-z_][A-Za-z0-9_]*)=(.+)$/.exec(token);
    if (envMatch && isSensitiveEnvName(envMatch[1]!)) {
      const { quote } = stripOuterQuotes(envMatch[2]!);
      part.value = `${envMatch[1]}=${wrapWithQuote(quote, REDACTED)}`;
      continue;
    }

    // `--flag=value` or `-flag=value`
    const eqFlagMatch = /^(--?[A-Za-z][A-Za-z0-9_-]*)=(.+)$/.exec(token);
    if (eqFlagMatch) {
      const flag = eqFlagMatch[1]!;
      const stripped = flag.replace(/^-+/, "");
      const { quote, inner } = stripOuterQuotes(eqFlagMatch[2]!);
      if (/^header$/i.test(stripped)) {
        const headerMatch = SENSITIVE_HEADER_RE.exec(inner);
        if (headerMatch) {
          const [, headerName, , headerVal] = headerMatch;
          const trimmedVal = headerVal!.trim();
          if (trimmedVal.length === 0) {
            t += redactSplitHeaderValueTokens(headerName!, parts, tokenIndices, t + 1);
          } else if (AUTH_SCHEME_WORD_RE.test(trimmedVal) && t + 1 < tokenIndices.length) {
            const secretPart = parts[tokenIndices[t + 1]!]!;
            const { quote: sq, inner: si } = stripOuterQuotes(secretPart.value);
            if (si.length > 0 && !si.startsWith("-")) {
              secretPart.value = wrapWithQuote(sq, REDACTED);
              t += 1;
            }
          } else {
            part.value = `${flag}=${wrapWithQuote(quote, redactHeaderValue(inner))}`;
          }
        }
      } else if (/^(?:user|proxy-user)$/i.test(stripped)) {
        part.value = `${flag}=${wrapWithQuote(quote, redactUserColonSecret(inner))}`;
      } else if (isSensitiveName(stripped)) {
        part.value = `${flag}=${wrapWithQuote(quote, REDACTED)}`;
      }
      continue;
    }

    // Space-separated flag + value pairs
    if (t + 1 >= tokenIndices.length) continue;
    const nextPart = parts[tokenIndices[t + 1]!]!;
    const { quote: nextQuote, inner: nextInner } = stripOuterQuotes(nextPart.value);

    if (token === "-H" || /^--header$/i.test(token)) {
      const headerMatch = SENSITIVE_HEADER_RE.exec(nextInner);
      if (headerMatch) {
        const [, headerName, , headerVal] = headerMatch;
        const trimmedVal = headerVal!.trim();
        if (trimmedVal.length === 0) {
          // Unquoted native argv split: `-H X-Api-Key: <secret>` or `-H Authorization: token <secret>`
          const consumed = redactSplitHeaderValueTokens(headerName!, parts, tokenIndices, t + 2);
          t += 1 + consumed;
        } else if (AUTH_SCHEME_WORD_RE.test(trimmedVal) && t + 2 < tokenIndices.length) {
          const secretPart = parts[tokenIndices[t + 2]!]!;
          const { quote: sq, inner: si } = stripOuterQuotes(secretPart.value);
          if (si.length > 0 && !si.startsWith("-")) {
            secretPart.value = wrapWithQuote(sq, REDACTED);
            t += 2;
          } else {
            t += 1;
          }
        } else {
          const redacted = redactHeaderValue(nextInner);
          if (redacted !== nextInner) {
            nextPart.value = wrapWithQuote(nextQuote, redacted);
          }
          t += 1;
        }
      }
      continue;
    }

    if (token === "-u" || token === "-U" || /^--(?:user|proxy-user)$/i.test(token)) {
      if (executable !== "curl" && /^\d+:\d+$/.test(nextInner)) continue;
      const redacted = redactUserColonSecret(nextInner);
      if (redacted !== nextInner) {
        nextPart.value = wrapWithQuote(nextQuote, redacted);
        t += 1;
      }
      continue;
    }

    if (
      token === "-b" &&
      (executable === "curl" ||
        /^(?:session|sid|token|auth|jwt|csrf|__host-|__secure-)[^=]*=.+/i.test(nextInner))
    ) {
      nextPart.value = wrapWithQuote(nextQuote, REDACTED);
      t += 1;
      continue;
    }

    // Multi-char flag (`--token`, `-password`, `--api-key`, etc.) followed by a non-flag value.
    if (/^(?:--[A-Za-z][A-Za-z0-9_-]*|-[A-Za-z]{2,}[A-Za-z0-9_-]*)$/.test(token)) {
      const stripped = token.replace(/^-+/, "");
      if (isSensitiveName(stripped) && nextInner.length > 0 && !nextInner.startsWith("-")) {
        nextPart.value = wrapWithQuote(nextQuote, REDACTED);
        t += 1;
      }
    }
  }

  return sanitizeInlineSecrets(parts.map((part) => part.value).join(""));
}

/**
 * Redacts secret-looking tokens, URL credentials, headers, and argv fragments
 * from diagnostic messages and trace failure causes while preserving line breaks
 * and non-secret diagnostic detail.
 */
export function sanitizeDiagnosticText(text: string): string {
  if (text.length === 0) return text;
  return sanitizeInlineSecrets(text);
}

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
