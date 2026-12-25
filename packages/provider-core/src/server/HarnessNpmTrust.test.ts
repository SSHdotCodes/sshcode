// @effect-diagnostics nodeBuiltinImport:off -- Runs the verifier program in Node with offline fixtures.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { useTempDirs } from "@t3tools/shared/testing/tempDirs";
import { describe, expect, it } from "vite-plus/test";

import { makeNpmTrustScript, NPM_TRUST_POLICY } from "./HarnessNpmTrust.ts";

const REGISTRY = "https://registry.npmjs.org/";
const ISSUER = "https://token.actions.githubusercontent.com";
const claude = "@anthropic-ai/claude-code";
const claudePublisher = "79befccb-0986-4cfd-98d4-36fe287f8d9d";
const codexPublisher = "7b089346-43ee-4dab-b3b6-5427a1537a49";
const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
const script = makeNpmTrustScript({
  policy: NPM_TRUST_POLICY,
  registryKeys: [
    {
      keyid: "SHA256:test-registry-key",
      key: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    },
  ],
});

// Serves fixtures by URL and refuses anything that follows redirects.
const fetchMock = `
import { readFileSync } from "node:fs";
const fixtures = JSON.parse(readFileSync(process.env.NPM_TRUST_FIXTURES, "utf8"));
if (process.env.NPM_TRUST_HOST) {
  const [platform, arch] = process.env.NPM_TRUST_HOST.split("-");
  Object.defineProperties(process, { platform: { value: platform }, arch: { value: arch } });
  process.report.getReport = () => ({ header: { glibcVersionRuntime: "2.36" } });
}
globalThis.fetch = async (url, init) => {
  if (init?.redirect !== "error") throw new Error("redirects must be refused");
  const body = fixtures[String(url)];
  return body === undefined ? new Response("{}", { status: 404 }) : new Response(JSON.stringify(body));
};
`;

// Stands in for Sigstore: the bundle says whether its signature and chain hold.
const sigstoreStub = `
exports.verify = async (bundle, options) => {
  if (bundle.fakeVerdict !== "valid") throw new Error("signature");
  if (options.certificateIssuer !== bundle.fakeIssuer) throw new Error("issuer");
  return { identity: { subjectAlternativeName: bundle.fakeSan, extensions: { issuer: bundle.fakeIssuer } } };
};
`;

type Manifest = Record<string, unknown> & {
  name: string;
  version: string;
  dist: Record<string, unknown> & { integrity: string };
};

const tarball = (name: string, version: string) =>
  `${REGISTRY}${name}/-/${name.slice(name.lastIndexOf("/") + 1)}-${version}.tgz`;
const encodeName = (name: string) => name.replace("/", "%2f");

function release(
  name: string,
  version: string,
  options: {
    readonly trusted?: boolean;
    readonly provenance?: boolean;
    readonly publisherId?: string;
  } = {},
): Manifest {
  const integrity = `sha512-${NodeCrypto.createHash("sha512").update(`${name}@${version}`).digest("base64")}`;
  const sig = NodeCrypto.sign("sha256", Buffer.from(`${name}@${version}:${integrity}`), privateKey);
  return {
    name,
    version,
    _npmUser:
      options.trusted === false
        ? { name: "xai-security" }
        : {
            name: "GitHub Actions",
            trustedPublisher: {
              id: "github",
              oidcConfigId:
                options.publisherId ?? (name === claude ? claudePublisher : codexPublisher),
            },
          },
    dist: {
      integrity,
      tarball: tarball(name, version),
      signatures: [{ keyid: "SHA256:test-registry-key", sig: sig.toString("base64") }],
      ...(options.provenance
        ? { attestations: { provenance: { predicateType: "https://slsa.dev/provenance/v1" } } }
        : {}),
    },
  };
}

