// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- Offline Sigstore checks with Node's own crypto, the same on every Mac, at Rekor's logged time.
import * as NodeCrypto from "node:crypto";

/**
 * Mistral Vibe's PEP 740 provenance, verified on macOS using Node's bundled
 * OpenSSL rather than the system's LibreSSL: Fulcio issued the signing certificate to
 * Mistral's release workflow at this release's tag and commit, that certificate signed
 * exactly this file's name and SHA-256, and Rekor logged the signature while the
 * certificate was valid.
 */

/** Pinned Sigstore roots as base64 DER: the Fulcio CA chain and the Rekor log key. */
export interface SigstoreTrust {
  readonly fulcioIntermediate: string;
  readonly fulcioRoot: string;
  readonly rekorKey: string;
}

// Sigstore's public-good roots (sigstore/root-signing trusted_root.json), the same pins as
// Sigstore Fulcio and Rekor roots; both CA certificates are valid to 2031.
export const SIGSTORE_PUBLIC_GOOD: SigstoreTrust = {
  fulcioIntermediate:
    "MIICGjCCAaGgAwIBAgIUALnViVfnU0brJasmRkHrn/UnfaQwCgYIKoZIzj0EAwMwKjEVMBMGA1UEChMM" +
    "c2lnc3RvcmUuZGV2MREwDwYDVQQDEwhzaWdzdG9yZTAeFw0yMjA0MTMyMDA2MTVaFw0zMTEwMDUxMzU2" +
    "NThaMDcxFTATBgNVBAoTDHNpZ3N0b3JlLmRldjEeMBwGA1UEAxMVc2lnc3RvcmUtaW50ZXJtZWRpYXRl" +
    "MHYwEAYHKoZIzj0CAQYFK4EEACIDYgAE8RVS/ysH+NOvuDZyPIZtilgUF9NlarYpAd9HP1vBBH1U5CV7" +
    "7LSS7s0ZiH4nE7Hv7ptS6LvvR/STk798LVgMzLlJ4HeIfF3tHSaexLcYpSASr1kS0N/RgBJz/9jWCiXn" +
    "o3sweTAOBgNVHQ8BAf8EBAMCAQYwEwYDVR0lBAwwCgYIKwYBBQUHAwMwEgYDVR0TAQH/BAgwBgEB/wIB" +
    "ADAdBgNVHQ4EFgQU39Ppz1YkEZb5qNjpKFWixi4YZD8wHwYDVR0jBBgwFoAUWMAeX5FFpWapesyQoZMi" +
    "0CrFxfowCgYIKoZIzj0EAwMDZwAwZAIwPCsQK4DYiZYDPIaDi5HFKnfxXx6ASSVmERfsynYBiX2X6SJR" +
    "nZU84/9DZdnFvvxmAjBOt6QpBlc4J/0DxvkTCqpclvziL6BCCPnjdlIB3Pu3BxsPmygUY7Ii2zbdCdli" +
    "iow=",
  fulcioRoot:
    "MIIB9zCCAXygAwIBAgIUALZNAPFdxHPwjeDloDwyYChAO/4wCgYIKoZIzj0EAwMwKjEVMBMGA1UEChMM" +
    "c2lnc3RvcmUuZGV2MREwDwYDVQQDEwhzaWdzdG9yZTAeFw0yMTEwMDcxMzU2NTlaFw0zMTEwMDUxMzU2" +
    "NThaMCoxFTATBgNVBAoTDHNpZ3N0b3JlLmRldjERMA8GA1UEAxMIc2lnc3RvcmUwdjAQBgcqhkjOPQIB" +
    "BgUrgQQAIgNiAAT7XeFT4rb3PQGwS4IajtLk3/OlnpgangaBclYpsYBr5i+4ynB07ceb3LP0OIOZdxex" +
    "X69c5iVuyJRQ+Hz05yi+UF3uBWAlHpiS5sh0+H2GHE7SXrk1EC5m1Tr19L9gg92jYzBhMA4GA1UdDwEB" +
    "/wQEAwIBBjAPBgNVHRMBAf8EBTADAQH/MB0GA1UdDgQWBBRYwB5fkUWlZql6zJChkyLQKsXF+jAfBgNV" +
    "HSMEGDAWgBRYwB5fkUWlZql6zJChkyLQKsXF+jAKBggqhkjOPQQDAwNpADBmAjEAj1nHeXZp+13NWBNa" +
    "+EDsDP8G1WWg1tCMWP/WHPqpaVo0jhsweNFZgSs0eE7wYI4qAjEA2WB9ot98sIkoF3vZYdd3/VtWB5b9" +
    "TNMea7Ix/stJ5TfcLLeABLE4BNJOsQ4vnBHJ",
  rekorKey:
    "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE2G2Y+2tabdTV5BcGiBIx0a9fAFwrkBbmLSGtks4L3qX6" +
    "yYY0zufBnhC8Ur/iy55GhWP/9A/bY2LhC30M9+RYtw==",
};

