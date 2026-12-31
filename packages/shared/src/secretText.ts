import {
  CONTAINER_PROGRAMS,
  READS_SECRET_FROM_INPUT,
  SECRET_ARGUMENTS,
  SETTING_PROGRAMS,
} from "./secretArguments.ts";

const REDACTED = "[REDACTED]";
const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const ANSI_ESCAPE_RE = new RegExp(
  `${ESC}(?:\\[[0-9;?]*[ -/]*[@-~]|\\][^${BEL}${ESC}\\r\\n]*(?:${BEL}|${ESC}\\\\)|[@-Z\\\\-_])`,
  "g",
);
const PGPASS_CODE_EXTS =
  "ts|tsx|js|jsx|mjs|cjs|py|go|rs|rb|java|kt|swift|c|cc|cpp|h|hpp|cs|php|sh|md|json|ya?ml|toml|xml|html|css|scss|sql|txt|log";
const PGPASS_RE = new RegExp(
  `(^|[\\s"'\`+-])((?:localhost|\\*|(?:\\d{1,3}\\.){3}\\d{1,3}|(?:[a-z0-9-]{1,63}\\.)+(?!(?:${PGPASS_CODE_EXTS})\\b)[a-z]{2,}):(?:\\*|[1-9]\\d{2,4}):(?:\\*|[A-Za-z_][A-Za-z0-9_.-]*):(?:\\*|[A-Za-z_][A-Za-z0-9_.@-]*):)(?!\\[REDACTED\\])((?:\\\\:|[^\\s"'\`:])+)(?=$|[\\s"'\`;])`,
  "gim",
);

function withAnsiHandled(text: string, hide: (part: string) => string): string {
  if (!text.includes(ESC)) return hide(text);
  const plain = text.replace(ANSI_ESCAPE_RE, "");
  const redacted = hide(plain);
  if (redacted === plain) return text;
  const origLines = text.split("\n");
  const plainLines = plain.split("\n");
  const redactedLines = redacted.split("\n");
  if (origLines.length !== redactedLines.length) return redacted;
  return origLines
    .map((line, i) => (redactedLines[i] === plainLines[i] ? line : redactedLines[i]!))
    .join("\n");
}

const BENIGN_TOKEN_COUNT_RE =
  /^(?:max|min|num|n|total|input|output|prompt|completion|cache|cached|reasoning|context|target|budget|used|remaining|avg|mean)[-_]?tokens?$/i;

/** Where a list goes on, as in `--starting-token` and `next_page_token`. */
const PAGE_TOKEN_RE = /(?:^|[-_])(?:page|next|start|starting|continuation|sync)[-_]?token$/i;

const BENIGN_OPTION_SUFFIX_RE =
  /[-_](?:file|path|dir|directory|stdin|stdout|prompt|mode|type|method|scheme|provider|store|backend|enabled|disabled|required|optional|check|verify|timeout|ttl|expiry|expiration|limit|count|budget|size|length|name|header|env|var|url|uri|endpoint|host|port|issuer|audience|scope|scopes|format|kind|source|status|state|level|policy|version|interval|window|rate|id)$/i;

const BOOLEAN_PREFIX_RE =
  /^(?:no|disable|enable|require|skip|allow|without|show|print|hide|check|verify|ignore|force|auto)[-_]/i;

const BENIGN_KEY_ENV_RE =
  /^(?:public|pub|ssh_public|gpg|pgp|sort|primary|foreign|cache|order|group|index|partition|idempotency|process|project|thread|object|storage|s3|bucket|metric|span|lookup|map|row|column|hotkey|hot|shortcut|routing|shard|dedup|dedupe|build|version|release|env|locale|lang|theme|icon|tab|panel|view|item|node|entry|record|field|attr|prop|option|flag|config)_key$/i;

// A sensitive word ends the name, or is followed only by a qualifier such as
// `SECRET_KEY_BASE`, `MY_TOKEN_VALUE` or `--api-key-v2`.
const SENSITIVE_NAME_RE = new RegExp(
  [
    "(?:^|[-_.])(?:token|secret|password|passwd|passphrase|pass(?:word|phrase)[-_]?(?:command|cmd)|passcommand|api[-_]?keys?|access[-_]?key|account[-_]?key|secret[-_]?key|private[-_]?key|signing[-_]?key|encryption[-_]?key|master[-_]?key|auth[-_]?key|client[-_]?key(?:[-_]?data)?|preshared[-_]?key|session[-_]?key|webhook[-_]?key|license[-_]?key|provision(?:ing)?[-_]?key|service[-_]?key|ssh[-_]?key|tls[-_]?key|ssl[-_]?key|jwt[-_]?key|hmac[-_]?key|app[-_]?key|consumer[-_]?key|credential|credentials|bearer|oauth2?[-_]?bearer|cookie|cookies|dpop|jwt|basic[-_]?auth|authorization|proxy[-_]?authorization)(?:[-_](?:base|value|v?\\d+))?$",
    // Written as one word: `--authtoken`, `--dbpassword`, `-storepass`.
    "(?:^|[-_.])[a-z0-9]*(?:(?:auth|access|refresh|api|bot|session|client|bearer|user|service)token|(?:db|root|user|admin|store|key|my|new|old|sql|mysql|proxy|http|smtp|ssh|vault|require|master)pass(?:word|wd|phrase)?|clientsecret|appsecret|requirepass|masterauth)$",
    "(?:^|[-_.])(?:db|database|mysql|postgres|pg|redis|mongo|smtp|imap|mail|email|ftp|sftp|ssh|ldap|admin|root|user|login|proxy|http|web|app|api|sudo|store|key|ks|cert|vpn|wifi|rabbitmq|amqp|mqtt|server|registry|docker|git|github|auth)[-_]?(?:pass|pwd|pw)$",
    "(?:^|_)(?:gh|github|gitlab|git|azure|azdo|ado|devops|docker|dockerhub|npm)_pat$",
    "^_?(?:auth|pass|pat|psk|pgpassword|pgpass|x[-_]?api[-_]?key|x[-_]?auth[-_]?token)$",
  ].join("|"),
  "i",
);

const SENSITIVE_QUERY_NAME_RE =
  /(?:token|ticket|signature|credential|secret|password|passwd|authorization|proof|api.?key|^sig$|^code$|^dpop$|^auth$|^key$)/i;

const SENSITIVE_HEADER_RE =
  /^(authorization|proxy-authorization|x-api-key|x-auth-token|api-key|apikey|cookie|set-cookie|dpop|x-webhook-secret|x-webhook-token|x-hub-signature(?:-256)?|x-access-token|x-session-token|x-csrf-token|x-secret|private-token|x-gitlab-token|x-amz-security-token|x-goog-api-key|x-openai-[a-z0-9-]+|x-anthropic-[a-z0-9-]+|x-t3-[a-z0-9-]+|x-sshcode-[a-z0-9-]+)(\s*:\s*)(.*)$/i;

const AUTH_SCHEME_WORD_RE = /^(?:Bearer|Basic|DPoP|Token|ApiKey|Digest)$/i;

const INLINE_SENSITIVE_HEADER_RE =
  /(?:\b|(?<=-H))(authorization|proxy-authorization|x-api-key|x-auth-token|api-key|dpop|x-webhook-secret|x-webhook-token|x-hub-signature(?:-256)?|x-access-token|x-session-token|x-csrf-token|private-token|x-gitlab-token|x-amz-security-token|x-goog-api-key)(\s*:\s*)(?:(Bearer|Basic|DPoP|Token|ApiKey|Digest)(\s+))?((?:(?!\\")[^\s\r\n'"`,};])+)/gi;

const INLINE_COOKIE_HEADER_RE =
  /(?:\b|(?<=-H))(cookie|set-cookie)(\s*:\s*)(?!\[REDACTED\])((?:[^\s\r\n'"`,};]+=[^\s\r\n'"`,};]*)(?:\s*;\s*[^\s\r\n'"`,};]+=[^\s\r\n'"`,};]*)*|[^\s\r\n'"`,};]+)/gi;

