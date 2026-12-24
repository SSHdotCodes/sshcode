/**
 * Release trust for npm-installed harnesses, checked before any lifecycle script runs.
 *
 * `npmTrustScript` is a self-contained Node 22+ ES module that paired hosts
 * updaters run in their staging directory:
 *
 *   node --input-type=module -e "$npmTrustScript" <name> <version> <previousVersion|-> <npmBinary> [preflight]
 *
 * It prints one JSON line, `{ integrity, provenance, publisher, repo, gitHead? }`,
 * and exits 0, or prints a fixed `npm trust: <reason>` line to stderr and exits 1.
 * `gitHead` is the source commit the verified provenance attests, else a 40-hex
 * registry `gitHead` (unsigned); Kimi Code publishes only the former.
 * It reads only the public npm registry (and, for provenance, the Sigstore root
 * npm itself trusts); it never reads npm config, credentials, or user data.
 *
 * A release is accepted only when:
 * - the registry's ECDSA signature over `name@version:integrity` verifies with a
 *   pinned registry key, and the tarball is the canonical registry tarball;
 * - its publisher is one `NPM_TRUST_POLICY` expects (`trusted:github` for GitHub
 *   trusted publishing, `npm:<user>` for a token publish), and a declared
 *   repository is the expected one;
 * - SLSA provenance, when the policy requires it or the release carries it, passes
 *   npm's own Sigstore verification (npm's bundled `sigstore`, found from
 *   `npmBinary`), was issued to GitHub Actions for the expected repository and
 *   workflow, and names this exact package, version, and tarball digest;
 * - the main package and every installable vendor platform retain their previous
 *   publisher, repository and any provenance the installed version advertised;
 * - without `preflight`, `package-lock.json` pins this release and each vendor
 *   platform package (including npm aliases such as `@openai/codex-linux-x64`,
 *   whose manifest is `@openai/codex@X.Y.Z-linux-x64`) to the verified tarball,
 *   and every other entry comes from the registry with an integrity hash.
 *
 * GitHub publisher configuration IDs belong to individual npm packages. A new
 * configuration, signing key, workflow or repository needs a policy update.
 */

interface NpmTrustPolicy {
  /** GitHub `owner/repo`; `null` when the vendor publishes none. */
  readonly repo: string | null;
  readonly publishers: ReadonlyArray<string>;
  /** Release workflows that must sign provenance; `null` when provenance is optional. */
  readonly workflows: ReadonlyArray<string> | null;
  /** Prefix of the vendor's platform installation names, before alias expansion. */
  readonly platformPrefix: string | null;
  /**
   * Companion launcher package that declares `repo` at the exact same version.
   * Only a paired runtime with this set may omit `repository` in its own manifest.
   */
  readonly pairedLauncher?: string;
}

const TRUSTED_GITHUB = "trusted:github";

// Public npm _npmUser.trustedPublisher.oidcConfigId, keyed by the published
// name. All Codex aliases use the same publisher as the main package.
const GITHUB_PUBLISHERS = {
  "@anthropic-ai/claude-code": "79befccb-0986-4cfd-98d4-36fe287f8d9d",
  "@anthropic-ai/claude-code-linux-x64": "1c30bd1e-8574-42ea-bf12-327f6a821599",
  "@anthropic-ai/claude-code-linux-arm64": "17ba285e-bec1-49a6-b03f-b2ec9b88251b",
  "@anthropic-ai/claude-code-linux-x64-musl": "2e4707b2-0142-4d0c-8721-08f61e4994f5",
  "@anthropic-ai/claude-code-linux-arm64-musl": "15d69f91-d972-433c-a49c-b41d66b45701",
  "@anthropic-ai/claude-code-darwin-x64": "7c7f47ad-bb8b-48ed-a9de-5b394bc342b7",
  "@anthropic-ai/claude-code-darwin-arm64": "e986c13a-87bb-4729-b634-a1f0f9f7de0b",
  "@anthropic-ai/claude-code-win32-x64": "9973c1d7-bc79-45f5-9c6e-061f09a29e94",
  "@anthropic-ai/claude-code-win32-arm64": "d88722da-d5b9-4316-9971-e66cb1483c88",
  "@opencode/cli": "140f0e05-2831-4081-97f1-2cd3d033953b",
  "@opencode/cli-linux-x64": "b442b3cb-864a-4df9-a6fe-c680f8289859",
  "@opencode/cli-darwin-x64": "2e24ab86-b865-4eb0-ae22-8055668736df",
  "@opencode/cli-linux-arm64": "2bce9d54-6e76-427a-acd4-ba9f7162c31b",
  "@opencode/cli-windows-x64": "00d9f71d-997d-48b5-96db-6f3a73a7aff7",
  "@opencode/cli-darwin-arm64": "07fe3419-8c0e-4e45-9042-53cf9cddeea4",
  "@opencode/cli-windows-arm64": "48191282-844f-4209-9453-4785c0b76761",
  "@opencode/cli-linux-x64-musl": "aea8c64a-a017-490d-ab35-a72af4f6f4c2",
  "@opencode/cli-linux-arm64-musl": "4678f0ce-6f32-4993-9fb4-137166d91723",
  "@opencode/cli-linux-x64-baseline": "49d6eb02-04de-4826-b192-d607f67380d3",
  "@opencode/cli-darwin-x64-baseline": "c7829a3f-c324-4b08-8d16-7d2dc65ddc0e",
  "@opencode/cli-windows-x64-baseline": "b875cd68-bc63-4692-aa24-45cce613a7a1",
  "@opencode/cli-linux-x64-baseline-musl": "dfc0a566-b89d-4eae-966a-837e5be1785d",
  "@qwen-code/qwen-code": "7e3b06d7-403c-476c-a172-174fc827ad2a",
  "@qwen-code/audio-capture": "f67744de-3d67-43aa-8b8a-df91f78a49d0",
  "@qwen-code/native-linux-x64": "3e7da234-4c76-4e0e-9c0d-d744acaf614a",
  "@qwen-code/native-win32-x64": "d25a8dfd-42d5-4ddf-a3f9-cd2d00db7b89",
  "@qwen-code/native-darwin-x64": "6eb378ee-8fd8-4d93-9134-4327c7878597",
  "@qwen-code/native-linux-arm64": "d41678fa-6300-40e9-a48a-473d52b33879",
  "@qwen-code/native-darwin-arm64": "fc545541-a459-4af4-9f3a-edbfde724d56",
  "@qwen-code/native-linux-riscv64": "0a478673-aec0-4d94-9490-7a9d0ec93996",
  "@openai/codex": "7b089346-43ee-4dab-b3b6-5427a1537a49",
  "@earendil-works/pi-coding-agent": "d271bff4-7c51-4c80-b055-5629ead5d835",
  "@moonshot-ai/kimi-code": "75ce9a80-63ac-490e-9c96-3a6aa04345cb",
};