// Mistral's GitHub repository and organization ids (api.github.com/repos/mistralai/mistral-vibe).
const VIBE_REPOSITORY_ID = "1112533539";
const VIBE_OWNER_ID = "132372032";
const VIBE_PUBLISHER = {
  kind: "GitHub",
  repository: "mistralai/mistral-vibe",
  workflow: "release.yml",
};
const STATEMENT_TYPE = "https://in-toto.io/Statement/v1";
const PREDICATE_TYPE = "https://docs.pypi.org/attestations/publish/v1";
const CODE_SIGNING = "1.3.6.1.5.5.7.3.3";
// Fulcio's claim arc, OID 1.3.6.1.4.1.57264.1.
const FULCIO_CLAIM = Buffer.from([0x2b, 0x06, 0x01, 0x04, 0x01, 0x83, 0xbf, 0x30, 0x01]);
const SOURCE_COMMIT = 13;

const REASONS = {
  provenance: "Mistral Vibe's wheel lost its PyPI provenance.",
  publisher: "Mistral Vibe's trusted publisher changed.",
  digest: "Mistral Vibe's provenance does not cover this wheel.",
  signer: "Mistral Vibe's wheel was not signed by its release workflow for this tag.",
  commit: "Mistral Vibe's signed release commit is not the tag's commit.",
  log: "Mistral Vibe's transparency log entry does not verify.",
  chain: "Mistral Vibe's signing certificate does not chain to Sigstore.",
  signature: "Mistral Vibe's provenance signature does not verify.",
};

class Refused extends Error {}
function refuse(reason: keyof typeof REASONS): never {
  throw new Refused(REASONS[reason]);
}

/** An ECDSA signature check where a malformed signature is simply not a valid one. */
function signedBy(data: Uint8Array, key: NodeCrypto.KeyObject, signature: Uint8Array) {
  try {
    return NodeCrypto.verify("sha256", data, key, signature);
  } catch {
    return false;
  }
}

/**
 * Fulcio's claims (OID 1.3.6.1.4.1.57264.1.N) for Mistral's release run: GitHub's token
 * issuer, the release workflow at the release tag, GitHub's runners, the repository by name
 * and by the numeric ids a recreated or transferred repository would not keep, and the
 * commit the run built, which must be the commit checked out for the steering build.
 */
export function vibeReleaseSigner(version: string, commit: string): Record<number, string> {
  return {
    8: "https://token.actions.githubusercontent.com",
    9: `https://github.com/mistralai/mistral-vibe/.github/workflows/release.yml@refs/tags/v${version}`,
    11: "github-hosted",
    12: "https://github.com/mistralai/mistral-vibe",
    [SOURCE_COMMIT]: commit.toLowerCase(),
    14: `refs/tags/v${version}`,
    15: VIBE_REPOSITORY_ID,
    17: VIBE_OWNER_ID,
  };
}

/** The TLV items of a DER buffer, which must be consumed exactly. */
function derItems(data: Uint8Array): Array<{ readonly tag: number; readonly value: Uint8Array }> {
  const items: Array<{ readonly tag: number; readonly value: Uint8Array }> = [];
  let at = 0;
  while (at < data.length) {
    if (at + 2 > data.length) throw new Refused("certificate");
    const tag = data[at]!;
    let size = data[at + 1]!;
    at += 2;
    if (size & 0x80) {
      const count = size & 0x7f;
      if (count < 1 || count > 4 || at + count > data.length) throw new Refused("certificate");
      size = 0;
      for (let index = 0; index < count; index++) size = size * 256 + data[at + index]!;
      at += count;
    }
    if (at + size > data.length) throw new Refused("certificate");
    items.push({ tag, value: data.subarray(at, at + size) });
    at += size;
  }
  return items;
}

function only<T>(items: ReadonlyArray<T>): T {
  if (items.length !== 1) throw new Refused("certificate");
  return items[0]!;
}

