const MIN_ENCODED_BYTES = 6;
const MIN_SHIFTED_BASE64_BYTES = 11;

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => "%" + ch.charCodeAt(0).toString(16).toUpperCase(),
  );
}

function escapeJsonAscii(text: string): string {
  return text.replace(
    /[\u0080-\uffff]/g,
    (ch) => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"),
  );
}

function secretVariants(value: string): Buffer[] {
  const raw = Buffer.from(value, "utf8");
  if (raw.length === 0) return [];
  const seen = new Set<string>();
  const out: Buffer[] = [];
  const addBuf = (buf: Buffer) => {
    if (buf.length === 0) return;
    const key = buf.toString("latin1");
    if (seen.has(key)) return;
    seen.add(key);
    out.push(buf);
  };
  const addText = (text: string) => {
    if (text.length > 0) addBuf(Buffer.from(text, "utf8"));
  };

  addBuf(raw);

  // JSON-escaped forms (UTF-8, slash-escaped, and ASCII \uXXXX lower/upper).
  const jsonEscaped = JSON.stringify(value).slice(1, -1);
  addText(jsonEscaped);
  if (jsonEscaped.includes("/")) addText(jsonEscaped.replaceAll("/", "\\/"));
  const jsonAscii = escapeJsonAscii(jsonEscaped);
  if (jsonAscii !== jsonEscaped) {
    addText(jsonAscii);
    addText(jsonAscii.replace(/\\u[0-9a-f]{4}/g, (m) => "\\u" + m.slice(2).toUpperCase()));
  }

  // URL / percent-encoded and form-urlencoded forms (upper and lowercase hex).
  try {
    for (const pct of [encodeURIComponent(value), encodeRfc3986(value)]) {
      if (pct === value) continue;
      const pctLower = pct.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
      addText(pct);
      addText(pctLower);
      if (value.includes(" ")) {
        addText(pct.replaceAll("%20", "+"));
        addText(pctLower.replaceAll("%20", "+"));
      }
    }
  } catch {
    // Ignore lone UTF-16 surrogates that cannot be URI-encoded.
  }

  // Base64, Base64URL, HTTP Basic Auth, and hex encodings for non-trivial secrets.
  if (raw.length >= MIN_ENCODED_BYTES) {
    const addBase64Family = (bytes: Buffer) => {
      const b64 = bytes.toString("base64");
      const b64url = b64.replaceAll("+", "-").replaceAll("/", "_");
      for (const encoded of [b64, b64url]) {
        addText(encoded);
        const unpadded = encoded.replace(/=+$/, "");
        if (unpadded.length >= 8) addText(unpadded);
      }
    };
    addBase64Family(raw);
    addBase64Family(Buffer.concat([Buffer.from(":"), raw]));
    addBase64Family(Buffer.concat([raw, Buffer.from(":")]));
    if (raw.length >= MIN_SHIFTED_BASE64_BYTES) {
      for (const offset of [0, 1, 2]) {
        const alignedEnd = offset + Math.floor((raw.length - offset) / 3) * 3;
        const slice = raw.subarray(offset, alignedEnd);
        const b64 = slice.toString("base64");
        const b64url = b64.replaceAll("+", "-").replaceAll("/", "_");
        for (const block of [b64, b64url]) {
          if (block.length >= 12) addText(block);
        }
      }
    }
    const hex = raw.toString("hex");
    addText(hex);
    addText(hex.toUpperCase());
  }

  return out;
}

/** Byte matching handles UTF-8, common encodings, overlapping keys, and secrets split across arbitrary pipe chunks. */
export function createSecretRedactor(
  values: ReadonlyArray<string>,
  write: (bytes: Buffer) => void,
) {
  const unique = new Map<string, Buffer>();
  for (const value of values) {
    if (!value) continue;
    for (const variant of secretVariants(value)) {
      unique.set(variant.toString("latin1"), variant);
    }
  }
  const secrets = [...unique.values()].sort((a, b) => b.length - a.length);
  let pending = Buffer.alloc(0);
  const drain = (final: boolean) => {
    const output: Buffer[] = [];
    let offset = 0;
    // Only a possible prefix spanning two chunks needs to wait. In
    // particular, a complete prompt must reach an interactive shell now.
    let limit = pending.length;
    if (!final)
      for (const secret of secrets) {
        let cursor = Math.max(0, pending.length - secret.length + 1);
        while (cursor < limit) {
          const i = pending.indexOf(secret[0]!, cursor);
          if (i < 0 || i >= limit) break;
          if (secret.subarray(0, pending.length - i).equals(pending.subarray(i))) {
            limit = i;
            break;
          }
          cursor = i + 1;
        }
      }
    // Cache each pattern's next match index within this buffer so repeated
    // echoes stay linear in buffer size rather than rescanning missed variants.
    const nextPositions = new Int32Array(secrets.length);
    nextPositions.fill(-2);
    while (offset < limit) {
      let next = -1;
      let matched: Buffer | undefined;
      for (let idx = 0; idx < secrets.length; idx++) {
        let found = nextPositions[idx]!;
        if (found === -1) continue;
        if (found < offset) {
          found = pending.indexOf(secrets[idx]!, offset);
          nextPositions[idx] = found;
        }
        if (found >= 0 && (next < 0 || found < next)) {
          next = found;
          matched = secrets[idx]!;
        }
      }
      if (next < 0 || next >= limit || matched === undefined) {
        output.push(pending.subarray(offset, limit));
        offset = limit;
        break;
      }
      output.push(pending.subarray(offset, next), Buffer.from("[REDACTED]"));
      offset = next + matched.length;
    }
    if (output.length > 0) write(Buffer.concat(output));
    pending = Buffer.from(pending.subarray(offset));
  };
  return {
    push: (bytes: Uint8Array) => {
      pending = Buffer.concat([pending, bytes]);
      drain(false);
    },
    end: () => drain(true),
  };
}