// Claude has no signed build provenance. Limit retired publisher configurations
// to the releases in which npm recorded them, including each platform package.
const CLAUDE_PUBLISHERS_288_318 = {
  "@anthropic-ai/claude-code": "ed8551cb-3303-4af8-bcf8-5818707a0f2d",
  "@anthropic-ai/claude-code-linux-x64": "b2f7583c-2696-4605-a110-2c836183ce14",
  "@anthropic-ai/claude-code-linux-arm64": "a30f25ed-31f6-4564-abe0-c77451c06975",
  "@anthropic-ai/claude-code-linux-x64-musl": "54ee46f2-17d2-4422-8cd1-0405a4269fec",
  "@anthropic-ai/claude-code-linux-arm64-musl": "639551cb-fa4a-4380-80c9-0774052a11cd",
  "@anthropic-ai/claude-code-darwin-x64": "fbd10336-504f-479e-b023-76bd0eef467a",
  "@anthropic-ai/claude-code-darwin-arm64": "d24d6b19-9863-48d8-8480-072a24d0fec1",
  "@anthropic-ai/claude-code-win32-x64": "fa6b7e72-d1fc-409b-8e32-68e59494cca6",
  "@anthropic-ai/claude-code-win32-arm64": "0ce49dd5-4d52-4b18-aacb-23ee01812079",
};
const CLAUDE_PUBLISHERS_319_341 = {
  "@anthropic-ai/claude-code": "df15d230-bb3e-43de-b950-7df4011b9a31",
  "@anthropic-ai/claude-code-linux-x64": "f2a94ef1-53ba-4a11-8b7e-684058378693",
  "@anthropic-ai/claude-code-linux-arm64": "ae11014c-cd15-41f6-bc25-a8877a9fa36b",
  "@anthropic-ai/claude-code-linux-x64-musl": "ff3e5662-6e60-40ae-8437-1b76c6585cc4",
  "@anthropic-ai/claude-code-linux-arm64-musl": "b8d02b63-739b-49dd-9c66-80d8b6b985de",
  "@anthropic-ai/claude-code-darwin-x64": "a55ff6ae-45dc-4a65-8eac-280ebe9b23dc",
  "@anthropic-ai/claude-code-darwin-arm64": "bd4e4fc8-b1a9-40c1-842f-290e5b730670",
  "@anthropic-ai/claude-code-win32-x64": "e935acb9-eed2-44cb-88d6-be5ca144c6f1",
  "@anthropic-ai/claude-code-win32-arm64": "b6944d51-b3dd-4f5e-b3bc-1be32f1baadd",
};