const BEARER_OR_DPOP_SCHEME_RE = /\b(Bearer|DPoP)(\s+)(?!\[REDACTED\])([A-Za-z0-9._~+/=-]{8,})/gi;

const BASIC_SCHEME_RE = /\b(Basic)(\s+)(?!\[REDACTED\])([A-Za-z0-9+/=-]{8,})/g;

const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;

const KNOWN_TOKEN_RE = new RegExp(
  `\\b(?:${[
    "sk-(?:proj|ant|live|test|svcacct|admin)-[A-Za-z0-9_-]{16,}",
    "sk-[A-Za-z0-9_-]{20,}",
    "[rs]k_(?:live|test)_[A-Za-z0-9]{16,}",
    "whsec_[A-Za-z0-9+/=]{20,}",
    "gh[pousr]_[A-Za-z0-9_]{16,}",
    "github_pat_[A-Za-z0-9_]{20,}",
    "gl(?:pat|dt|rt|cbt|ptt)-[A-Za-z0-9_-]{16,}",
    "xox[abeoprs]-[A-Za-z0-9-]{10,}",
    "xapp-[A-Za-z0-9-]{20,}",
    "(?:AKIA|ASIA)[0-9A-Z]{16}",
    "AIza[0-9A-Za-z_-]{30,}",
    "ya29\\.[A-Za-z0-9_-]{20,}",
    "GOCSPX-[A-Za-z0-9_-]{20,}",
    "npm_[A-Za-z0-9]{20,}",
    "hf_[A-Za-z0-9]{20,}",
    "pypi-[A-Za-z0-9_-]{20,}",
    "gsk_[A-Za-z0-9]{20,}",
    "xai-[A-Za-z0-9]{20,}",
    "r8_[A-Za-z0-9]{20,}",
    "nvapi-[A-Za-z0-9_-]{20,}",
    "dckr_(?:pat|oat)_[A-Za-z0-9_-]{20,}",
    "do[opr]_v1_[a-f0-9]{32,}",
    "hv[sb]\\.[A-Za-z0-9_-]{20,}",
    "tskey-[a-z]+-[A-Za-z0-9-]{16,}",
    "shp(?:at|ca|pa|ss)_[a-fA-F0-9]{32,}",
    "sbp_[a-f0-9]{32,}",
    "lin_api_[A-Za-z0-9]{20,}",
    "AGE-SECRET-KEY-1[0-9A-Z]{20,}",
    "\\d{8,10}:AA[A-Za-z0-9_-]{33}",
    "SG\\.[A-Za-z0-9_-]{16,}\\.[A-Za-z0-9_-]{16,}",
    "eyJ[A-Za-z0-9_-]{8,}\\.eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}",
  ].join("|")})(?![A-Za-z0-9])`,
  "g",
);

function normalizeKey(raw: string): string {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .trim()
    .toLowerCase();
}

/** Part of every sensitive name. Most names hold none of these and need no closer look. */
const SENSITIVE_HINT_RE =
  /pass|pw|secret|token|key|auth|credential|cookie|bearer|jwt|dpop|pat|psk/i;

function isSensitiveName(raw: string): boolean {
  if (!SENSITIVE_HINT_RE.test(raw)) return false;
  const normalized = normalizeKey(raw);
  if (
    !normalized ||
    BENIGN_TOKEN_COUNT_RE.test(normalized) ||
    PAGE_TOKEN_RE.test(normalized) ||
    BOOLEAN_PREFIX_RE.test(normalized)
  ) {
    return false;
  }
  if (BENIGN_OPTION_SUFFIX_RE.test(normalized)) {
    return false;
  }
  return SENSITIVE_NAME_RE.test(normalized);
}