function provenanceFor(
  manifest: Manifest,
  overrides: { readonly san?: string; readonly verdict?: string; readonly digest?: string } = {},
) {
  const repo = "https://github.com/openai/codex";
  const statement = {
    _type: "https://in-toto.io/Statement/v1",
    predicateType: "https://slsa.dev/provenance/v1",
    subject: [
      {
        name: `pkg:npm/${manifest.name.replace(/^@/, "%40")}@${manifest.version}`,
        digest: {
          sha512:
            overrides.digest ??
            Buffer.from(manifest.dist.integrity.slice(7), "base64").toString("hex"),
        },
      },
    ],
    predicate: {
      buildDefinition: {
        externalParameters: {
          workflow: { repository: repo, path: ".github/workflows/rust-release.yml" },
        },
        resolvedDependencies: [
          { uri: `git+${repo}@refs/tags/rust-v1.2.3`, digest: { gitCommit: "a".repeat(40) } },
        ],
      },
    },
  };
  return {
    attestations: [
      {
        predicateType: "https://slsa.dev/provenance/v1",
        bundle: {
          dsseEnvelope: {
            payloadType: "application/vnd.in-toto+json",
            payload: Buffer.from(JSON.stringify(statement)).toString("base64"),
          },
          fakeVerdict: overrides.verdict ?? "valid",
          fakeIssuer: ISSUER,
          fakeSan:
            overrides.san ?? `${repo}/.github/workflows/rust-release.yml@refs/tags/rust-v1.2.3`,
        },
      },
    ],
  };
}

function lockFor(
  main: Manifest,
  platforms: ReadonlyArray<[string, Manifest, string[]]>,
): { lockfileVersion: number; packages: Record<string, Record<string, unknown>> } {
  return {
    lockfileVersion: 3,
    packages: {
      "": { dependencies: { [main.name]: main.version } },
      [`node_modules/${main.name}`]: {
        version: main.version,
        resolved: main.dist.tarball,
        integrity: main.dist.integrity,
        optionalDependencies: structuredClone(main.optionalDependencies),
      },
      ...Object.fromEntries(
        platforms.map(([key, manifest, [os, cpu]]) => [
          `node_modules/${key}`,
          {
            ...(key === manifest.name ? {} : { name: manifest.name }),
            version: manifest.version,
            resolved: manifest.dist.tarball,
            integrity: manifest.dist.integrity,
            optional: true,
            os: [os],
            cpu: [cpu],
          },
        ]),
      ),
    },
  };
}