/** The Fulcio claims (v2 claims only, numbered) of an X.509 certificate and its SAN URIs. */
function certificateClaims(certificate: Uint8Array) {
  const outer = only(derItems(certificate));
  const tbs = derItems(outer.value)[0];
  const wrapped = derItems(tbs?.value ?? new Uint8Array()).filter((item) => item.tag === 0xa3);
  if (outer.tag !== 0x30 || wrapped.length !== 1) throw new Refused("certificate");
  const claims = new Map<number, string>();
  const uris: string[] = [];
  const text = new TextDecoder("utf-8", { fatal: true });
  for (const extension of derItems(only(derItems(wrapped[0]!.value)).value)) {
    const parts = derItems(extension.value);
    const oid = Buffer.from(parts[0]?.value ?? []);
    const value = parts.at(-1)?.value ?? new Uint8Array();
    if (oid.equals(Buffer.from([0x55, 0x1d, 0x11]))) {
      for (const name of derItems(only(derItems(value)).value))
        if (name.tag === 0x86) uris.push(text.decode(name.value));
    } else if (
      oid.length === FULCIO_CLAIM.length + 1 &&
      oid.subarray(0, FULCIO_CLAIM.length).equals(FULCIO_CLAIM) &&
      oid.at(-1)! >= 8
    ) {
      const claim = oid.at(-1)!;
      const inner = only(derItems(value));
      if (claims.has(claim) || inner.tag !== 0x0c) throw new Refused("certificate");
      claims.set(claim, text.decode(inner.value));
    }
  }
  return { claims, uris };
}

/** Strict base64, as Python's `b64decode(validate=True)` reads it. */
function base64(value: unknown): Buffer {
  if (typeof value !== "string" || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value))
    throw new Refused("base64");
  return Buffer.from(value, "base64");
}

/** The DER inside a base64-wrapped PEM, as Rekor records a signing certificate. */
function pemDer(value: unknown): Buffer {
  const lines = base64(value)
    .toString("utf8")
    .trim()
    .split(/\r\n|\r|\n/);
  if (
    lines.length < 3 ||
    lines[0] !== "-----BEGIN CERTIFICATE-----" ||
    lines.at(-1) !== "-----END CERTIFICATE-----"
  )
    throw new Refused("certificate");
  return base64(lines.slice(1, -1).join(""));
}

/** Equality of two JSON values, with exact key sets. */
function sameJson(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left !== "object" || typeof right !== "object" || left === null || right === null)
    return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every(
      (key) =>
        Object.hasOwn(right, key) &&
        sameJson((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]),
    )
  );
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Refused("shape");
  return value as Record<string, unknown>;
}

function integer(value: unknown): number {
  const parsed = typeof value === "string" && /^\d{1,15}$/.test(value) ? Number(value) : value;
  if (typeof parsed !== "number" || !Number.isSafeInteger(parsed) || parsed < 0)
    throw new Refused("integer");
  return parsed;
}

/**
 * Requires every provenance bundle PyPI holds for the file to come from Mistral's release
 * workflow and every one of its attestations to verify for this exact file, release tag
 * and source commit. Returns how many attestations verified; throws a user-facing refusal.
 */