function isSensitiveEnvName(raw: string): boolean {
  if (!SENSITIVE_HINT_RE.test(raw)) return false;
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

/** A value that says how something is set, or where a secret is kept, and is none itself. */
function isPlainValue(name: string, value: string): boolean {
  if (/^(?:true|false|yes|no|on|off|none|null|undefined)$/i.test(value)) return true;
  // `ffmpeg -pass 2` counts passes, and `docker build --secret id=npm,src=.npmrc` names a file.
  if (/^pass$/i.test(name)) return /^\d$/.test(value);
  return /^secret$/i.test(name) && /^(?:id|type|src|source|env)=/.test(value);
}

/** Letters and digits in one word of some length: a password, never prose, a path or a line of code. */
function looksLikeSecretValue(value: string): boolean {
  return (
    value.length >= 8 &&
    /[A-Za-z]/.test(value) &&
    /\d/.test(value) &&
    !/\s/.test(value) &&
    !/^(?:[~.]?\/|[a-z][a-z0-9+.-]*:\/\/|\$|\[REDACTED\])|\.[a-z]{1,4}(?::\d+)*$/i.test(value)
  );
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

/** Hides what addresses carry: sign-ins, tickets and signatures, and the secret part of a hook. */
export function redactUrls(text: string, code = false): string {
  // In code, a route such as `/api/hooks/:id/:token` or an address with `${token}` holds no secret.
  const isSlot = (value: string) => code && /^[:*$\]{[]/.test(value);
  const redactPath = (match: string, start: string, value: string) =>
    isSlot(value) ? match : `${start}${REDACTED}`;
  return (
    text
      .replace(/(\bhooks\.slack\.com\/(?:services|workflows|triggers)\/)([^?#\s'"]+)/gi, redactPath)
      .replace(/(\bapi\.telegram\.org\/(?:file\/)?bot)([^/?#\s'"]+)/gi, redactPath)
      .replace(/(\bdiscord(?:app)?\.com\/api\/webhooks\/[^/?#\s'"]+\/)([^/?#\s'"]+)/gi, redactPath)
      .replace(
        /(\/api\/(?:assets|attachments\/upload)\/|(?<!discord(?:app)?\.com)\/api\/webhooks\/)([^/?#\s'"]+)/gi,
        redactPath,
      )
      .replace(/(\/api\/debug-log\/)([^?#\s'"]+)/gi, redactPath)
      .replace(/(\/api\/hooks\/[^/?#\s'"]+\/)([^/?#\s'"]+)/gi, redactPath)
      .replace(/(https?:\/\/|wss?:\/\/)[^/\s'"?#]+@/gi, `$1${REDACTED}@`)
      // No scheme is asked for: `-dpostgres://me:SECRET@db` runs into the option before it.
      .replace(/(:\/\/(?!\[)[^/:@\s'"?#]*:)[^/\s'"?#]+@/g, `$1${REDACTED}@`)
      // A generated password may hold a raw `/`, `?` or `#`. A port cannot.
      .replace(
        /(:\/\/(?!\[)[^/:@\s'"?#]*:)(?!\d{1,5}(?:[/?#\s'"]|$)|\$\{|\[REDACTED\])[^\s'"@]{1,200}@/g,
        `$1${REDACTED}@`,
      )
      .replace(
        /([?&#])([^=&#\s'"]{1,200})=([^&#\s'"]*)/g,
        (match, sep: string, name: string, value: string) => {
          if (code && (!/^[\w.%~+-]{1,64}$/.test(name) || !/^[\w.%~+/-]{6}/.test(value)))
            return match;
          return isSensitiveQueryName(name) ? `${sep}${name}=${REDACTED}` : match;
        },
      )
  );
}

/** Hides every line but keeps the line breaks and a diff's marks, so that a patch stays one. */
const redactLines = (block: string) =>
  block.replace(/^(?![+ -]?-{4})([+ -]?).+$/gm, (_line, mark: string) => `${mark}${REDACTED}`);

/** A value after `NAME=`. It ends before a next one: `API_KEY=x,DEBUG=1`. */
const ASSIGNED_VALUE_RE =
  /"[^"]*"|'[^']*'|(?:(?!,[A-Za-z_][\w.[\]-]{0,80}=|\\"|<\/)[^\s"'`;)&|])+/y;

/** Where the word of `chars` that ends at `end` begins; -1 when no name can stand there. */
function nameStart(text: string, end: number, chars: RegExp, before: RegExp): number {
  let start = end;
  while (start > 0 && end - start <= 80 && chars.test(text[start - 1]!)) start -= 1;
  while (start < end && !/[A-Za-z_]/.test(text[start]!)) start += 1;
  if (start === end) return -1;
  // NUL parts the variables in `/proc/<pid>/environ`.
  if (start === 0 || text[start - 1] === "\0" || before.test(text[start - 1]!)) return start;
  // The mark of an added or removed line in a patch.
  const isMark = /[+-]/.test(text[start - 1]!) && (start === 1 || text[start - 2] === "\n");
  return isMark ? start : -1;
}

interface UnquotedSpan {
  readonly end: number;
  readonly lastLetter: number;
  readonly lastDigit: number;
  readonly lastCodeStop: number;
  readonly endsWithExt: boolean;
}

const NON_SECRET_PREFIX_RE = /^(?:[~.]?\/|[a-z][a-z0-9+.-]*:\/\/|\$|\[REDACTED\])/i;
const FILE_EXT_SUFFIX_RE = /\.[a-z]{1,4}(?::\d+)*$/i;

function scanUnquotedSpan(text: string, start: number, end: number): UnquotedSpan {
  let lastLetter = -1;
  let lastDigit = -1;
  let lastCodeStop = -1;
  for (let i = start; i < end; i += 1) {
    const code = text.charCodeAt(i);
    if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) lastLetter = i;
    else if (code >= 48 && code <= 57) lastDigit = i;
    else if (
      code === 123 ||
      code === 125 ||
      code === 40 ||
      code === 41 ||
      code === 60 ||
      code === 62 ||
      code === 36 ||
      code === 13 ||
      code === 10
    ) {
      lastCodeStop = i;
    }
  }
  return {
    end,
    lastLetter,
    lastDigit,
    lastCodeStop,
    endsWithExt: FILE_EXT_SUFFIX_RE.test(text.slice(Math.max(start, end - 32), end)),
  };
}

function looksLikeSecretSpan(text: string, start: number, span: UnquotedSpan): boolean {
  return (
    span.end - start >= 8 &&
    span.lastLetter >= start &&
    span.lastDigit >= start &&
    !span.endsWithExt &&
    !NON_SECRET_PREFIX_RE.test(text.slice(start, Math.min(span.end, start + 64)))
  );
}

/**
 * Hides the value of a sensitive `NAME=VALUE`, as inside `sh -c "OPENAI_API_KEY=... ..."` or after
 * another name: `--env=OPENAI_API_KEY=...`, `-c providers.x.api_key=...`. It goes from one `=` to
 * the next and looks back for the name, which costs far less than trying every word.
 */
function redactAssignments(text: string, code: boolean): string {
  let result = "";
  let done = 0;
  let unquoted: UnquotedSpan | undefined;
  for (let at = text.indexOf("="); at !== -1; at = text.indexOf("=", at + 1)) {
    const start = nameStart(text, at, /[\w-]/, /[\s"'`;(&|,{[=.:]/);
    if (start < done) continue;
    const name = text.slice(start, at);
    if (!isSensitiveEnvName(name)) continue;
    const valueStart = at + 1;
    const first = text[valueStart];
    if (first === undefined) continue;
    if (first === '"' || first === "'") {
      // `"password=" + x` or `["password=", "x"]`: the quote ends the text the name is in.
      if (start > 0 && text[start - 1] === first) continue;
      ASSIGNED_VALUE_RE.lastIndex = valueStart;
      const value = ASSIGNED_VALUE_RE.exec(text)?.[0];
      if (value === undefined) continue;
      const { quote, inner } = stripOuterQuotes(value);
      if (inner === REDACTED || isPlainValue(name, inner)) continue;
      if (
        code &&
        (/[{}()<>$\r\n]/.test(inner) || !(/^[A-Z0-9_]+$/.test(name) || looksLikeSecretValue(inner)))
      ) {
        continue;
      }
      result += text.slice(done, valueStart) + wrapWithQuote(quote, REDACTED);
      done = valueStart + value.length;
      at = done - 1;
      continue;
    }
    let span = unquoted !== undefined && valueStart < unquoted.end ? unquoted : undefined;
    if (span === undefined) {
      ASSIGNED_VALUE_RE.lastIndex = valueStart;
      const value = ASSIGNED_VALUE_RE.exec(text)?.[0];
      if (value === undefined) continue;
      span = scanUnquotedSpan(text, valueStart, valueStart + value.length);
      unquoted = span;
    }
    const len = span.end - valueStart;
    if (len === REDACTED.length && text.startsWith(REDACTED, valueStart)) continue;
    if (
      (len <= 10 && isPlainValue(name, text.slice(valueStart, span.end))) ||
      (/^secret$/i.test(name) &&
        isPlainValue(name, text.slice(valueStart, Math.min(span.end, valueStart + 8))))
    ) {
      continue;
    }
    if (
      code &&
      (span.lastCodeStop >= valueStart ||
        !(/^[A-Z0-9_]+$/.test(name) || looksLikeSecretSpan(text, valueStart, span)))
    ) {
      continue;
    }
    result += text.slice(done, valueStart) + REDACTED;
    done = span.end;
    at = done - 1;
  }
  return done === 0 ? text : result + text.slice(done);
}

/** The end of a name whose value is a secret itself; `credentials` or `auth` in code hold an object. */
const SETTING_RE =
  /(?:pass(?:word|wd|phrase)|[a-z]_pass|pwd|psk|secret|token|secret_key_base|client-key-data|(?:api|access|secret|private|preshared)[-_]?key)(?=(["']?(?:\s*(?:=>|:=|:\s*\w{1,20}\??\s+=(?=\s)|:)\s*|\s+=\s*|\s*=\s+)))/gi;
/** A bare word counts only at the end of its line: before a comma or bracket it is code. */
const SETTING_VALUE_RE =
  /"[^"\s]*"|'[^'\s]*'|[^\s"'`;)&|,}\]([<]+(?=["'`]|\s*$|[ \t]*[\r\n]|\s+[\w.-]+\s*[:=]|\s+EOF)/y;

/** Settings files and code: `api_key = "x"`, `password: x`, `'password' => 'x'`, `key := "x"`. */
function redactSettings(text: string): string {
  let result = "";
  let done = 0;
  let unquoted: UnquotedSpan | undefined;
  for (const match of text.matchAll(SETTING_RE)) {
    const end = match.index + match[0].length;
    const start = nameStart(text, end, /[\w.-]/, /[\s"'`;(&|,{[:]/);
    const name = text.slice(start, end);
    if (start < done || !(isSensitiveName(name) || /^pwd$/i.test(name))) continue;
    const from = end + match[1]!.length;
    const first = text[from];
    if (first === undefined) continue;
    if (first === '"' || first === "'") {
      SETTING_VALUE_RE.lastIndex = from;
      const value = SETTING_VALUE_RE.exec(text)?.[0];
      if (value === undefined) continue;
      const { quote, inner } = stripOuterQuotes(value);
      if (!looksLikeSecretValue(inner)) continue;
      result += text.slice(done, from) + wrapWithQuote(quote, REDACTED);
      done = from + value.length;
      continue;
    }
    let span = unquoted !== undefined && from < unquoted.end ? unquoted : undefined;
    if (span === undefined) {
      SETTING_VALUE_RE.lastIndex = from;
      const value = SETTING_VALUE_RE.exec(text)?.[0];
      if (value === undefined) continue;
      span = scanUnquotedSpan(text, from, from + value.length);
      unquoted = span;
    }
    if (!looksLikeSecretSpan(text, from, span)) continue;
    result += text.slice(done, from) + REDACTED;
    done = span.end;
  }
  return done === 0 ? text : result + text.slice(done);
}

/**
 * Where the name of a value is not simply in front of it. The value must look like a secret; with
 * `name`, that must be the name of one.
 */
const NAMED_VALUE_RES: ReadonlyArray<{
  readonly hint: string;
  /** The value is the end of the match. */
  readonly pattern: RegExp;
  /** The numbers of the groups that hold the value and its name. */
  readonly value: number;
  readonly name?: number;
}> = [
  // `<password>x</password>`, and `<key>Password</key><string>x</string>` in a plist.
  { hint: "</", pattern: /<([\w.:-]{3,60})>([^<>\s]+)(?=<\/\1>)/g, name: 1, value: 2 },
  {
    hint: "</key>",
    pattern: /<key>([\w.-]{3,80})<\/key>\s{0,40}<string>([^<>\s]+)(?=<\/string>)/g,
    name: 1,
    value: 2,
  },
  // `{"name":"DB_PASSWORD","value":"x"}`, the same in YAML and as attributes, in either order.
  {
    hint: "value",
    pattern:
      /\b(?:name|key)["']?\s{0,9}[:=]\s{0,9}["']?([\w.-]{3,80})["']?\s{0,40},?\s{0,40}["']?value["']?\s{0,9}[:=]\s{0,9}["']?([^\s"'<>,;}]+)/gi,
    name: 1,
    value: 2,
  },
  {
    hint: '"value"',
    pattern:
      /"value"\s{0,9}:\s{0,9}"([^\s"]+)(?="\s{0,40},\s{0,40}"(?:name|key)"\s{0,9}:\s{0,9}"([\w.-]{3,80})")/g,
    name: 2,
    value: 1,
  },
  // `define('DB_PASSWORD', 'x')`, `headers.set("X-Api-Key", "x")`.
  {
    hint: "(",
    pattern: /\(\s{0,9}(["'])([\w.-]{3,80})\1\s{0,9},\s{0,9}(["'])([^\s"']+)(?=\3)/g,
    name: 2,
    value: 4,
  },
  // A line of a table: `password    x`, `| password | x |`.
  {
    hint: "",
    pattern:
      /^[ \t|+-]{0,9}([\w.-]{3,80})(?: {2,}|\t+|[ \t]{0,40}\|[ \t]{0,40})([^\s|]+)(?=[ \t]{0,40}\|?[ \t]*$)/gm,
    name: 1,
    value: 2,
  },
  {
    hint: "ENV ",
    pattern: /^[+ \t-]{0,9}ENV +([A-Z][A-Z0-9_]{2,80}) +(\S+)$/gm,
    name: 1,
    value: 2,
  },
  {
    hint: "default",
    pattern:
      /\bvariable\s{1,9}"([\w-]{3,80})"\s{0,9}\{[^{}]{0,400}?\bdefault\s{0,9}=\s{0,9}"([^\s"]+)(?=")/g,
    name: 1,
    value: 2,
  },
  // `The password is x`, `invalid api key 'x'`.
  {
    hint: "",
    pattern:
      /\b(?:pass(?:word|phrase)|(?:api|access|secret)[ _-]?key|token|secret)(?: is:? ["'`]?| ["'`])([^\s"'`,;<>]*[^\s"'`,;<>.])/gi,
    value: 1,
  },
  { hint: ";", pattern: /;\s{0,9}pwd\s{0,9}=\s{0,9}([^\s"';]+)/gi, value: 1 },
  { hint: "AUTH ", pattern: /\bAUTH (?:PLAIN|LOGIN) ([A-Za-z0-9+/=]+)/g, value: 1 },
];

function redactNamedValues(text: string): string {
  if (!SENSITIVE_HINT_RE.test(text)) return text;
  let result = text;
  for (const rule of NAMED_VALUE_RES) {
    if (!result.includes(rule.hint)) continue;
    result = result.replace(rule.pattern, (match: string, ...groups: Array<string>) => {
      const value = groups[rule.value - 1]!;
      if (!looksLikeSecretValue(value)) return match;
      if (rule.name !== undefined) {
        // Two names next to each other are a list of fields.
        if (!isSensitiveEnvName(groups[rule.name - 1]!) || isSensitiveEnvName(value)) return match;
      }
      return `${match.slice(0, match.length - value.length)}${REDACTED}`;
    });
  }
  return result;
}

/**
 * Replaces the value of a flag. When it stays, the search goes on inside it: in
 * `bash -lc "tool --password x"` the value of `-lc` is a whole command.
 */
function replaceFlagValues(
  text: string,
  pattern: RegExp,
  replace: (match: string, prefix: string, flag: string, sep: string, value: string) => string,
): string {
  let result = "";
  let done = 0;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const [whole, prefix, flag, sep, value] = match;
    const shown = replace(whole, prefix!, flag!, sep!, value!);
    if (shown === whole) {
      pattern.lastIndex = match.index + prefix!.length + flag!.length;
      continue;
    }
    result += text.slice(done, match.index) + shown;
    done = match.index + whole.length;
  }
  return done === 0 ? text : result + text.slice(done);
}

/** With `code`, a word after `token=` must look like a secret: in source text it is mostly a variable. */
function sanitizeInlineSecrets(text: string, code = false): string {
  let result = text.replace(PEM_PRIVATE_KEY_RE, (block) => (code ? redactLines(block) : REDACTED));
  result = redactUrls(result, code);

  // Redact sensitive HTTP headers (including inside nested shell strings or error text).
  result = result
    .replace(
      INLINE_SENSITIVE_HEADER_RE,
      (
        match: string,
        name: string,
        sep: string,
        scheme: string | undefined,
        space: string | undefined,
        value: string,
      ) => {
        if (code && !looksLikeSecretValue(value)) return match;
        return `${name}${sep}${scheme ? `${scheme}${space ?? " "}` : ""}${REDACTED}`;
      },
    )
    .replace(INLINE_COOKIE_HEADER_RE, (match, name: string, sep: string, value: string) =>
      code && !value.includes("=") ? match : `${name}${sep}${REDACTED}`,
    );

  // Redact standalone Bearer/DPoP/Basic credentials without mangling prose like "basic validation".
  result = result
    .replace(BEARER_OR_DPOP_SCHEME_RE, (match, scheme: string, space: string, value: string) =>
      (code ? looksLikeSecretValue(value) : looksLikeBearerToken(value))
        ? `${scheme}${space}${REDACTED}`
        : match,
    )
    .replace(BASIC_SCHEME_RE, (match, scheme: string, space: string, value: string) =>
      looksLikeBasicCredential(value) ? `${scheme}${space}${REDACTED}` : match,
    );

  result = redactNamedValues(redactSettings(redactAssignments(result, code)));
  result = result
    // How servers quote a refused key: `Incorrect API key provided: x`.
    .replace(
      /\b(API[ _-]?key(?: provided)?\s*:\s*)([^\s"',;]{7,}[^\s"',;.])/gi,
      (match, words: string, value: string) =>
        looksLikeSecretValue(value) || value.includes("*") ? `${words}${REDACTED}` : match,
    )
    .replace(
      /(?<![\w-])(PASSWORD|IDENTIFIED(?:\s+WITH\s+\S{1,40})?\s+BY)(\s+)(?:'[^']+'|"[^"]+")/gi,
      (_match, words: string, space: string) => `${words}${space}'${REDACTED}'`,
    )
    .replace(/(ConvertTo-SecureString\s+(?:-String\s+)?)(["'])[^"'$]+\2/gi, `$1$2${REDACTED}$2`)
    // A password's hash, as in `/etc/shadow` and `.htpasswd`.
    .replace(
      /\$(?:apr1|[156y]|2[aby]|argon2(?:id?|d))\$[\w./$=,+-]{1,80}\$[\w./+=]{20,}/g,
      REDACTED,
    )
    .replace(/\b((?:requirepass|masterauth)\s+)[^\s"']+/g, `$1${REDACTED}`)
    .replace(/\b(machine\s+\S+\s+login\s+\S+\s+password\s+)(?:(?!\\")[^\s"'])+/g, `$1${REDACTED}`);
  // PostgreSQL `.pgpass` entries: `hostname:port:database:username:password`.
  if (result.includes(":")) result = result.replace(PGPASS_RE, `$1$2${REDACTED}`);

  // A secret on its way into another program: `echo SECRET | docker login --password-stdin`.
  if (/\||<<</.test(result))
    result = result
      .replace(
        /\b((?:echo|printf)\s+(?:-[neE]+\s+)?(?:(["']?)%s(?:\\n)?\2\s+)?)("[^"$]+"|'[^']+'|[^\s"'|$;&<>()-][^\s|;&<>()]*)(?=\s*\|([^|;&]{0,400}))/g,
        (match, start: string, _format: string | undefined, rawValue: string, reader: string) => {
          const { quote, inner } = stripOuterQuotes(rawValue);
          const pair = /^\s*base64\b/.test(reader) && /^[^\s:]+:[^\s:/]{6,}$/.test(inner);
          if (!pair && !READS_SECRET_FROM_INPUT.test(reader)) return match;
          return `${start}${wrapWithQuote(quote, REDACTED)}`;
        },
      )
      .replace(
        /((?<!["'])<<<\s*)("[^"$]+"|'[^']+'|[^\s"'$|;&]+)/g,
        (match, arrow: string, rawValue: string, at: number, whole: string) => {
          const reader = whole
            .slice(Math.max(0, at - 400), at)
            .split(/[|;&]/)
            .at(-1)!;
          return READS_SECRET_FROM_INPUT.test(reader)
            ? `${arrow}${wrapWithQuote(stripOuterQuotes(rawValue).quote, REDACTED)}`
            : match;
        },
      );

  // Redact inline `--secret-flag=value` and `-secret-flag=value` forms.
  const hasFlags = /(?:^|[\s"'`;(&|])-/.test(result);
  if (hasFlags && result.includes("="))
    result = replaceFlagValues(
      result,
      /(^|[\s"'`;(&|])(--?[A-Za-z][A-Za-z0-9_.-]*)(=)("[^"]*"|'[^']*'|[^\s"'`;)&|]+)/g,
      (match, prefix, flag, _equals, rawValue) => {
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
        if (!isSensitiveName(stripped) || inner === REDACTED || isPlainValue(stripped, inner)) {
          return match;
        }
        return `${prefix}${flag}=${wrapWithQuote(quote, REDACTED)}`;
      },
    );

  // Redact inline space-separated `--secret-flag value` inside nested shell commands.
  if (hasFlags)
    result = replaceFlagValues(
      result,
      /(^|[\s"'`;(&|])(--[A-Za-z][A-Za-z0-9_.-]*|-[A-Za-z]{2,}[A-Za-z0-9_.-]*)(\s+)("[^"]*"|'[^']*'|[^\s"'`;)&|<>-][^\s"'`;)&|<>]*)/g,
      (match, prefix, flag, space, rawValue) => {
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
        if (!isSensitiveName(stripped) || inner === REDACTED || isPlainValue(stripped, inner)) {
          return match;
        }
        return `${prefix}${flag}${space}${wrapWithQuote(quote, REDACTED)}`;
      },
    );

  // Redact JSON string properties whose keys look like credentials or tokens.
  if (/"\s*:/.test(result))
    result = result.replace(
      /("(?:\\.|[^"\\]){1,80}")(\s*:\s*)"((?:\\.|[^"\\])*)"/g,
      (match, quotedKey: string, sep: string, value: string) => {
        const key = quotedKey.slice(1, -1);
        if (!isSensitiveName(key) || value === REDACTED) return match;
        // `kind ? "token" : "none"`, and what a form says about its password field.
        if (code && (/^\s/.test(sep) || /\s|^.{0,5}$/.test(value))) return match;
        return `${quotedKey}${sep}"${REDACTED}"`;
      },
    );

  if (/"\s*[:,]|',/.test(result))
    result = result
      .replace(/("([\w.-]{1,80})"\s*:\s*)\d{4,}(?![\w.])/g, (match, start: string, key: string) =>
        isSensitiveName(key) ? `${start}"${REDACTED}"` : match,
      )
      // The same inside a quoted word, where the quotes carry a backslash.
      .replace(
        /(\\"([\w.-]{1,80})\\"\s*:\s*\\")((?:(?!\\")[^"])+)(?=\\")/g,
        (match, start: string, key: string, value: string) =>
          !isSensitiveName(key) || value === REDACTED ? match : `${start}${REDACTED}`,
      )
      // A command as a list of words: `["--password","x"]`.
      .replace(
        /(["'])(--?[A-Za-z][\w.-]{0,80})(\1\s*,\s*\1)([^"'\\]+)(?=\1)/g,
        (match, quote: string, flag: string, sep: string, value: string) => {
          const name = flag.replace(/^-+/, "");
          return !isSensitiveName(name) || value.startsWith("-") || isPlainValue(name, value)
            ? match
            : `${quote}${flag}${sep}${REDACTED}`;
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

/** How many characters part two words here: a blank, or the backslash that joins two lines. */
function spaceAt(text: string, at: number): number {
  const ch = text[at];
  if (ch === " " || ch === LINE_BREAK || ch === "\t" || ch === "\r" || ch === "\n") return 1;
  if (ch !== "\\") return 0;
  return text[at + 1] === "\n" ? 2 : text[at + 1] === "\r" && text[at + 2] === "\n" ? 3 : 0;
}

function splitCommandPreservingQuotes(command: string): Array<CommandPart> {
  const parts: Array<CommandPart> = [];
  let index = 0;
  while (index < command.length) {
    let end = index;
    for (let width = spaceAt(command, end); width > 0; width = spaceAt(command, end)) end += width;
    if (end > index) {
      parts.push({ isSpace: true, value: command.slice(index, end) });
      index = end;
      continue;
    }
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
      if (spaceAt(command, end) > 0) break;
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

/**
 * The program a word names: `/usr/bin/mysql`. Text and shells also put it right behind a mark:
 * "`mysql", `x=$(mysql`, `cd a&&mysql`, `!mysql`, `C:\>mysql`, `<code>mysql`, a patch's `+mysql`.
 */
function commandBasename(token: string): string {
  // The end is enough: a word may be a whole file, and no program has so long a name.
  const end = stripOuterQuotes(token).inner.slice(-64);
  return end
    .slice(end.search(/[^/\\`(;&|>]*$/))
    .replace(/^[!@+-]/, "")
    .toLowerCase();
}

function collapseControlChars(text: string): string {
  let out = "";
  let inControl = false;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      if (!inControl) {
        // A break after a backslash joins two lines into one command.
        out += code === 0x0a && text[i - 1] !== "\\" ? LINE_BREAK : " ";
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
  const plain = command.includes(ESC) ? command.replace(ANSI_ESCAPE_RE, "") : command;
  const shown = hideAlsoInEscapedText(
    plain,
    (text) => redactCommand(namesProgram(text) ? redactWordLists(text) : text, 0),
    sanitizeDiagnosticText,
  );
  return collapseControlChars(shown).replaceAll(LINE_BREAK, " ");
}

/** `<code>mysql` is no redirect. */
const OPERATOR_RE = /^(?:&&|\|\|?&?|;;?|&|\d*(?:>|<(?!\w+>\w)).*)$/;
/** Stands for a line break until the command is walked, so that a rule ends with its line. */
const LINE_BREAK = "\u2028";

/** What came before the current word in one command of a line. */
interface CommandContext {
  program: string;
  /** The program's first word that is neither an option nor may be an option's value. */
  subcommand: string;
  words: Array<string>;
  /** `docker run`: a number after `-p` is a port here, also after a name such as `mysql`. */
  mapsPorts: boolean;
}

/** Quotes in quotes; a text of nothing but quotes would go on for as long as it is. */
const MAX_QUOTED_DEPTH = 8;

const newContext = (): CommandContext => ({
  program: "",
  subcommand: "",
  words: [],
  mapsPorts: false,
});

/** Keep ambiguous option values out of the subcommand slot. A switch like
 * `cargo -v` or a flag with its value attached leaves the next word free. */
function mayTakeOptionValue(program: string, word: string | undefined): boolean {
  if (!word?.startsWith("-") || word.includes("=") || word === "--") return false;
  switch (program) {
    case "cargo":
      return !/^(?:-v+|-q|--verbose|--quiet|--offline|--locked|--frozen)$/.test(word);
    case "bw":
      return !/^(?:--raw|--quiet|--nointeraction|--pretty)$/.test(word);
    case "rabbitmqctl":
      return !/^(?:-q|--quiet|-s|--silent|--longnames)$/.test(word);
    default:
      return true;
  }
}

/** Hides a word, or with `value` only the part of it that is its second group. */
function redactWord(part: CommandPart, value?: RegExp): boolean {
  // The end of a command written as `code` in a message stays, or the text after it reads as code.
  const [, word, codeEnd] = /^([^`]*?)(`[.,;:)]*)?$/.exec(part.value) ?? ["", part.value, ""];
  const { quote, inner } = stripOuterQuotes(word!);
  const match = value?.exec(inner);
  if (inner.length === 0 || (value !== undefined && !match)) return false;
  const kept = match ? match[1]! : "";
  const rest = match ? inner.slice(match.index + match[0].length) : "";
  part.value = `${wrapWithQuote(quote, `${kept}${REDACTED}${rest}`)}${codeEnd ?? ""}`;
  return true;
}

const isPortMapping = (value: string) =>
  /^(?:[\d.]+:)?\d{0,5}(?:-\d+)?(?::\d{1,5}(?:-\d+)?)?(?:\/(?:tcp|udp))?$/.test(value);

/** Common commands that carry no secret flag of their own; starting one ends an earlier command's context. */
const OTHER_PROGRAMS: ReadonlySet<string> = new Set([
  "awk",
  "cat",
  "chmod",
  "chown",
  "clang",
  "cp",
  "diff",
  "ffmpeg",
  "find",
  "gcc",
  "go",
  "grep",
  "head",
  "javac",
  "kill",
  "ln",
  "ls",
  "lsof",
  "make",
  "mkdir",
  "mktemp",
  "mv",
  "nc",
  "node",
  "patch",
  "ping",
  "ps",
  "pytest",
  "python",
  "python3",
  "rg",
  "rm",
  "rsync",
  "rustc",
  "scp",
  "sed",
  "sftp",
  "sort",
  "ssh",
  "tail",
  "tar",
  "uname",
  "wc",
]);

/**
 * Notes the word at `t` and hides what only this program takes as a secret there, such as the
 * `-p` of `docker login`. Returns the index of the last word it hid, or -1.
 */
function redactProgramArgument(
  context: CommandContext,
  parts: Array<CommandPart>,
  tokenIndices: ReadonlyArray<number>,
  t: number,
  depth = 0,
  withCache?: Map<RegExp, boolean>,
): number {
  const token = parts[tokenIndices[t]!]!.value;
  if (OPERATOR_RE.test(token)) {
    if (!/^\d*[<>]/.test(token)) Object.assign(context, newContext());
    return -1;
  }
  const { inner } = stripOuterQuotes(token);
  // A command for another program to run: `ssh host "mongosh -p SECRET"`. Its end may be on another line.
  const quoted = /^([^"']*["'])([^]*\s[^]*?)(["'][\])},;.:]*|[),;.:]*)$/.exec(token);
  if (quoted && depth < MAX_QUOTED_DEPTH && namesProgram(quoted[2]!)) {
    parts[tokenIndices[t]!]!.value =
      `${quoted[1]}${redactProgramArguments(quoted[2]!, depth + 1)}${quoted[3]}`;
  }
  const program = isUrlToken(inner) ? "" : commandBasename(token).replace(/\.exe$/, "");
  const wordAt = (index: number) =>
    index < tokenIndices.length ? parts[tokenIndices[index]!]! : undefined;
  const isValue = (part: CommandPart | undefined): part is CommandPart =>
    part !== undefined && !OPERATOR_RE.test(part.value);

  let last = -1;
  if (CONTAINER_PROGRAMS.has(context.program) && /^(?:run|create)$/.test(inner)) {
    context.mapsPorts = true;
  }
  // The process may be a shell, timeout, sudo, or env, so any later word can be the program.
  // A word right after an option is its value: `docker run --name mysql -p3306:3306`.
  const isProgram = SECRET_ARGUMENTS.has(program) || SETTING_PROGRAMS.has(program);
  const inRegistryLogin =
    CONTAINER_PROGRAMS.has(context.program) && /^(?:login|registry)$/.test(context.subcommand);
  if (isProgram && !/^--?name$/.test(context.words.at(-1) ?? "")) {
    if (!inRegistryLogin) {
      context.program = program;
      context.subcommand = "";
    }
  } else if (
    context.program &&
    context.subcommand &&
    !inRegistryLogin &&
    OTHER_PROGRAMS.has(program) &&
    (!inner.includes("/") || /^(?:\/usr)?\/(?:local\/)?s?bin\//.test(inner)) &&
    !context.words.at(-1)?.startsWith("-")
  ) {
    Object.assign(context, newContext());
  } else if (!inner.startsWith("-") && !context.subcommand) {
    if (
      !mayTakeOptionValue(context.program, context.words.at(-1)) &&
      !(context.program === "cargo" && inner.startsWith("+"))
    ) {
      context.subcommand = inner;
    }
  }

  for (const rule of SECRET_ARGUMENTS.get(context.program) ?? []) {
    const match = rule.word.exec(inner);
    if (!match) continue;
    if (rule.subcommand && context.subcommand !== "" && context.subcommand !== inner) continue;
    if (rule.after && !context.words.some((word) => rule.after!.test(word))) continue;
    if (rule.with) {
      let hasWith = withCache?.get(rule.with);
      if (hasWith === undefined) {
        hasWith = tokenIndices.some((index) => rule.with!.test(parts[index]!.value));
        withCache?.set(rule.with, hasWith);
      }
      if (!hasWith) continue;
    }
    if (match[2] !== undefined) {
      if (context.mapsPorts && isPortMapping(match[2])) continue;
      if (redactWord(parts[tokenIndices[t]!]!, rule.word)) last = Math.max(last, t);
      continue;
    }
    const positional = rule.positional === true || (rule.skip ?? 0) > 0;
    let target = t + 1;
    let afterEndOfOptions = false;
    for (let left = rule.skip ?? 0; ; target += 1) {
      const word = wordAt(target);
      if (!isValue(word)) break;
      const { inner: wordInner } = stripOuterQuotes(word.value);
      if (positional && !afterEndOfOptions) {
        if (wordInner === "--") {
          afterEndOfOptions = true;
          continue;
        }
        if (wordInner.startsWith("-")) {
          if (
            rule.valueOptions !== undefined &&
            !wordInner.includes("=") &&
            rule.valueOptions.test(wordInner)
          ) {
            if (!isValue(wordAt(target + 1))) break;
            target += 1;
          }
          continue;
        }
      }
      if (left > 0) {
        left -= 1;
        continue;
      }
      // A missing value: `mongosh -p --host db` asks for the password.
      if (!afterEndOfOptions && wordInner.startsWith("-") && context.program !== "sshpass") break;
      if (context.mapsPorts && isPortMapping(wordInner)) break;
      if (redactWord(word, rule.value)) last = Math.max(last, positional ? t : target);
      break;
    }
  }

  // `aws configure set NAME SECRET`, `git config github.token SECRET`, fish's `set -gx NAME SECRET`.
  const takesSettings =
    context.program === "setenv" ||
    context.program === "setx" ||
    (SETTING_PROGRAMS.has(context.program) &&
      /^(?:set|setenv|config|configure|secrets)$/.test(context.subcommand)) ||
    (context.words.at(-2) === "set" && /^-[a-zA-Z]*x[a-zA-Z]*$/.test(context.words.at(-1)!));
  if (last === -1 && takesSettings && /^[\w./:@]([\w./:@-]*)$/.test(inner)) {
    const value = wordAt(t + 1);
    if (
      isSensitiveEnvName(inner.split(/[./:]/).at(-1)!) &&
      // Git's `user.signingkey` names a key.
      !/^user\.signingkey$/i.test(inner) &&
      isValue(value) &&
      !value.value.startsWith("-") &&
      redactWord(value)
    ) {
      last = t + 1;
    }
  }

  // Enough for one command; a prompt among the arguments may run to thousands of words.
  if (context.words.push(inner) > 64) context.words.shift();
  if (token.endsWith(";")) Object.assign(context, newContext());
  return last;
}

/** The program rules alone, for a command quoted in an error or a log line. */
function redactProgramArguments(line: string, depth = 0): string {
  const parts = splitCommandPreservingQuotes(line);
  const tokenIndices = parts.flatMap((part, index) => (part.isSpace ? [] : [index]));
  const context = newContext();
  const withCache = new Map<RegExp, boolean>();
  for (let t = 0; t < tokenIndices.length; t += 1) {
    t = Math.max(t, redactProgramArgument(context, parts, tokenIndices, t, depth, withCache));
  }
  return parts.map((part) => part.value).join("");
}

const programNames = (names: Iterable<string>) => `(?:${[...new Set(names)].join("|")})(?:\\.exe)?`;
const programWord = (names: Iterable<string>) =>
  new RegExp(`(?:^|[^\\w.-]|^[+-])${programNames(names)}["']?[\\s,]`, "im");
const SECRET_PROGRAM_RE = programWord(SECRET_ARGUMENTS.keys());
const SETTING_PROGRAM_RE = programWord([...SETTING_PROGRAMS, "set"]);

/** Whether a rule of a program could apply. A setting counts by its name, so it must hold one. */
const namesProgram = (text: string) =>
  SECRET_PROGRAM_RE.test(text) || (SENSITIVE_HINT_RE.test(text) && SETTING_PROGRAM_RE.test(text));

function redactCommand(command: string, depth: number): string {
  // Collapse control characters (including NULs and newlines from /proc/cmdline).
  const normalized = collapseControlChars(command);
  if (normalized.length === 0) return "";

  const parts = splitCommandPreservingQuotes(normalized);
  const tokenIndices: Array<number> = [];
  for (let i = 0; i < parts.length; i += 1) {
    if (!parts[i]!.isSpace) tokenIndices.push(i);
  }

  const context = newContext();
  const withCache = new Map<RegExp, boolean>();

  for (let t = 0; t < tokenIndices.length; t += 1) {
    const at = tokenIndices[t]!;
    if (at > 0 && parts[at - 1]!.value.includes(LINE_BREAK)) Object.assign(context, newContext());
    const part = parts[at]!;
    const token = part.value;

    // Split only shell bodies, never arbitrary prose.
    if (/^-[a-zA-Z]*c$/.test(token) && t + 1 < tokenIndices.length) {
      const body = parts[tokenIndices[t + 1]!]!;
      const { quote, inner } = stripOuterQuotes(body.value);
      if (quote && /[ \u2028]/.test(inner)) {
        body.value = wrapWithQuote(quote, depth < 3 ? redactCommand(inner, depth + 1) : REDACTED);
        t++;
        continue;
      }
    }

    const hidden = redactProgramArgument(context, parts, tokenIndices, t, 0, withCache);
    if (hidden >= t) {
      t = hidden;
      continue;
    }

    // Inline env assignment: `OPENAI_API_KEY=sk-...`, `PGPASSWORD=...`, `MYSQL_PWD=...`, `STRIPE_KEY=...`
    // Leave comma-separated lists like `A_KEY=x,B_KEY=y` to `redactAssignments` so each pair is handled on its own.
    const envMatch = /^([A-Za-z_][A-Za-z0-9_]*)=(.+)$/.exec(token);
    if (envMatch && !envMatch[2]!.includes(",") && isSensitiveEnvName(envMatch[1]!)) {
      const { quote, inner } = stripOuterQuotes(envMatch[2]!);
      if (isPlainValue(envMatch[1]!, inner)) continue;
      part.value = `${envMatch[1]}=${wrapWithQuote(quote, REDACTED)}`;
      continue;
    }

    // `--flag=value` or `-flag=value`
    const eqFlagMatch = /^(--?[A-Za-z][A-Za-z0-9_.-]*)=(.+)$/.exec(token);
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
      } else if (isSensitiveName(stripped) && !isPlainValue(stripped, inner)) {
        part.value = `${flag}=${wrapWithQuote(quote, REDACTED)}`;
      }
      continue;
    }

    // Space-separated flag + value pairs
    if (t + 1 >= tokenIndices.length) continue;
    const nextPart = parts[tokenIndices[t + 1]!]!;
    if (OPERATOR_RE.test(nextPart.value)) continue;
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
      if (context.program !== "curl" && /^\d+:\d+$/.test(nextInner)) continue;
      const redacted = redactUserColonSecret(nextInner);
      if (redacted !== nextInner) {
        nextPart.value = wrapWithQuote(nextQuote, redacted);
        t += 1;
      }
      continue;
    }

    if (
      token === "-b" &&
      /^(?:session|sid|token|auth|jwt|csrf|__host-|__secure-)[^=]*=.+/i.test(nextInner)
    ) {
      nextPart.value = wrapWithQuote(nextQuote, REDACTED);
      t += 1;
      continue;
    }

    // Multi-char flag (`--token`, `-password`, `--api-key`, etc.) followed by a non-flag value.
    if (/^(?:--[A-Za-z][A-Za-z0-9_.-]*|-[A-Za-z]{2,}[A-Za-z0-9_.-]*)$/.test(token)) {
      const stripped = token.replace(/^-+/, "");
      if (
        isSensitiveName(stripped) &&
        nextInner.length > 0 &&
        !nextInner.startsWith("-") &&
        !isPlainValue(stripped, nextInner)
      ) {
        nextPart.value = wrapWithQuote(nextQuote, REDACTED);
        t += 1;
      }
    }
  }

  return sanitizeInlineSecrets(
    parts
      .map((part) => part.value)
      .join("")
      .replaceAll(LINE_BREAK, " "),
  );
}

/** Whether a field of a tool call or a variable holds a secret, going by its name. */
export const isSecretField = (name: string, value: string): boolean =>
  isSensitiveEnvName(name) && !isPlainValue(name, value);

/**
 * For a chat that someone else reads: prose, source code, patches and output. Ordinary code stays
 * as it is, and no line is added or removed.
 */
export function hideSecretsFromReaders(text: string): string {
  if (text.length < 6) return text;
  return withAnsiHandled(text, (input) => {
    const hide = (part: string) => sanitizeInlineSecrets(redactQuotedCommands(part), true);
    const hideAll = (part: string) => {
      const whole = hide(part);
      if (whole === part || countLines(whole) === countLines(part)) return whole;
      return part.replace(PEM_PRIVATE_KEY_RE, redactLines).replace(/[^\r\n]+/g, hide);
    };
    return hideAlsoInEscapedText(input, hideAll, hideSecretsFromReaders);
  });
}

const countLines = (text: string) => text.split("\n").length;

/** One command per line; a backslash at the end of a line joins the next one to it. */
const redactQuotedCommands = (text: string) =>
  namesProgram(text)
    ? redactWordLists(text).replace(/[^\r\n]+(?:(?<=\\)\r?\n[^\r\n]+)*/g, (line) =>
        redactProgramArguments(line),
      )
    : text;

const LISTED_PROGRAM_RE = new RegExp(
  `(["'])(?:[^"'\\s]*[/\\\\])?${programNames([...SECRET_ARGUMENTS.keys(), ...SETTING_PROGRAMS])}\\1(?=\\s*,)`,
  "gi",
);
const LISTED_WORD_RE = /(\s*,\s*(?:(["'])args\2\s*:\s*)?\[?\s*(["']))((?:(?!\3)[^\\\r\n]|\\.)*)\3/y;

/** A command as a list of words: `["docker","login","-p","x"]`, `spawn("docker", ["login", ...])`. */
function redactWordLists(text: string): string {
  let result = "";
  let done = 0;
  LISTED_PROGRAM_RE.lastIndex = 0;
  for (let match = LISTED_PROGRAM_RE.exec(text); match; match = LISTED_PROGRAM_RE.exec(text)) {
    const parts: Array<CommandPart> = [{ isSpace: false, value: match[0].slice(1, -1) }];
    const starts = [match.index + 1];
    const words = [parts[0]!.value];
    let end = LISTED_PROGRAM_RE.lastIndex;
    while (parts.length < 64) {
      LISTED_WORD_RE.lastIndex = end;
      const word = LISTED_WORD_RE.exec(text);
      if (!word) break;
      starts.push(end + word[1]!.length);
      parts.push({ isSpace: false, value: word[4]! });
      words.push(word[4]!);
      end = LISTED_WORD_RE.lastIndex;
    }
    const indices = parts.map((_part, index) => index);
    const context = newContext();
    for (let t = 0; t < parts.length; t += 1) {
      t = Math.max(t, redactProgramArgument(context, parts, indices, t));
    }
    for (const [index, part] of parts.entries()) {
      if (part.value === words[index]) continue;
      result += text.slice(done, starts[index]) + part.value;
      done = starts[index]! + words[index]!.length;
    }
    LISTED_PROGRAM_RE.lastIndex = end;
  }
  return done === 0 ? text : result + text.slice(done);
}

/** What a quoted text with escapes says, and how it is written again. */
const ESCAPED_TEXTS: ReadonlyArray<{
  readonly hint: RegExp;
  readonly quoted: RegExp;
  readonly read: (quoted: string) => string | undefined;
  readonly write: (text: string) => string;
}> = [
  {
    // A script of several lines: `bash -c "..."` or `ssh host "..."`, where `\"` stands for a quote.
    hint: /(?:\s-[a-zA-Z]{0,6}c|\bssh\s[^"'\r\n]{1,120})\s"/,
    quoted: /(?<=(?:\s-[a-zA-Z]{0,6}c|\bssh\s[^"'\r\n]{1,120})\s)"[^"\\]*(?:\\[^][^"\\]*)*"?/g,
    read: (quoted) =>
      /[\r\n]/.test(quoted) && quoted.includes('\\"') && /[^\\]"$/.test(quoted)
        ? quoted.slice(1, -1).replaceAll('\\"', '"')
        : undefined,
    write: (text) => `"${text.replaceAll('"', '\\"')}"`,
  },
  {
    // JSON and most languages: `\"` for a quote, `\n` for a line break.
    hint: /\\/,
    // The last quote is optional: one that never closes is passed once, not tried again at each `"`.
    quoted: /"[^"\\\r\n]*(?:\\.[^"\\\r\n]*)*"?/g,
    read: (quoted) => {
      if (!quoted.includes("\\")) return undefined;
      try {
        return JSON.parse(quoted) as string;
      } catch {
        return undefined;
      }
    },
    write: (text) => JSON.stringify(text),
  },
  {
    // The shell: `'\''` or `'"'"'` for a quote.
    hint: /'(?:\\'|"'")'/,
    quoted: /'[^']*(?:'(?:\\'|"'")'[^']*)+'/g,
    read: (quoted) => quoted.slice(1, -1).replace(/'(?:\\'|"'")'/g, "'"),
    write: (text) => `'${text.replaceAll("'", "'\\''")}'`,
  },
];

/**
 * The rules see a text in quotes the way its reader will, at every depth: a command inside JSON
 * inside JSON is a command. Such a text is put aside while `hide` goes over what is around it.
 */
function hideAlsoInEscapedText(
  text: string,
  hide: (text: string) => string,
  hideInside: (inner: string) => string,
): string {
  const aside: Array<string> = [];
  let outside = text;
  for (const { hint, quoted, read, write } of ESCAPED_TEXTS) {
    if (!hint.test(outside) || text.includes(ASIDE)) continue;
    outside = outside.replace(quoted, (whole) => {
      const inner = whole.length < 8 ? undefined : read(whole);
      if (inner === undefined || inner.includes(ASIDE)) return whole;
      const shown = hideInside(inner);
      const written = shown === inner ? whole : write(shown);
      // One word may be the value of what stands before it.
      if (!/\s/.test(inner)) return written;
      return `"${ASIDE}${aside.push(written) - 1}${ASIDE}"`;
    });
  }
  const result = hide(outside);
  return aside.length === 0
    ? result
    : result.replace(ASIDE_RE, (_mark, index: string) => aside[Number(index)]!);
}

/** From the private use area, so that no text carries it. */
const ASIDE = "\u{e000}";
const ASIDE_RE = /"\u{e000}(\d+)\u{e000}"/gu;

/**
 * Redacts secret-looking tokens, URL credentials, headers, and argv fragments
 * from diagnostic messages and trace failure causes while preserving line breaks
 * and non-secret diagnostic detail.
 */
export function sanitizeDiagnosticText(text: string): string {
  if (text.length < 6) return text;
  return withAnsiHandled(text, (input) => {
    // An id or a plain word, as most fields of a log record are.
    if (!/[\s=:@/,$]/.test(input)) return input.replace(KNOWN_TOKEN_RE, REDACTED);
    return hideAlsoInEscapedText(
      input,
      (part) => sanitizeInlineSecrets(redactQuotedCommands(part)),
      sanitizeDiagnosticText,
    );
  });
}

/** The same for a log record. Copies only what holds a secret; other values are returned as they came. */
export function sanitizeDiagnosticValue(value: unknown, key?: string): unknown {
  if (typeof value === "string") {
    return key !== undefined && isSecretField(key, value)
      ? REDACTED
      : sanitizeDiagnosticText(value);
  }
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    let copy: Array<unknown> | undefined;
    for (let index = 0; index < value.length; index += 1) {
      const item = sanitizeDiagnosticValue(value[index], key);
      if (item !== value[index]) (copy ??= [...value])[index] = item;
    }
    const items = copy ?? value;
    if (items.length >= 2 && items.every((item): item is string => typeof item === "string")) {
      const serialized = JSON.stringify(items);
      const scrubbed = sanitizeDiagnosticText(serialized);
      if (scrubbed !== serialized) {
        try {
          const parsed: unknown = JSON.parse(scrubbed);
          if (Array.isArray(parsed)) return parsed;
        } catch {
          // Keep the per-item copy if JSON re-parsing ever fails.
        }
      }
    }
    return items;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  const record = value as Record<string, unknown>;
  let copy: Record<string, unknown> | undefined;
  for (const name of Object.keys(record)) {
    const item = sanitizeDiagnosticValue(record[name], name);
    if (item !== record[name]) (copy ??= { ...record })[name] = item;
  }
  return copy ?? value;
}

/**
 * The start of a prompt as a title. A title shows in lists, alerts and window titles, long after
 * the key in the prompt was meant for one agent. Secrets go before the cut: half a key no longer
 * looks like one. An emoji at the cut is left out whole.
 */
export const titleFromText = (text: string, length: number): string =>
  sanitizeDiagnosticText(text.trim().slice(0, 4_000))
    .slice(0, length)
    .replace(/[\ud800-\udbff]$/, "")
    .trim();