// Installed OpenCode versions before 2.2 used a different configuration.
// Candidates still require the signed release workflow below.
const OPENCODE_PUBLISHERS_2_0_19_TO_2_1_4 = {
  "@opencode/cli": "1d4fce6e-1b23-4b05-8caf-833e59b5ae85",
  "@opencode/cli-linux-x64": "8e7d7d00-f6ca-422c-8229-7dbcbbeea0e6",
  "@opencode/cli-darwin-x64": "90c7baac-218d-4a0c-8a6e-5d2dc6ad3f11",
  "@opencode/cli-linux-arm64": "e8c621a0-5bed-4b33-9375-1fb00dbdf0d8",
  "@opencode/cli-windows-x64": "c4ac0d0f-667c-43e0-847c-dd1476b47180",
  "@opencode/cli-darwin-arm64": "91c1f060-47ae-464f-b1fe-6137282dbb1d",
  "@opencode/cli-windows-arm64": "b4646c87-3e3a-46e1-a9bc-3ffd18d8bdff",
  "@opencode/cli-linux-x64-musl": "b10d4a24-f76f-4bc9-942a-ec0d0ec5616f",
  "@opencode/cli-linux-arm64-musl": "06041291-c116-4a48-88f8-05f1b42601a5",
  "@opencode/cli-linux-x64-baseline": "036da242-2eb5-49e3-b4e2-5ca24dcd68ac",
  "@opencode/cli-darwin-x64-baseline": "cab5b2c4-bd51-4bca-9bed-a4fecda4cf06",
  "@opencode/cli-windows-x64-baseline": "7f73328f-1413-4040-b064-1bcaaa9ec256",
  "@opencode/cli-linux-x64-baseline-musl": "e7015571-0245-429b-b22f-4cb1702cc55b",
};

/** Expected publishers and repositories, from each package's public npm releases. */
export const NPM_TRUST_POLICY: Readonly<Record<string, NpmTrustPolicy>> = {
  "@anthropic-ai/claude-code": {
    repo: "anthropics/claude-code",
    publishers: [TRUSTED_GITHUB],
    workflows: null,
    platformPrefix: "@anthropic-ai/claude-code-",
  },
  "@openai/codex": {
    repo: "openai/codex",
    publishers: [TRUSTED_GITHUB],
    workflows: [".github/workflows/rust-release.yml"],
    platformPrefix: "@openai/codex-",
  },
  "@xai-official/grok": {
    repo: null,
    publishers: ["npm:xai-security"],
    workflows: null,
    platformPrefix: "@xai-official/grok-",
  },
  "@earendil-works/pi-coding-agent": {
    repo: "earendil-works/pi",
    publishers: [TRUSTED_GITHUB],
    workflows: [".github/workflows/build-binaries.yml"],
    platformPrefix: null,
  },
  "@mariozechner/pi-coding-agent": {
    repo: "badlogic/pi-mono",
    publishers: ["npm:badlogic", "npm:mitsuhiko"],
    workflows: null,
    platformPrefix: null,
  },
  "@minimax-ai/code-acp": {
    repo: "MiniMax-AI/minimax-code",
    publishers: ["npm:zhangyxy"],
    workflows: null,
    platformPrefix: null,
  },
  // The runtime code-acp would otherwise download; staged beside it at the same version.
  "@minimax-ai/code": {
    repo: "MiniMax-AI/minimax-code",
    publishers: ["npm:zhangyxy"],
    workflows: null,
    platformPrefix: null,
    pairedLauncher: "@minimax-ai/code-acp",
  },
  "@qwen-code/qwen-code": {
    repo: "QwenLM/qwen-code",
    publishers: [TRUSTED_GITHUB],
    workflows: [".github/workflows/release.yml"],
    platformPrefix: "@qwen-code/",
  },
  "opencode-ai": {
    repo: "anomalyco/opencode",
    publishers: [TRUSTED_GITHUB],
    workflows: null,
    platformPrefix: "opencode-",
  },
  "@opencode/cli": {
    repo: "anomalyco/opencode",
    publishers: [TRUSTED_GITHUB],
    workflows: [".github/workflows/release.yml"],
    platformPrefix: "@opencode/cli-",
  },
  "@moonshot-ai/kimi-code": {
    repo: "MoonshotAI/kimi-code",
    publishers: [TRUSTED_GITHUB],
    workflows: [".github/workflows/release.yml"],
    platformPrefix: null,
  },
};

/** The npm registry's current signing key (registry.npmjs.org/-/npm/v1/keys). */
export const NPM_REGISTRY_KEYS: ReadonlyArray<{ readonly keyid: string; readonly key: string }> = [
  {
    keyid: "SHA256:DhQ8wR5APBvFHLF/+Tc+AYvPOdTpcIDqOhxsBHRwC7U",
    key: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEY6Ya7W++7aUPzvMTrezH6Ycx3c+HOKYCcNGybJZSCJq/fd7Qa8uuAKtdIkUQtQiEKERhAmE5lMMJhP8OkDOa2g==",
  },
];