export function verifyVibeProvenance(
  provenance: unknown,
  file: { readonly filename: string; readonly sha256: string },
  release: { readonly version: string; readonly commit: string },
  trust: SigstoreTrust,
): number {
  const document = provenance as {
    readonly version?: unknown;
    readonly attestation_bundles?: unknown;
  };
  const bundles = document?.version === 1 ? document.attestation_bundles : undefined;
  if (!Array.isArray(bundles) || bundles.length === 0) refuse("provenance");
  if (!/^[a-f0-9]{40}$/i.test(release.commit)) refuse("commit");
  const signer = vibeReleaseSigner(release.version, release.commit);
  try {
    const rekorDer = base64(trust.rekorKey);
    const rekorKey = NodeCrypto.createPublicKey({ key: rekorDer, format: "der", type: "spki" });
    const rekorId = NodeCrypto.createHash("sha256").update(rekorDer).digest();
    const root = new NodeCrypto.X509Certificate(base64(trust.fulcioRoot));
    const intermediate = new NodeCrypto.X509Certificate(base64(trust.fulcioIntermediate));
    let count = 0;
    for (const value of bundles) {
      const bundle = record(value);
      const publisher = record(bundle.publisher);
      if (Object.entries(VIBE_PUBLISHER).some(([key, expected]) => publisher[key] !== expected))
        refuse("publisher");
      const attestations = bundle.attestations;
      if (!Array.isArray(attestations) || attestations.length === 0) refuse("provenance");
      for (const item of attestations) {
        count++;
        const attestation = record(item);
        const material = record(attestation.verification_material);
        const envelope = record(attestation.envelope);
        const statement = base64(envelope.statement);
        const signature = base64(envelope.signature);
        const certificate = base64(material.certificate);
        const claimed = record(JSON.parse(statement.toString("utf8")));
        // The statement names this file and its SHA-256, the one PyPI lists and the download must match.
        if (
          attestation.version !== 1 ||
          claimed._type !== STATEMENT_TYPE ||
          claimed.predicateType !== PREDICATE_TYPE
        )
          refuse("provenance");
        if (!sameJson(claimed.subject, [{ name: file.filename, digest: { sha256: file.sha256 } }]))
          refuse("digest");
        const { claims, uris } = certificateClaims(certificate);
        if (
          !sameJson(uris, [signer[9]]) ||
          Object.entries(signer).some(
            ([key, expected]) =>
              Number(key) !== SOURCE_COMMIT && claims.get(Number(key)) !== expected,
          )
        )
          refuse("signer");
        if (claims.get(SOURCE_COMMIT) !== signer[SOURCE_COMMIT]) refuse("commit");
        const entries = (
          Array.isArray(material.transparency_entries) ? material.transparency_entries : []
        ).filter((entry) => {
          const logId = record(entry).logId;
          return (
            typeof logId === "object" &&
            logId !== null &&
            (logId as { readonly keyId?: unknown }).keyId === rekorId.toString("base64")
          );
        });
        if (entries.length !== 1) refuse("log");
        const entry = record(entries[0]);
        const logged = record(JSON.parse(base64(entry.canonicalizedBody).toString("utf8")));
        const spec = record(logged.spec ?? {});
        const signatures = Array.isArray(spec.signatures) ? spec.signatures.map(record) : [];
        if (
          !sameJson(entry.kindVersion, { kind: "dsse", version: "0.0.1" }) ||
          logged.kind !== "dsse" ||
          !sameJson(spec.payloadHash, {
            algorithm: "sha256",
            value: NodeCrypto.createHash("sha256").update(statement).digest("hex"),
          }) ||
          signatures.length !== 1 ||
          signatures[0]!.signature !== envelope.signature ||
          !pemDer(signatures[0]!.verifier).equals(certificate)
        )
          refuse("log");
        const when = integer(entry.integratedTime);
        const index = integer(entry.logIndex);
        // Fulcio issued the certificate for code signing, and it was valid when Rekor logged the signature.
        const leaf = new NodeCrypto.X509Certificate(certificate);
        const at = new Date(when * 1000);
        const valid = (cert: NodeCrypto.X509Certificate) =>
          cert.validFromDate <= at && at <= cert.validToDate;
        if (
          !root.ca ||
          !root.checkIssued(root) ||
          !root.verify(root.publicKey) ||
          !intermediate.ca ||
          !intermediate.checkIssued(root) ||
          !intermediate.verify(root.publicKey) ||
          leaf.ca ||
          !leaf.checkIssued(intermediate) ||
          !leaf.verify(intermediate.publicKey) ||
          !leaf.keyUsage?.includes(CODE_SIGNING) ||
          ![root, intermediate, leaf].every(valid)
        )
          refuse("chain");
        // Rekor promises it logged that entry at that time.
        const promise = JSON.stringify({
          body: entry.canonicalizedBody,
          integratedTime: when,
          logID: rekorId.toString("hex"),
          logIndex: index,
        });
        const inclusion = record(entry.inclusionPromise);
        if (!signedBy(Buffer.from(promise), rekorKey, base64(inclusion.signedEntryTimestamp)))
          refuse("log");
        // The certificate's key signed the statement.
        const signed = Buffer.concat([
          Buffer.from(`DSSEv1 28 application/vnd.in-toto+json ${statement.length} `),
          statement,
        ]);
        if (!signedBy(signed, leaf.publicKey, signature)) refuse("signature");
      }
    }
    return count;
  } catch (error) {
    if (error instanceof Refused && Object.values(REASONS).includes(error.message)) throw error;
    return refuse("provenance");
  }
}