describe("npmTrustScript", () => {
  const makeTempDir = useTempDirs();

  function run(input: {
    readonly fixtures: Record<string, unknown>;
    readonly args: ReadonlyArray<string>;
    readonly lock?: unknown;
    readonly host?: string;
  }) {
    const root = makeTempDir("npm-trust-test-");
    const npmRoot = NodePath.join(root, "npm");
    NodeFS.mkdirSync(NodePath.join(npmRoot, "bin"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(npmRoot, "node_modules", "sigstore"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(npmRoot, "package.json"), '{"name":"npm"}');
    NodeFS.writeFileSync(NodePath.join(npmRoot, "bin", "npm-cli.js"), "");
    NodeFS.writeFileSync(
      NodePath.join(npmRoot, "node_modules", "sigstore", "package.json"),
      '{"name":"sigstore","main":"index.js"}',
    );
    NodeFS.writeFileSync(
      NodePath.join(npmRoot, "node_modules", "sigstore", "index.js"),
      sigstoreStub,
    );
    const staging = NodePath.join(root, "staging");
    NodeFS.mkdirSync(staging);
    if (input.lock !== undefined) {
      NodeFS.writeFileSync(NodePath.join(staging, "package-lock.json"), JSON.stringify(input.lock));
    }
    const fixturesPath = NodePath.join(root, "fixtures.json");
    NodeFS.writeFileSync(fixturesPath, JSON.stringify(input.fixtures));
    const mockPath = NodePath.join(root, "fetch-mock.mjs");
    NodeFS.writeFileSync(mockPath, fetchMock);
    const result = NodeChildProcess.spawnSync(
      process.execPath,
      [
        "--import",
        NodeURL.pathToFileURL(mockPath).href,
        "--input-type=module",
        "-e",
        script,
        ...input.args.map((arg) =>
          arg === "$NPM" ? NodePath.join(npmRoot, "bin", "npm-cli.js") : arg,
        ),
      ],
      {
        cwd: staging,
        encoding: "utf8",
        env: { ...process.env, NPM_TRUST_FIXTURES: fixturesPath, NPM_TRUST_HOST: input.host },
        timeout: 30_000,
      },
    );
    return { status: result.status, stdout: result.stdout, stderr: result.stderr.trim() };
  }

  const refusal = (reason: string) => ({ status: 1, stdout: "", stderr: `npm trust: ${reason}` });

  function codexRelease(
    options: {
      readonly main?: (manifest: Manifest) => void;
      readonly provenance?: Parameters<typeof provenanceFor>[1];
      readonly platformIntegrity?: string;
    } = {},
  ) {
    const main = release("@openai/codex", "1.2.3", { provenance: true });
    const previous = release(main.name, "1.2.2", { provenance: true });
    main.repository = { type: "git", url: "git+https://github.com/openai/codex.git" };
    const hosts = ["linux-x64", "darwin-arm64", "darwin-x64"];
    const fixtures: Record<string, unknown> = {};
    const entries: Array<[string, Manifest, string[]]> = [];
    for (const item of [main, previous]) {
      const optional: Record<string, string> = {};
      for (const host of hosts) {
        const key = `@openai/codex-${host}`;
        const platform = release(item.name, `${item.version}-${host}`, { provenance: true });
        const [os, cpu] = host.split("-");
        platform.os = [os];
        platform.cpu = [cpu];
        optional[key] = `npm:@openai/codex@${platform.version}`;
        fixtures[`${REGISTRY}${encodeName(platform.name)}/${platform.version}`] = platform;
        if (item === main) entries.push([key, platform, host.split("-")]);
      }
      item.optionalDependencies = optional;
    }
    options.main?.(main);
    const lock = lockFor(main, entries);
    if (options.platformIntegrity !== undefined) {
      lock.packages["node_modules/@openai/codex-linux-x64"]!.integrity = options.platformIntegrity;
    }
    for (const manifest of [main, ...entries.map(([, platform]) => platform), previous]) {
      fixtures[`${REGISTRY}${encodeName(manifest.name)}/${manifest.version}`] = manifest;
      fixtures[
        `${REGISTRY}-/npm/v1/attestations/${encodeName(manifest.name)}@${manifest.version}`
      ] = provenanceFor(manifest, manifest === main ? options.provenance : {});
    }
    return { main, fixtures, lock, previous };
  }
  const codexArgs = ["@openai/codex", "1.2.3", "1.2.2", "$NPM"];

  function claudeRelease(host: "linux-x64" | "darwin-arm64" = "linux-x64") {
    const main = release(claude, "2.1.352");
    const previous = release(claude, "2.1.351");
    const key = `${claude}-${host}`;
    const publisherId =
      host === "linux-x64"
        ? "1c30bd1e-8574-42ea-bf12-327f6a821599"
        : "e986c13a-87bb-4729-b634-a1f0f9f7de0b";
    const platform = release(key, main.version, { publisherId });
    const prior = release(key, previous.version, { publisherId });
    for (const item of [main, previous]) {
      item.homepage = "https://github.com/anthropics/claude-code";
      item.optionalDependencies = { [key]: item.version };
    }
    const [os, cpu] = host.split("-");
    for (const item of [platform, prior]) {
      item.os = [os];
      item.cpu = [cpu];
    }
    const lock = lockFor(main, [[key, platform, host.split("-")]]);
    const fixtures = Object.fromEntries(
      [main, previous, platform, prior].map((item) => [
        `${REGISTRY}${encodeName(item.name)}/${item.version}`,
        item,
      ]),
    );
    return {
      host,
      key,
      main,
      previous,
      platform,
      prior,
      fixtures,
      lock,
      args: [claude, main.version, previous.version, "$NPM"],
    };
  }

  it.each(["linux-x64", "darwin-arm64"] as const)(
    "binds the %s platform to its installed publisher and provenance",
    (host) => {
      const valid = claudeRelease(host);
      expect(run(valid).status).toBe(0);

      const lost = claudeRelease(host);
      lost.prior.dist.attestations = {
        provenance: { predicateType: "https://slsa.dev/provenance/v1" },
      };
      expect(run(lost)).toEqual(refusal("provenance lost"));

      const switched = claudeRelease(host);
      switched.prior._npmUser = { name: "mallory" };
      expect(run(switched)).toEqual(refusal("publisher changed"));

      const moved = claudeRelease(host);
      moved.prior.repository = "github:mallory/claude-code";
      expect(run(moved)).toEqual(refusal("repository changed"));

      const stripped = claudeRelease(host);
      stripped.prior.repository = "github:anthropics/claude-code";
      expect(run(stripped)).toEqual(refusal("repository changed"));

      const missing = claudeRelease(host);
      delete missing.fixtures[`${REGISTRY}${encodeName(missing.key)}/${missing.previous.version}`];
      expect(run(missing)).toEqual(refusal("release not found"));
    },
  );

  it("pins GitHub publisher configurations separately for each package, even on first install", () => {
    for (const target of ["main", "platform", "previous", "prior"] as const) {
      const changed = claudeRelease();
      changed[target]._npmUser = {
        name: "GitHub Actions",
        trustedPublisher: { id: "github", oidcConfigId: "11111111-1111-4111-8111-111111111111" },
      };
      if (target === "main" || target === "platform") changed.args[2] = "-";
      expect(run(changed)).toEqual(refusal("publisher changed"));
    }
    const swapped = claudeRelease();
    swapped.platform._npmUser = swapped.main._npmUser;
    expect(run(swapped)).toEqual(refusal("publisher changed"));

    const unconfigured = claudeRelease();
    unconfigured.main._npmUser = { name: "GitHub Actions", trustedPublisher: { id: "github" } };
    expect(run(unconfigured)).toEqual(refusal("publisher changed"));
  });

  it("allows a known Claude configuration rotation only for its recorded versions and packages", () => {
    const fixture = claudeRelease();
    const { key, fixtures, args } = fixture;
    const old = release(claude, "2.1.341", { publisherId: "df15d230-bb3e-43de-b950-7df4011b9a31" });
    old.homepage = fixture.main.homepage;
    old.optionalDependencies = { [key]: old.version };
    const oldPlatform = release(key, old.version, {
      publisherId: "f2a94ef1-53ba-4a11-8b7e-684058378693",
    });
    fixtures[`${REGISTRY}${encodeName(claude)}/${old.version}`] = old;
    fixtures[`${REGISTRY}${encodeName(key)}/${old.version}`] = oldPlatform;
    args[2] = old.version;
    expect(run(fixture).status).toBe(0);
    fixture.platform._npmUser = oldPlatform._npmUser;
    expect(run(fixture)).toEqual(refusal("publisher changed"));
  });

  it("rejects a substituted platform even when the lock and promoted dependency agree", () => {
    for (const target of ["@elsewhere/cli", "@anthropic-ai/claude-code-other", "other"]) {
      const { main, fixtures, key, host, args } = claudeRelease();
      const other = release(target, main.version);
      other.dist.signatures = [];
      const alias = `npm:${target}@${main.version}`;
      main.optionalDependencies = { [key]: alias };
      const lock = lockFor(main, [[key, other, host.split("-")]]);
      lock.packages[""]!.dependencies = { [claude]: main.version, [key]: alias };
      fixtures[`${REGISTRY}${encodeName(target)}/${main.version}`] = other;
      expect(run({ fixtures, lock, host, args })).toEqual(
        refusal("platform package is not pinned"),
      );
      expect(run({ fixtures, host, args: [...args, "preflight"] })).toEqual(
        refusal("platform package is not pinned"),
      );
    }
    const unsigned = claudeRelease();
    unsigned.platform.dist.signatures = [];
    expect(run(unsigned)).toEqual(refusal("registry signature missing"));
  });

  it("rejects alias drift in the candidate or installed Codex manifest", () => {
    for (const alias of [
      "npm:@elsewhere/cli@1.2.3-linux-x64",
      "npm:@openai/codex@1.2.3-darwin-arm64",
      "npm:@openai/codex@1.2.2-linux-x64",
      "1.2.3",
    ]) {
      const fixture = codexRelease();
      fixture.main.optionalDependencies = { "@openai/codex-linux-x64": alias };
      expect(run({ ...fixture, host: "linux-x64", args: codexArgs })).toEqual(
        refusal("platform package is not pinned"),
      );
    }
    const drifted = codexRelease();
    drifted.previous.optionalDependencies = {
      "@openai/codex-linux-x64": "npm:@elsewhere/cli@1.2.2",
    };
    expect(run({ ...drifted, host: "linux-x64", args: codexArgs })).toEqual(
      refusal("platform package is not pinned"),
    );
  });

  it("verifies the host Codex alias's own signature and installed package", () => {
    const { fixtures, lock } = codexRelease();
    const host = "darwin-arm64";
    const url = `${REGISTRY}@openai%2fcodex`;
    const attestation = `${REGISTRY}-/npm/v1/attestations/@openai%2fcodex@1.2.3-${host}`;
    const valid = fixtures[attestation];
    delete fixtures[attestation];
    const input = { fixtures, lock, host, args: codexArgs };
    expect(run(input)).toEqual(refusal("release not found"));
    fixtures[attestation] = valid;
    const old = release("@openai/codex", "1.2.2-darwin-arm64", { provenance: true });
    old.dist.signatures = [];
    fixtures[`${url}/${old.version}`] = old;
    expect(run(input)).toEqual(refusal("registry signature missing"));
  });

  it("requires the host platform at its actual install path with matching platform metadata", () => {
    for (const host of ["linux-x64", "darwin-arm64"] as const) {
      const missing = claudeRelease(host);
      delete missing.lock.packages[`node_modules/${missing.key}`];
      expect(run(missing)).toEqual(refusal("lockfile does not match the release"));

      const nested = claudeRelease(host);
      const path = `node_modules/${nested.key}`;
      nested.lock.packages[`node_modules/unrelated/${path}`] = nested.lock.packages[path]!;
      delete nested.lock.packages[path];
      expect(run(nested)).toEqual(refusal("lockfile does not match the release"));

      const wrongHost = claudeRelease(host);
      wrongHost.lock.packages[path]!.cpu = ["s390x"];
      expect(run(wrongHost)).toEqual(refusal("lockfile does not match the release"));
      wrongHost.platform.cpu = ["s390x"];
      expect(run(wrongHost)).toEqual(refusal("lockfile does not match the release"));

      const omitted = claudeRelease(host);
      delete omitted.main.optionalDependencies;
      delete omitted.lock.packages[`node_modules/${claude}`]!.optionalDependencies;
      delete omitted.lock.packages[path];
      expect(run(omitted)).toEqual(refusal("platform package missing"));
    }
  });

  it("checks the install name and alias in both the main and promoted lock dependencies", () => {
    const promoted = claudeRelease();
    const { key, main, lock } = promoted;
    const alias = "npm:@elsewhere/unsigned@2.1.352";
    delete lock.packages[`node_modules/${key}`]!.optional;
    lock.packages[""]!.dependencies = { [claude]: main.version, [key]: alias };
    expect(run(promoted)).toEqual(refusal("lockfile does not match the release"));
    lock.packages[""]!.dependencies = { [claude]: main.version, [key]: main.version };
    expect(run(promoted).status).toBe(0);
    lock.packages[`node_modules/${claude}`]!.optionalDependencies = {
      [key]: main.version,
      [`${claude}-linux-arm64`]: alias,
    };
    expect(run(promoted)).toEqual(refusal("lockfile does not match the release"));
    lock.packages[`node_modules/${claude}`]!.optionalDependencies = { [key]: alias };
    expect(run(promoted)).toEqual(refusal("lockfile does not match the release"));

    const unexpected = claudeRelease();
    unexpected.lock.packages[`node_modules/${claude}-linux-arm64`] = {
      ...lock.packages[`node_modules/${key}`],
      name: "@elsewhere/unsigned",
    };
    expect(run(unexpected)).toEqual(refusal("lockfile has an unapproved platform package"));
  });

  it("accepts a signed release with provenance and its aliased platform packages", () => {
    const { main, fixtures, lock } = codexRelease();
    const result = run({ fixtures, lock, args: codexArgs });
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual({
      integrity: main.dist.integrity,
      provenance: true,
      publisher: "trusted:github",
      repo: "openai/codex",
      gitHead: "a".repeat(40),
    });
  });

  it("accepts a trusted-published release without provenance before a lock exists", () => {
    const main = release("@anthropic-ai/claude-code", "2.0.1");
    main.homepage = "https://github.com/anthropics/claude-code";
    main.gitHead = "b".repeat(40);
    const result = run({
      fixtures: { [`${REGISTRY}${encodeName(main.name)}/2.0.1`]: main },
      args: [main.name, "2.0.1", "-", "$NPM", "preflight"],
    });
    expect(JSON.parse(result.stdout)).toEqual({
      integrity: main.dist.integrity,
      provenance: false,
      publisher: "trusted:github",
      repo: "anthropics/claude-code",
      gitHead: "b".repeat(40),
    });
  });

  it("requires an actual repository even with a valid npm signature", () => {
    for (const homepage of [undefined, "https://github.com/different/claude-code"]) {
      const main = release("@anthropic-ai/claude-code", "2.0.1");
      main.homepage = homepage;
      expect(
        run({
          fixtures: { [`${REGISTRY}${encodeName(main.name)}/2.0.1`]: main },
          args: [main.name, "2.0.1", "-", "$NPM", "preflight"],
        }),
      ).toEqual(refusal("repository not verified"));
    }
  });

  it("refuses a changed publisher, repository, or signing identity", () => {
    const classic = codexRelease({
      main: (manifest) => {
        manifest._npmUser = { name: "mallory" };
      },
    });
    expect(run({ ...classic, args: codexArgs })).toEqual(refusal("publisher changed"));

    const moved = codexRelease({
      main: (manifest) => {
        manifest.repository = "https://github.com/mallory/codex";
      },
    });
    expect(run({ ...moved, args: codexArgs })).toEqual(refusal("repository changed"));

    const forked = codexRelease({
      provenance: {
        san: "https://github.com/mallory/codex/.github/workflows/rust-release.yml@refs/heads/main",
      },
    });
    expect(run({ ...forked, args: codexArgs })).toEqual(refusal("signing identity changed"));

    const renamed = codexRelease({
      provenance: {
        san: "https://github.com/openai/codex/.github/workflows/other.yml@refs/heads/main",
      },
    });
    expect(run({ ...renamed, args: codexArgs })).toEqual(refusal("signing identity changed"));
  });

  it("refuses corrupted registry or provenance signatures and mismatched attestations", () => {
    const corrupted = codexRelease({
      main: (manifest) => {
        const signatures = manifest.dist.signatures as Array<{ sig: string }>;
        const bytes = Buffer.from(signatures[0]!.sig, "base64");
        bytes[bytes.length - 1] = (bytes.at(-1) ?? 0) ^ 1;
        signatures[0]!.sig = bytes.toString("base64");
      },
    });
    expect(run({ ...corrupted, args: codexArgs })).toEqual(refusal("registry signature invalid"));

    const unsigned = codexRelease({
      main: (manifest) => {
        manifest.dist.signatures = [];
      },
    });
    expect(run({ ...unsigned, args: codexArgs })).toEqual(refusal("registry signature missing"));

    const forged = codexRelease({ provenance: { verdict: "invalid" } });
    expect(run({ ...forged, args: codexArgs })).toEqual(refusal("provenance signature invalid"));

    const otherTarball = codexRelease({ provenance: { digest: "00".repeat(64) } });
    expect(run({ ...otherTarball, args: codexArgs })).toEqual(
      refusal("provenance does not match the release"),
    );
  });

  it("refuses a release that lost the provenance its policy or previous version had", () => {
    const stripped = codexRelease({
      main: (manifest) => {
        delete manifest.dist.attestations;
      },
    });
    expect(run({ ...stripped, args: codexArgs })).toEqual(refusal("provenance missing"));

    const main = release("@anthropic-ai/claude-code", "2.0.1");
    const previous = release("@anthropic-ai/claude-code", "2.0.0", { provenance: true });
    const fixtures = {
      [`${REGISTRY}${encodeName(main.name)}/2.0.1`]: main,
      [`${REGISTRY}${encodeName(main.name)}/2.0.0`]: previous,
    };
    expect(run({ fixtures, args: [main.name, "2.0.1", "2.0.0", "$NPM", "preflight"] })).toEqual(
      refusal("provenance lost"),
    );

    const tokenPublish = release("@anthropic-ai/claude-code", "2.0.2", { trusted: false });
    expect(
      run({
        fixtures: { [`${REGISTRY}${encodeName(main.name)}/2.0.2`]: tokenPublish },
        args: [main.name, "2.0.2", "-", "$NPM", "preflight"],
      }),
    ).toEqual(refusal("publisher changed"));
  });

  it("refuses a lock that does not pin the verified release and platform packages", () => {
    const { fixtures, lock } = codexRelease();
    const otherMain = structuredClone(lock);
    otherMain.packages["node_modules/@openai/codex"]!.integrity = `sha512-${"A".repeat(86)}==`;
    expect(run({ fixtures, lock: otherMain, args: codexArgs })).toEqual(
      refusal("lockfile does not match the release"),
    );

    const otherPlatform = codexRelease({ platformIntegrity: `sha512-${"B".repeat(86)}==` });
    expect(run({ ...otherPlatform, args: codexArgs })).toEqual(
      refusal("lockfile does not match the release"),
    );

    const offRegistry = structuredClone(lock);
    offRegistry.packages["node_modules/@openai/codex-darwin-arm64"]!.resolved =
      "https://example.test/codex.tgz";
    expect(run({ fixtures, lock: offRegistry, args: codexArgs })).toEqual(
      refusal("lockfile has an unapproved source"),
    );

    const extraPlatform = structuredClone(lock);
    extraPlatform.packages["node_modules/@openai/codex-linux-arm64"] = {
      ...extraPlatform.packages["node_modules/@openai/codex-linux-x64"]!,
      version: "1.2.3-linux-arm64",
    };
    expect(run({ fixtures, lock: extraPlatform, args: codexArgs })).toEqual(
      refusal("lockfile has an unapproved platform package"),
    );

    expect(run({ fixtures, args: codexArgs })).toEqual(refusal("lockfile missing"));
  });

  it("refuses packages and arguments outside the policy", () => {
    expect(run({ fixtures: {}, args: ["left-pad", "1.0.0", "-", "$NPM"] })).toEqual(
      refusal("package is not approved"),
    );
    expect(run({ fixtures: {}, args: ["@openai/codex", "latest", "-", "$NPM"] })).toEqual(
      refusal("invalid arguments"),
    );
    expect(run({ fixtures: {}, args: ["@openai/codex", "1.2.3", "-", "$NPM", "install"] })).toEqual(
      refusal("invalid arguments"),
    );
  });

  it("allows an omitted repository only for @minimax-ai/code paired with @minimax-ai/code-acp at the same version", () => {
    const launcherName = "@minimax-ai/code-acp";
    const runtimeName = "@minimax-ai/code";
    const minimaxManifest = (
      name: string,
      version: string,
      extra: Record<string, unknown> = {},
    ): Manifest => {
      const m = release(name, version, { trusted: false });
      m._npmUser = { name: "zhangyxy" };
      return Object.assign(m, extra);
    };
    const buildFixture = (
      overrides: {
        readonly launcherRepo?: unknown;
        readonly runtimeExtra?: Record<string, unknown>;
        readonly launcherLockVersion?: string;
        readonly omitLauncherInLock?: boolean;
      } = {},
    ) => {
      const launcher = minimaxManifest(
        launcherName,
        "0.9.1",
        overrides.launcherRepo === undefined
          ? {
              repository: {
                type: "git",
                url: "git+https://github.com/MiniMax-AI/minimax-code.git",
              },
            }
          : overrides.launcherRepo === null
            ? {}
            : { repository: overrides.launcherRepo },
      );
      const runtime = minimaxManifest(runtimeName, "0.9.1", overrides.runtimeExtra);
      const prevRuntime = minimaxManifest(runtimeName, "0.8.9");
      const launcherVersion = overrides.launcherLockVersion ?? "0.9.1";
      const launcherOther =
        launcherVersion === "0.9.1"
          ? launcher
          : minimaxManifest(launcherName, launcherVersion, {
              repository: {
                type: "git",
                url: "git+https://github.com/MiniMax-AI/minimax-code.git",
              },
            });
      const dependencies: Record<string, string> = { [runtimeName]: "0.9.1" };
      const packages: Record<string, Record<string, unknown>> = {
        "": { dependencies },
        [`node_modules/${runtimeName}`]: {
          version: runtime.version,
          resolved: runtime.dist.tarball,
          integrity: runtime.dist.integrity,
        },
      };
      if (!overrides.omitLauncherInLock) {
        dependencies[launcherName] = launcherVersion;
        packages[`node_modules/${launcherName}`] = {
          version: launcherOther.version,
          resolved: launcherOther.dist.tarball,
          integrity: launcherOther.dist.integrity,
        };
      }
      const fixtures: Record<string, unknown> = {
        [`${REGISTRY}${encodeName(launcherName)}/${launcher.version}`]: launcher,
        [`${REGISTRY}${encodeName(launcherName)}/${launcherOther.version}`]: launcherOther,
        [`${REGISTRY}${encodeName(runtimeName)}/${runtime.version}`]: runtime,
        [`${REGISTRY}${encodeName(runtimeName)}/${prevRuntime.version}`]: prevRuntime,
      };
      return {
        fixtures,
        lock: { lockfileVersion: 3, packages },
        args: [runtimeName, "0.9.1", "0.8.9", "$NPM"],
      };
    };

    // Omitted repository on @minimax-ai/code passes when paired with @minimax-ai/code-acp@0.9.1.
    const ok = run(buildFixture());
    expect(ok.status).toBe(0);
    expect(JSON.parse(ok.stdout)).toMatchObject({
      publisher: "npm:zhangyxy",
      repo: "MiniMax-AI/minimax-code",
      provenance: false,
    });

    // Wrong repository on @minimax-ai/code is still refused.
    expect(
      run(
        buildFixture({
          runtimeExtra: { repository: "git+https://github.com/other/minimax-code.git" },
        }),
      ),
    ).toEqual(refusal("repository changed"));

    // Wrong publisher on @minimax-ai/code is still refused.
    expect(run(buildFixture({ runtimeExtra: { _npmUser: { name: "someone" } } }))).toEqual(
      refusal("publisher changed"),
    );

    // Unpaired or version-mismatched launcher is refused.
    expect(run(buildFixture({ omitLauncherInLock: true }))).toEqual(
      refusal("repository not verified"),
    );
    expect(run(buildFixture({ launcherLockVersion: "0.8.9" }))).toEqual(
      refusal("repository not verified"),
    );

    // Preflight without a lockfile pairing the launcher is refused.
    const pre = buildFixture();
    expect(run({ fixtures: pre.fixtures, args: [...pre.args, "preflight"] })).toEqual(
      refusal("repository not verified"),
    );

    // The launcher itself (@minimax-ai/code-acp) may never omit repository.
    const noLauncherRepo = buildFixture({ launcherRepo: null });
    expect(run(noLauncherRepo)).toEqual(refusal("repository not verified"));
    expect(run({ ...noLauncherRepo, args: [launcherName, "0.9.1", "-", "$NPM"] })).toEqual(
      refusal("repository not verified"),
    );
  });
});