/** Builds the verifier program; production uses `npmTrustScript`, tests swap in their own keys. */
export function makeNpmTrustScript(input: {
  readonly policy: Readonly<Record<string, NpmTrustPolicy>>;
  readonly registryKeys: ReadonlyArray<{ readonly keyid: string; readonly key: string }>;
}): string {
  return String.raw`
import { createPublicKey, verify as verifyEcdsa } from "node:crypto";
import { constants, existsSync, fstatSync, mkdtempSync, openSync, closeSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const POLICY = ${JSON.stringify(input.policy)};
const GITHUB_PUBLISHERS = ${JSON.stringify(GITHUB_PUBLISHERS)};
const CLAUDE_PUBLISHERS_288_318 = ${JSON.stringify(CLAUDE_PUBLISHERS_288_318)};
const CLAUDE_PUBLISHERS_319_341 = ${JSON.stringify(CLAUDE_PUBLISHERS_319_341)};
const OPENCODE_PUBLISHERS_2_0_19_TO_2_1_4 = ${JSON.stringify(OPENCODE_PUBLISHERS_2_0_19_TO_2_1_4)};
const REGISTRY_KEYS = ${JSON.stringify(input.registryKeys)};
const REGISTRY = "https://registry.npmjs.org/";
const GITHUB_ISSUER = "https://token.actions.githubusercontent.com";
const SLSA_PROVENANCE = "https://slsa.dev/provenance/v1";
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_LOCK_BYTES = 32 * 1024 * 1024;
const NAME = /^(?:@[a-z0-9][a-z0-9._-]{0,100}\/)?[a-z0-9][a-z0-9._-]{0,100}$/;
const VERSION = /^\d{1,9}\.\d{1,9}\.\d{1,9}(?:-[0-9A-Za-z][0-9A-Za-z.-]{0,63})?$/;
const SHA512 = /^sha512-[A-Za-z0-9+/]{86}==$/;
// What npm ci checks any other dependency against: SHA-512, or SHA-1 for the oldest packages.
const LOCK_INTEGRITY = /^(?:sha512-[A-Za-z0-9+/]{86}==|sha1-[A-Za-z0-9+/]{27}=)(?: (?:sha512-[A-Za-z0-9+/]{86}==|sha1-[A-Za-z0-9+/]{27}=))*$/;

class Refusal extends Error {}
const refuse = (reason) => { throw new Refusal(reason); };
const own = (value, key) =>
  value !== null && typeof value === "object" && Object.hasOwn(value, key) ? value[key] : undefined;
const encodeName = (name) => name.replace("/", "%2f");
const tarballUrl = (name, version) =>
  REGISTRY + name + "/-/" + name.slice(name.lastIndexOf("/") + 1) + "-" + version + ".tgz";
const purl = (name, version) => "pkg:npm/" + name.replace(/^@/, "%40") + "@" + version;
const sameRepo = (left, right) => typeof left === "string" && typeof right === "string" && left.toLowerCase() === right.toLowerCase();

async function getJson(path) {
  let response;
  try {
    response = await fetch(REGISTRY + path, {
      redirect: "error",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(20000),
    });
  } catch {
    refuse("registry unavailable");
  }
  if (response.status === 404) refuse("release not found");
  if (!response.ok || !response.body) refuse("registry unavailable");
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > MAX_RESPONSE_BYTES) refuse("registry response too large");
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch (error) {
    if (error instanceof Refusal) throw error;
    refuse("registry unavailable");
  }
}

async function fetchManifest(name, version) {
  const manifest = await getJson(encodeName(name) + "/" + version);
  if (own(manifest, "name") !== name || own(manifest, "version") !== version) refuse("registry metadata mismatch");
  const dist = own(manifest, "dist");
  if (!SHA512.test(String(own(dist, "integrity")))) refuse("release integrity missing");
  if (own(dist, "tarball") !== tarballUrl(name, version)) refuse("release tarball moved");
  return manifest;
}

function checkRegistrySignature(manifest) {
  const dist = own(manifest, "dist");
  const message = Buffer.from(manifest.name + "@" + manifest.version + ":" + dist.integrity);
  const signatures = own(dist, "signatures");
  let verified = false;
  for (const signature of Array.isArray(signatures) ? signatures : []) {
    const key = REGISTRY_KEYS.find((candidate) => candidate.keyid === own(signature, "keyid"));
    if (!key) continue;
    const sig = own(signature, "sig");
    let valid = false;
    try {
      const publicKey = createPublicKey({ key: Buffer.from(key.key, "base64"), format: "der", type: "spki" });
      valid = typeof sig === "string" && verifyEcdsa("sha256", message, publicKey, Buffer.from(sig, "base64"));
    } catch {}
    if (!valid) refuse("registry signature invalid");
    verified = true;
  }
  if (!verified) refuse("registry signature missing");
}

function githubPublisherId(manifest) {
  const [major, minor, patch] = manifest.version.split(".").map(Number);
  if (manifest.name.startsWith("@anthropic-ai/claude-code") && major === 2 && minor === 1) {
    if (patch >= 288 && patch <= 318) return own(CLAUDE_PUBLISHERS_288_318, manifest.name);
    if (patch >= 319 && patch <= 341) return own(CLAUDE_PUBLISHERS_319_341, manifest.name);
  }
  if (manifest.name.startsWith("@opencode/cli") && major === 2 &&
      ((minor === 0 && patch >= 19 && patch <= 32) || (minor === 1 && patch >= 0 && patch <= 4))) {
    return own(OPENCODE_PUBLISHERS_2_0_19_TO_2_1_4, manifest.name);
  }
  return own(GITHUB_PUBLISHERS, manifest.name);
}

function publisherOf(manifest) {
  const user = own(manifest, "_npmUser");
  const trusted = own(user, "trustedPublisher");
  const name = own(user, "name");
  if (trusted !== undefined) {
    const expected = githubPublisherId(manifest);
    return expected && name === "GitHub Actions" && own(trusted, "id") === "github" &&
      own(trusted, "oidcConfigId") === expected ? "trusted:github" : null;
  }
  return typeof name === "string" && /^[a-z0-9][a-z0-9._-]{0,213}$/i.test(name) ? "npm:" + name : null;
}

// undefined: none declared; null: declared, but not a GitHub repository.
function declaredRepo(repository) {
  const url = typeof repository === "string" ? repository : own(repository, "url");
  if (repository === undefined) return undefined;
  if (typeof url !== "string") return null;
  const match =
    /^(?:git\+)?(?:https:\/\/|git:\/\/|ssh:\/\/git@|git@)github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(url) ??
    /^(?:github:)?([\w-]+\/[\w.-]+)$/.exec(url);
  return match ? match[1] : null;
}

function provenanceDeclared(manifest) {
  const attestations = own(own(manifest, "dist"), "attestations");
  if (attestations === undefined) return false;
  if (own(own(attestations, "provenance"), "predicateType") !== SLSA_PROVENANCE) refuse("provenance unsupported");
  return true;
}

function loadSigstore(npmBinary) {
  try {
    let directory = dirname(realpathSync(npmBinary));
    for (let depth = 0; depth < 4; depth += 1) {
      const manifestPath = join(directory, "package.json");
      if (existsSync(manifestPath) && JSON.parse(readFileSync(manifestPath, "utf8")).name === "npm") {
        const sigstore = createRequire(manifestPath)("sigstore");
        if (typeof sigstore.verify === "function") return sigstore;
        break;
      }
      directory = dirname(directory);
    }
  } catch {}
  refuse("provenance verifier unavailable");
}

function makeProvenanceVerifier(npmBinary) {
  let sigstore;
  const caches = new Map();
  // npm verifies against the Sigstore root it ships (pacote: tufForceCache). A root
  // newer than that npm is fetched once over TUF, still anchored in npm's own root.
  async function verifyBundle(bundle) {
    sigstore ??= loadSigstore(npmBinary);
    for (const forceCache of [true, false]) {
      if (!caches.has(forceCache)) caches.set(forceCache, mkdtempSync(join(tmpdir(), "npm-trust-")));
      try {
        return await sigstore.verify(bundle, {
          certificateIssuer: GITHUB_ISSUER,
          tufCachePath: caches.get(forceCache),
          tufForceCache: forceCache,
        });
      } catch {}
    }
    refuse("provenance signature invalid");
  }
  return {
    async verify(manifest, policy) {
      const listed = own(await getJson("-/npm/v1/attestations/" + encodeName(manifest.name) + "@" + manifest.version), "attestations");
      const matches = Array.isArray(listed) ? listed.filter((item) => own(item, "predicateType") === SLSA_PROVENANCE) : [];
      if (matches.length !== 1) refuse("provenance missing");
      const bundle = own(matches[0], "bundle");
      const envelope = own(bundle, "dsseEnvelope");
      if (own(envelope, "payloadType") !== "application/vnd.in-toto+json" || typeof own(envelope, "payload") !== "string") {
        refuse("provenance invalid");
      }
      const identity = own(await verifyBundle(bundle), "identity");
      const san = own(identity, "subjectAlternativeName");
      if (own(own(identity, "extensions"), "issuer") !== GITHUB_ISSUER || typeof san !== "string" || policy.repo === null) {
        refuse("signing identity changed");
      }
      let statement;
      try {
        statement = JSON.parse(Buffer.from(envelope.payload, "base64").toString("utf8"));
      } catch {
        refuse("provenance invalid");
      }
      if (own(statement, "predicateType") !== SLSA_PROVENANCE) refuse("provenance invalid");
      const subjects = own(statement, "subject");
      const digest = Buffer.from(manifest.dist.integrity.slice(7), "base64").toString("hex");
      if (
        !Array.isArray(subjects) || subjects.length !== 1 ||
        own(subjects[0], "name") !== purl(manifest.name, manifest.version) ||
        own(own(subjects[0], "digest"), "sha512") !== digest
      ) {
        refuse("provenance does not match the release");
      }
      const buildDefinition = own(own(statement, "predicate"), "buildDefinition");
      const workflow = own(own(buildDefinition, "externalParameters"), "workflow");
      const repoUrl = "https://github.com/" + policy.repo;
      const path = own(workflow, "path");
      const allowedPath = policy.workflows === null
        ? typeof path === "string" && /^\.github\/workflows\/[\w.-]+$/.test(path)
        : policy.workflows.includes(path);
      if (
        !sameRepo(own(workflow, "repository"), repoUrl) || !allowedPath ||
        !san.toLowerCase().startsWith((repoUrl + "/" + path + "@").toLowerCase())
      ) {
        refuse("signing identity changed");
      }
      const dependencies = own(buildDefinition, "resolvedDependencies");
      const source = Array.isArray(dependencies) ? dependencies[0] : undefined;
      const commit = own(own(source, "digest"), "gitCommit");
      const fromRepo = String(own(source, "uri")).toLowerCase().startsWith(("git+" + repoUrl + "@").toLowerCase());
      return fromRepo && typeof commit === "string" && /^[0-9a-f]{40}$/.test(commit) ? commit : undefined;
    },
    cleanup() {
      for (const directory of caches.values()) rmSync(directory, { recursive: true, force: true });
    },
  };
}

async function verifyRelease(manifest, policy, provenance, verifyProvenance) {
  checkRegistrySignature(manifest);
  const publisher = publisherOf(manifest);
  if (!policy.publishers.includes(publisher)) refuse("publisher changed");
  const declared = manifest.name.startsWith("@anthropic-ai/claude-code-")
    ? releaseRepo(manifest) : declaredRepo(own(manifest, "repository"));
  if (declared !== undefined && !sameRepo(declared, policy.repo)) refuse("repository changed");
  const attested = provenanceDeclared(manifest);
  if (!attested && policy.workflows !== null) refuse("provenance missing");
  const commit = attested && verifyProvenance ? await provenance.verify(manifest, policy) : undefined;
  return { manifest, publisher, attested, commit };
}

// The Claude CLI declares its repository only as a homepage. Its platform
// packages have neither field, so each needs its own pinned publisher.
function releaseRepo(manifest) {
  const repository = own(manifest, "repository");
  return declaredRepo(repository === undefined && manifest.name.startsWith("@anthropic-ai/claude-code")
    ? own(manifest, "homepage") : repository);
}

function checkContinuity(release, baseline, policy) {
  checkRegistrySignature(baseline);
  if (provenanceDeclared(baseline) && !release.attested) refuse("provenance lost");
  if (publisherOf(baseline) !== release.publisher) refuse("publisher changed");
  const original = releaseRepo(baseline);
  if ((original !== undefined || baseline.name === "@anthropic-ai/claude-code" || baseline.name.startsWith("@opencode/cli")) &&
      (!sameRepo(original, policy.repo) || !sameRepo(original, releaseRepo(release.manifest)))) {
    refuse("repository changed");
  }
}

function readLock() {
  let descriptor;
  try {
    descriptor = openSync("package-lock.json", constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    refuse("lockfile missing");
  }
  try {
    const stat = fstatSync(descriptor);
    if (!stat.isFile() || stat.size > MAX_LOCK_BYTES) refuse("lockfile invalid");
    return JSON.parse(readFileSync(descriptor, "utf8"));
  } catch (error) {
    if (error instanceof Refusal) throw error;
    refuse("lockfile invalid");
  } finally {
    closeSync(descriptor);
  }
}

let linuxLibc;
function hostLibc() {
  if (process.platform !== "linux") return undefined;
  linuxLibc ??= process.report?.getReport?.().header?.glibcVersionRuntime ? "glibc" : "musl";
  return linuxLibc;
}

function hostCompatible(entry) {
  const allowed = (list, value) => {
    if (list === undefined) return true;
    if (typeof list === "string") list = [list];
    if (!Array.isArray(list) || !list.every(item => typeof item === "string")) refuse("platform metadata invalid");
    if (list.includes("!" + value)) return false;
    return (list.length === 1 && list[0] === "any") || list.includes(value) || list.every(item => item.startsWith("!"));
  };
  return allowed(own(entry, "os"), process.platform) && allowed(own(entry, "cpu"), process.arch) &&
    (process.platform !== "linux" || allowed(own(entry, "libc"), hostLibc()));
}

// Qwen first shipped its native packages in 0.29.5. Older releases only
// install the cross-platform audio package from the vendor's namespace.
function predatesQwenNative(manifest) {
  const [major, minor, patch] = manifest.version.split(".").map(Number);
  return manifest.name === "@qwen-code/qwen-code" && major === 0 && (minor < 29 || (minor === 29 && patch < 5));
}

function hostPlatform(manifest, policy) {
  if (predatesQwenNative(manifest)) return "@qwen-code/audio-capture";
  const os = process.platform === "win32" && manifest.name.includes("opencode") ? "windows" : process.platform;
  const prefix = manifest.name === "@qwen-code/qwen-code" ? "@qwen-code/native-" : policy.platformPrefix;
  const musl = hostLibc() === "musl" && (manifest.name === "@anthropic-ai/claude-code" || manifest.name.includes("opencode"));
  return prefix + os + "-" + process.arch + (musl ? "-musl" : "");
}

function platformTargets(manifest, policy, preflight) {
  const targets = new Map();
  const prefix = policy.platformPrefix;
  const optional = own(manifest, "optionalDependencies");
  for (const [dependency, spec] of Object.entries(optional && typeof optional === "object" ? optional : {})) {
    if (prefix === null || !dependency.startsWith(prefix)) {
      if (typeof spec === "string" && spec.trimStart().startsWith("npm:")) refuse("platform package is not pinned");
      continue;
    }
    // Start from the installation name. Only Codex uses npm aliases, each
    // pointing back to the main package with the exact same platform suffix.
    const alias = manifest.name === "@openai/codex";
    const suffix = dependency.slice(prefix.length);
    const name = alias ? manifest.name : dependency;
    const version = alias ? manifest.version + "-" + suffix : manifest.version;
    if (!NAME.test(dependency) || dependency === manifest.name || !VERSION.test(version) ||
        (alias && !/^(?:darwin|linux|win32)-(?:x64|arm64)$/.test(suffix)) ||
        spec !== (alias ? "npm:" + name + "@" + version : version)) {
      refuse("platform package is not pinned");
    }
    if (policy.publishers.includes("trusted:github") && !githubPublisherId({ name, version })) refuse("publisher changed");
    targets.set(dependency, { name, version, spec });
  }
  if (!preflight && prefix !== null && !targets.has(hostPlatform(manifest, policy))) refuse("platform package missing");
  return targets;
}

function bindLockEntry(key, entry, name, version, integrity) {
  if (
    own(entry, "version") !== version || own(entry, "resolved") !== tarballUrl(name, version) ||
    own(entry, "integrity") !== integrity || (own(entry, "name") ?? key) !== name ||
    own(entry, "inBundle") === true || own(entry, "dev") === true
  ) {
    refuse("lockfile does not match the release");
  }
}

async function verifyPlatforms(release, baseline, policy, provenance, preflight) {
  const platforms = platformTargets(release.manifest, policy, preflight);
  const previous = baseline && platformTargets(baseline, policy, preflight);
  if (preflight) return;
  const { name, version } = release.manifest;
  const lock = readLock();
  const packages = own(lock, "packages");
  if (![2, 3].includes(own(lock, "lockfileVersion")) || packages === null || typeof packages !== "object") {
    refuse("lockfile invalid");
  }
  const root = own(own(packages, ""), "dependencies");
  const main = own(packages, "node_modules/" + name);
  if (own(root, name) !== version || main === undefined) {
    refuse("lockfile does not match the release");
  }
  const vendor = (key) => policy.platformPrefix !== null && typeof key === "string" &&
    (key.startsWith(policy.platformPrefix) || key === name);
  const optional = own(main, "optionalDependencies");
  for (const dependencies of [root, optional, own(main, "dependencies")]) {
    for (const [key, spec] of Object.entries(dependencies ?? {})) {
      if (key !== name && vendor(key) && platforms.get(key)?.spec !== spec) refuse("lockfile does not match the release");
    }
  }
  for (const [path, entry] of Object.entries(packages)) {
    if (path === "") continue;
    const key = path.startsWith("node_modules/") ? path.slice(path.lastIndexOf("node_modules/") + 13) : "";
    if (!NAME.test(key) || entry === null || typeof entry !== "object") refuse("lockfile invalid");
    const resolved = own(entry, "resolved");
    if (
      own(entry, "link") !== undefined ||
      !(own(entry, "inBundle") === true ||
        (typeof resolved === "string" && resolved.startsWith(REGISTRY) && LOCK_INTEGRITY.test(String(own(entry, "integrity")))))
    ) {
      refuse("lockfile has an unapproved source");
    }
    if (path === "node_modules/" + name) {
      bindLockEntry(key, entry, name, version, release.manifest.dist.integrity);
      continue;
    }
    if (platforms.has(key)) {
      if (path !== "node_modules/" + key) refuse("lockfile does not match the release");
    } else if (vendor(key) || vendor(own(entry, "name"))) {
      refuse("lockfile has an unapproved platform package");
    }
  }
  // Some Linux installs promote optional packages to root dependencies. Bind both
  // declarations and the actual install path before verifying the tarball.
  await Promise.all(Array.from(platforms, async ([key, target]) => {
    const entry = own(packages, "node_modules/" + key);
    const promoted = own(root, key);
    if (own(optional, key) !== target.spec || (promoted !== undefined && own(entry, "optional") === true)) {
      refuse("lockfile does not match the release");
    }
    // A lockfile must never get to switch off the host's signature check.
    const manifest = await fetchManifest(target.name, target.version);
    const installable = hostCompatible(manifest);
    if (!installable && key === hostPlatform(release.manifest, policy)) refuse("lockfile does not match the release");
    if (entry === undefined && !installable && promoted === undefined) return;
    if (["os", "cpu", "libc"].some(field => JSON.stringify(own(entry, field)) !== JSON.stringify(own(manifest, field)))) {
      refuse("lockfile does not match the release");
    }
    bindLockEntry(key, entry, target.name, target.version, manifest.dist.integrity);
    const verified = await verifyRelease(manifest, policy, provenance, installable);
    if (installable && previous) {
      const prior = previous.get(key);
      if (!prior && predatesQwenNative(baseline) && key.startsWith("@qwen-code/native-")) return;
      if (!prior || prior.name !== target.name) refuse("platform package missing");
      const installed = await fetchManifest(prior.name, prior.version);
      if (!hostCompatible(installed)) refuse("platform metadata invalid");
      checkContinuity(verified, installed, policy);
    }
  }));
}

let provenance;
async function main() {
  const [name, version, previous, npmBinary, mode, ...extra] = process.argv.slice(1);
  const policy = own(POLICY, name) ?? refuse("package is not approved");
  if (
    !VERSION.test(String(version)) || !(previous === "-" || VERSION.test(String(previous))) ||
    typeof npmBinary !== "string" || !npmBinary.startsWith("/") ||
    !(mode === undefined || mode === "preflight") || extra.length > 0
  ) {
    refuse("invalid arguments");
  }
  provenance = makeProvenanceVerifier(npmBinary);
  const release = await verifyRelease(await fetchManifest(name, version), policy, provenance, true);
  const baseline = previous === "-" ? undefined : await fetchManifest(name, previous);
  if (baseline) checkContinuity(release, baseline, policy);
  // The Claude packument calls its official GitHub repository "homepage".
  // A trusted-publisher flag alone never identifies a repository. A legacy
  // package without a repository must use its separately verified native path,
  // except a paired companion runtime whose lockfile pins its verified launcher
  // at the exact same version and that launcher declares the expected repository.
  if (!release.attested) {
    const declared = releaseRepo(release.manifest);
    if (!policy.repo) refuse("repository not verified");
    if (declared === undefined) {
      if (!policy.pairedLauncher || mode === "preflight") refuse("repository not verified");
      const lock = readLock();
      const packages = own(lock, "packages");
      const rootDeps = own(own(packages, ""), "dependencies");
      const launcherPolicy = own(POLICY, policy.pairedLauncher);
      if (
        !launcherPolicy ||
        !sameRepo(launcherPolicy.repo, policy.repo) ||
        own(rootDeps, policy.pairedLauncher) !== version
      ) {
        refuse("repository not verified");
      }
      const launcherManifest = await fetchManifest(policy.pairedLauncher, version);
      const launcher = await verifyRelease(launcherManifest, launcherPolicy, provenance, false);
      if (
        launcher.publisher !== release.publisher ||
        !sameRepo(releaseRepo(launcher.manifest), policy.repo)
      ) {
        refuse("repository not verified");
      }
      const launcherEntry = own(packages, "node_modules/" + policy.pairedLauncher);
      if (!launcherEntry) refuse("lockfile does not match the release");
      bindLockEntry(
        policy.pairedLauncher,
        launcherEntry,
        policy.pairedLauncher,
        version,
        launcher.manifest.dist.integrity,
      );
    } else if (!sameRepo(declared, policy.repo)) {
      refuse("repository not verified");
    }
  }
  await verifyPlatforms(release, baseline, policy, provenance, mode === "preflight");
  // The commit provenance attests the build came from; otherwise the registry's gitHead.
  const registryHead = own(release.manifest, "gitHead");
  const gitHead = release.attested
    ? release.commit
    : typeof registryHead === "string" && /^[0-9a-f]{40}$/.test(registryHead) ? registryHead : undefined;
  return {
    integrity: release.manifest.dist.integrity,
    provenance: release.attested,
    publisher: release.publisher,
    repo: policy.repo ?? "",
    ...(gitHead ? { gitHead } : {}),
  };
}

let output;
let status = 0;
try {
  output = JSON.stringify(await main()) + "\n";
} catch (error) {
  process.stderr.write("npm trust: " + (error instanceof Refusal ? error.message : "verification failed") + "\n");
  status = 1;
} finally {
  provenance?.cleanup();
}
if (status === 0) process.stdout.write(output, () => process.exit(0));
else process.exit(1);
`;
}

export const npmTrustScript = makeNpmTrustScript({
  policy: NPM_TRUST_POLICY,
  registryKeys: NPM_REGISTRY_KEYS,
});
