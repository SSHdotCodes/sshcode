// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- Synthetic owner homes, release slots and Sigstore certificates on disk and in memory.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { NPM_TRUST_POLICY } from "@t3tools/provider-core/server/HarnessNpmTrust";
import { useTempDirs } from "@t3tools/shared/testing/tempDirs";
import { describe, expect, it } from "vite-plus/test";

import {
  execFailure,
  pickVibeWheel,
  sameRepository,
  stageMacSteeringWith,
  type ApprovedSteeringRelease,
  type MacSteeringHost,
} from "./MacSteeringTrust.ts";
import {
  SIGSTORE_PUBLIC_GOOD,
  verifyVibeProvenance,
  type SigstoreTrust,
} from "./MacVibeProvenance.ts";

const tempDir = useTempDirs();
const COMMIT = "a".repeat(40);
const sha256 = (bytes: string | Uint8Array) =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");
const sri512 = (bytes: string) =>
  "sha512-" + NodeCrypto.createHash("sha512").update(bytes).digest("base64");

function write(file: string, body: string, mode = 0o644) {
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true, mode: 0o755 });
  NodeFS.writeFileSync(file, body);
  NodeFS.chmodSync(file, mode);
}

interface Call {
  readonly program: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

/** Minimal DER, enough for X.509 certificates Node's OpenSSL parses and verifies. */
function der(tag: number, ...parts: ReadonlyArray<Uint8Array>) {
  const body = Buffer.concat(parts);
  const size =
    body.length < 0x80
      ? [body.length]
      : body.length < 0x100
        ? [0x81, body.length]
        : [0x82, body.length >> 8, body.length & 0xff];
  return Buffer.concat([Buffer.from([tag, ...size]), body]);
}
const seq = (...parts: ReadonlyArray<Uint8Array>) => der(0x30, ...parts);
function oid(dotted: string) {
  const [first, second, ...rest] = dotted.split(".").map(Number);
  const bytes = [first! * 40 + second!];
  for (const arc of rest) {
    const chunk = [arc & 0x7f];
    for (let value = arc >> 7; value > 0; value >>= 7) chunk.unshift((value & 0x7f) | 0x80);
    bytes.push(...chunk);
  }
  return der(0x06, Buffer.from(bytes));
}
const utf8 = (text: string) => der(0x0c, Buffer.from(text));
const utcTime = (date: Date) =>
  der(0x17, Buffer.from(date.toISOString().slice(2, 19).replace(/[-T:]/g, "") + "Z"));
const commonName = (name?: string) =>
  name ? seq(der(0x31, seq(oid("2.5.4.3"), utf8(name)))) : seq();
const extension = (id: string, value: Uint8Array, critical = false) =>
  seq(oid(id), ...(critical ? [der(0x01, Buffer.from([0xff]))] : []), der(0x04, value));
let serial = 0;
function certificate(input: {
  readonly subject?: string;
  readonly issuer: string;
  readonly key: NodeCrypto.KeyObject;
  readonly signer: NodeCrypto.KeyObject;
  readonly from: Date;
  readonly to: Date;
  readonly extensions: ReadonlyArray<Uint8Array>;
}) {
  const algorithm = seq(oid("1.2.840.10045.4.3.2"));
  const tbs = seq(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, Buffer.from([1, ++serial])),
    algorithm,
    commonName(input.issuer),
    seq(utcTime(input.from), utcTime(input.to)),
    commonName(input.subject),
    input.key.export({ type: "spki", format: "der" }),
    der(0xa3, seq(...input.extensions)),
  );
  const signature = NodeCrypto.sign("sha256", tbs, input.signer);
  return seq(tbs, algorithm, der(0x03, Buffer.concat([Buffer.from([0]), signature])));
}
const ecKeys = () => NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });

/** A stand-in Fulcio CA and Rekor log, so synthetic wheels carry fully verifiable provenance. */
const SYNTHETIC = (() => {
  const root = ecKeys();
  const intermediate = ecKeys();
  const rekor = ecKeys();
  const ca = [extension("2.5.29.19", seq(der(0x01, Buffer.from([0xff]))), true)];
  const window = { from: new Date("2020-01-01T00:00:00Z"), to: new Date("2040-01-01T00:00:00Z") };
  const rekorKey = rekor.publicKey.export({ type: "spki", format: "der" });
  const trust: SigstoreTrust = {
    fulcioRoot: certificate({
      subject: "synthetic root",
      issuer: "synthetic root",
      key: root.publicKey,
      signer: root.privateKey,
      extensions: ca,
      ...window,
    }).toString("base64"),
    fulcioIntermediate: certificate({
      subject: "synthetic intermediate",
      issuer: "synthetic root",
      key: intermediate.publicKey,
      signer: root.privateKey,
      extensions: ca,
      ...window,
    }).toString("base64"),
    rekorKey: rekorKey.toString("base64"),
  };
  return { trust, intermediate: intermediate.privateKey, rekor: rekor.privateKey, rekorKey };
})();

/**
 * PEP 740 provenance as PyPI serves it, signed by a synthetic Fulcio leaf for Mistral's
 * release workflow. `claims` overrides Fulcio claims (undefined drops one); `forge` signs
 * other bytes than the statement while the log still records that signature.
 */
function signedProvenance(input: {
  readonly filename: string;
  readonly sha256: string;
  readonly version?: string;
  readonly commit?: string;
  readonly claims?: Record<number, string | undefined>;
  readonly publisher?: Record<string, unknown>;
  readonly forge?: boolean;
}) {
  const version = input.version ?? "3.3.0";
  const commit = input.commit ?? COMMIT;
  const when = 1_797_353_819;
  const workflow = `https://github.com/mistralai/mistral-vibe/.github/workflows/release.yml@refs/tags/v${version}`;
  const claims: Record<number, string | undefined> = {
    8: "https://token.actions.githubusercontent.com",
    9: workflow,
    10: commit,
    11: "github-hosted",
    12: "https://github.com/mistralai/mistral-vibe",
    13: commit,
    14: `refs/tags/v${version}`,
    15: "1112533539",
    17: "132372032",
    ...input.claims,
  };
  const leaf = ecKeys();
  const cert = certificate({
    issuer: "synthetic intermediate",
    key: leaf.publicKey,
    signer: SYNTHETIC.intermediate,
    from: new Date((when - 60) * 1000),
    to: new Date((when + 600) * 1000),
    extensions: [
      extension("2.5.29.17", seq(der(0x86, Buffer.from(workflow))), true),
      extension("2.5.29.37", seq(oid("1.3.6.1.5.5.7.3.3"))),
      ...Object.entries(claims).flatMap(([claim, value]) =>
        value === undefined ? [] : [extension("1.3.6.1.4.1.57264.1." + claim, utf8(value))],
      ),
    ],
  });
  const statement = Buffer.from(
    JSON.stringify({
      _type: "https://in-toto.io/Statement/v1",
      subject: [{ name: input.filename, digest: { sha256: input.sha256 } }],
      predicateType: "https://docs.pypi.org/attestations/publish/v1",
      predicate: {},
    }),
  );
  const signed = input.forge
    ? Buffer.from("another statement")
    : Buffer.concat([
        Buffer.from(`DSSEv1 28 application/vnd.in-toto+json ${statement.length} `),
        statement,
      ]);
  const signature = NodeCrypto.sign("sha256", signed, leaf.privateKey).toString("base64");
  const pem =
    "-----BEGIN CERTIFICATE-----\n" +
    cert
      .toString("base64")
      .match(/.{1,64}/g)!
      .join("\n") +
    "\n-----END CERTIFICATE-----\n";
  const body = Buffer.from(
    JSON.stringify({
      apiVersion: "0.0.1",
      kind: "dsse",
      spec: {
        payloadHash: { algorithm: "sha256", value: sha256(statement) },
        signatures: [{ signature, verifier: Buffer.from(pem).toString("base64") }],
      },
    }),
  ).toString("base64");
  const logId = NodeCrypto.createHash("sha256").update(SYNTHETIC.rekorKey).digest();
  const logIndex = 4_421_345_429;
  const promise = JSON.stringify({
    body,
    integratedTime: when,
    logID: logId.toString("hex"),
    logIndex,
  });
  return {
    version: 1,
    attestation_bundles: [
      {
        publisher: input.publisher ?? {
          kind: "GitHub",
          repository: "mistralai/mistral-vibe",
          workflow: "release.yml",
          environment: "pypi",
        },
        attestations: [
          {
            version: 1,
            envelope: { statement: statement.toString("base64"), signature },
            verification_material: {
              certificate: cert.toString("base64"),
              transparency_entries: [
                {
                  logIndex: String(logIndex),
                  logId: { keyId: logId.toString("base64") },
                  kindVersion: { kind: "dsse", version: "0.0.1" },
                  integratedTime: String(when),
                  inclusionPromise: {
                    signedEntryTimestamp: NodeCrypto.sign(
                      "sha256",
                      Buffer.from(promise),
                      SYNTHETIC.rekor,
                    ).toString("base64"),
                  },
                  canonicalizedBody: body,
                },
              ],
            },
          },
        ],
      },
    ],
  };
}
const TAG_OBJECT = "c".repeat(40);
const KIMI_API = "https://api.github.com/repos/MoonshotAI/kimi-code";
const VIBE_API = "https://api.github.com/repos/mistralai/mistral-vibe";
/** GitHub's public API as it answers today: Kimi's tag is annotated, Vibe's is not. */
const GITHUB: Record<string, Uint8Array | undefined> = {
  [KIMI_API]: json({ full_name: "MoonshotAI/kimi-code", owner: { login: "MoonshotAI" } }),
  [KIMI_API + "/git/ref/tags/%40moonshot-ai/kimi-code%402.10.2"]: json({
    object: { type: "tag", sha: TAG_OBJECT },
  }),
  [KIMI_API + "/git/tags/" + TAG_OBJECT]: json({ object: { type: "commit", sha: COMMIT } }),
  [VIBE_API]: json({ full_name: "mistralai/mistral-vibe", owner: { login: "mistralai" } }),
  [VIBE_API + "/git/ref/tags/v3.3.0"]: json({ object: { type: "commit", sha: COMMIT } }),
};

/** Offline stand-ins for git, pnpm, npm, uv, the venv's Python, GitHub and PyPI. */
function fakeHost(input: {
  readonly checkout: Record<string, string>;
  readonly commit?: string;
  readonly packedIntegrity?: string;
  readonly conflict?: boolean;
  /** Run `git apply` for real on the checked-out files. */
  readonly applyWithGit?: boolean;
  readonly downloads?: Record<string, Uint8Array | undefined>;
}) {
  const calls: Call[] = [];
  const downloads = { ...GITHUB, ...input.downloads };
  const host: MacSteeringHost = {
    exec: async (program, args, { cwd, env }) => {
      calls.push({ program, args, cwd, env });
      const git = program === "/usr/bin/git" ? args.slice(4) : null;
      if (git?.[0] === "rev-parse") return input.commit ?? COMMIT;
      if (git?.[0] === "checkout")
        for (const [name, body] of Object.entries(input.checkout))
          write(NodePath.join(cwd, name), body);
      if (git?.[0] === "apply" && input.conflict) throw new Error("conflict");
      if (git?.[0] === "apply" && input.applyWithGit)
        return NodeChildProcess.execFileSync("git", git, { cwd, stdio: "pipe", encoding: "utf8" });
      if (program === "npm" && args[0] === "pack") {
        write(NodePath.join(args[4]!, "moonshot-ai-kimi-code-2.10.2.tgz"), "tarball");
        return JSON.stringify([
          { filename: "moonshot-ai-kimi-code-2.10.2.tgz", integrity: input.packedIntegrity },
        ]);
      }
      if (program === "uv" && args[1] === "venv")
        write(NodePath.join(args.at(-1)!, "bin/python"), "", 0o755);
      if (program.endsWith("/venv/bin/python") && String(args[2]).includes("platform"))
        return JSON.stringify([12, "arm64"]);
      if (program === "uv" && args[1] === "build")
        write(NodePath.join(args[4]!, "mistral_vibe-3.3.0-py3-none-any.whl"), "built");
      return "";
    },
    download: async (url) => {
      calls.push({ program: "download", args: [url], cwd: "", env: {} });
      const body = downloads[url];
      if (!body) throw new Error("offline");
      return body;
    },
    sigstore: SYNTHETIC.trust,
  };
  return { host, calls };
}

/** An owner's home with the managed tool, its patches and a live clone nothing may touch. */
function ownerFixture(tool: "kimiCode" | "vibePython") {
  const root = NodeFS.realpathSync(tempDir("mac-steering-"));
  const home = NodePath.join(root, "owner");
  const folder = NodePath.join(root, "slot");
  NodeFS.mkdirSync(NodePath.join(folder, "home"), { recursive: true, mode: 0o700 });
  NodeFS.mkdirSync(NodePath.join(folder, "tmp"), { mode: 0o700 });
  const live = NodePath.join(home, ".t3/tools/kimi-code-steer/source/kimi-code");
  write(NodePath.join(live, "README.md"), "live clone");
  if (tool === "kimiCode") {
    const tools = NodePath.join(home, ".t3/tools/kimi-code-steer");
    write(NodePath.join(tools, "bin/kimi-steer"), "#!/bin/sh\n", 0o755);
    write(NodePath.join(tools, "bin/acp-smoke.mjs"), "// smoke");
    const patches = NodePath.join(tools, "source/patches");
    write(NodePath.join(patches, "0002-steer-session.patch"), "second");
    write(NodePath.join(patches, "0001-steer-server.patch"), "first");
    write(NodePath.join(patches, "notes.txt"), "ignored");
    return { home, folder, live, patches, command: NodePath.join(tools, "bin/kimi-steer") };
  }
  const tools = NodePath.join(home, ".t3/tools/vibe-steer");
  write(NodePath.join(tools, "bin/vibe-steer"), "#!/bin/sh\n", 0o755);
  write(NodePath.join(tools, "lib/steering_contract.py"), "# contract");
  write(NodePath.join(tools, "lib/smoke.py"), "# smoke");
  write(NodePath.join(tools, "lib/update.py"), "raise SystemExit('never run')");
  write(NodePath.join(tools, "patches/0001-steer.patch"), "vibe patch");
  return {
    home,
    folder,
    live,
    patches: NodePath.join(tools, "patches"),
    command: NodePath.join(tools, "bin/vibe-steer"),
  };
}

const kimiSource = (native = false) => ({
  "apps/kimi-code/package.json": JSON.stringify({
    name: "@moonshot-ai/kimi-code",
    version: "2.10.2",
  }),
  "packages/acp-server/src/server.ts": native
    ? 'const m = "_session/steering"; export const caps = { steering: { supported: true } };'
    : "export {};",
  "packages/acp-server/src/session.ts": "export {};",
});
// The repository exactly as the npm trust check reports it for a verified Kimi Code release.
const KIMI_VERIFIED_REPO = NPM_TRUST_POLICY["@moonshot-ai/kimi-code"]!.repo!;
const approvedKimi: ApprovedSteeringRelease = {
  repo: KIMI_VERIFIED_REPO,
  integrity: sri512("tarball"),
  gitHead: COMMIT,
};
const GIT = "/usr/bin/git";
const runsCode = (calls: ReadonlyArray<Call>) =>
  calls.filter((call) => call.program !== "/usr/bin/git" && call.program !== "download");

describe("Kimi Code steering stage", () => {
  it("builds the attested tag in a private clone with the owner's patch series", async () => {
    const fixture = ownerFixture("kimiCode");
    const { host, calls } = fakeHost({ checkout: kimiSource() });
    const signal = new AbortController().signal;

    const launch = await stageMacSteeringWith(
      host,
      "kimiCode",
      fixture.command,
      fixture.folder,
      "2.10.2",
      signal,
      approvedKimi,
    );

    const install = NodePath.join(fixture.folder, "steer/2.10.2");
    expect(launch).toBe(NodePath.join(fixture.folder, "launch"));
    expect(NodeFS.readFileSync(launch, "utf8")).toBe(
      '#!/bin/sh\nif [ "$1" = acp ]; then shift; fi\nexec "' + install + '/bin/kimi" acp "$@"\n',
    );
    const ref = "refs/tags/@moonshot-ai/kimi-code@2.10.2";
    expect(calls.find((call) => call.args.includes("fetch"))?.args.slice(-2)).toEqual([
      "https://github.com/MoonshotAI/kimi-code.git",
      "+" + ref + ":" + ref,
    ]);
    const applied = calls.filter((call) => call.args[4] === "apply" && call.args.length === 6);
    expect(applied.map((call) => NodePath.basename(call.args[5]!))).toEqual([
      "0001-steer-server.patch",
      "0002-steer-session.patch",
    ]);
    // Nothing runs in, or writes to, the owner's live clone or home.
    for (const call of calls.filter((entry) => entry.program !== "download")) {
      expect(call.cwd.startsWith(fixture.folder + "/")).toBe(true);
      expect(call.env.HOME).toBe(NodePath.join(fixture.folder, "home"));
      // Git 3 would start the clone in a format that takes none of the publisher's commits.
      expect(call.env).toMatchObject({ GIT_DEFAULT_HASH: "sha1", GIT_DEFAULT_REF_FORMAT: "files" });
    }
    expect(NodeFS.readdirSync(fixture.live)).toEqual(["README.md"]);
    const firstBuild = calls.findIndex((call) => call.program === "pnpm");
    expect(firstBuild).toBeGreaterThan(calls.indexOf(applied.at(-1)!));
    expect(
      calls.find((call) => call.args[0] === "install" && call.program === "npm")?.args.at(-1),
    ).toBe(NodePath.join(fixture.folder, "work/packed/moonshot-ai-kimi-code-2.10.2.tgz"));
    expect(
      JSON.parse(
        NodeFS.readFileSync(NodePath.join(install, ".kimi-code-steer-install.json"), "utf8"),
      ),
    ).toMatchObject({
      owner: "kimi-code-steer-updater-v1",
      verified: true,
      version: "2.10.2",
      mode: "patched",
      sourceSha: COMMIT,
      patchHash: sha256("firstsecond"),
    });
    expect(NodeFS.readlinkSync(NodePath.join(fixture.folder, "steer/current"))).toBe("2.10.2");
  });

  it("refuses lost provenance, repository drift and a moved tag before running publisher code", async () => {
    const cases: Array<[ApprovedSteeringRelease | undefined, string | undefined, RegExp]> = [
      [undefined, undefined, /no verified npm provenance/],
      [
        { ...approvedKimi, repo: "https://github.com/someone/kimi-code" },
        undefined,
        /repository changed/,
      ],
      [{ ...approvedKimi, gitHead: "HEAD" }, undefined, /commit is malformed/],
      [{ ...approvedKimi, integrity: "sha1-abc" }, undefined, /integrity is missing/],
      [approvedKimi, "b".repeat(40), /moved away from the published commit/],
      [{ ...approvedKimi, gitHead: "d".repeat(40) }, undefined, /moved away from the published/],
    ];
    for (const [approved, commit, message] of cases) {
      const fixture = ownerFixture("kimiCode");
      const { host, calls } = fakeHost({ checkout: kimiSource(), ...(commit ? { commit } : {}) });
      await expect(
        stageMacSteeringWith(
          host,
          "kimiCode",
          fixture.command,
          fixture.folder,
          "2.10.2",
          new AbortController().signal,
          approved,
        ),
      ).rejects.toThrow(message);
      expect(runsCode(calls)).toEqual([]);
      expect(NodeFS.existsSync(NodePath.join(fixture.folder, "launch"))).toBe(false);
      // Only a clone at the commit GitHub and npm both name is fetched at all.
      if (commit === undefined) expect(calls.filter((call) => call.program === GIT)).toEqual([]);
    }
  });

  it("pins to GitHub's commit for the exact tag when the provenance names none", async () => {
    const fixture = ownerFixture("kimiCode");
    const { host, calls } = fakeHost({ checkout: kimiSource() });
    const approved = { repo: approvedKimi.repo, integrity: approvedKimi.integrity };
    await stageMacSteeringWith(
      host,
      "kimiCode",
      fixture.command,
      fixture.folder,
      "2.10.2",
      new AbortController().signal,
      approved,
    );
    expect(calls.find((call) => call.args[4] === "checkout")?.args.at(-1)).toBe(COMMIT);
    expect(
      JSON.parse(
        NodeFS.readFileSync(
          NodePath.join(fixture.folder, "steer/2.10.2/.kimi-code-steer-install.json"),
          "utf8",
        ),
      ),
    ).toMatchObject({ sourceSha: COMMIT, provenanceCommit: null });

    // The clone must still land on that commit.
    const moved = ownerFixture("kimiCode");
    const second = fakeHost({ checkout: kimiSource(), commit: "b".repeat(40) });
    await expect(
      stageMacSteeringWith(
        second.host,
        "kimiCode",
        moved.command,
        moved.folder,
        "2.10.2",
        new AbortController().signal,
        approved,
      ),
    ).rejects.toThrow(/moved away from the published commit/);
    expect(runsCode(second.calls)).toEqual([]);
  });

  it("refuses a transferred repository or a tag GitHub no longer lists, before cloning", async () => {
    for (const [downloads, message] of [
      [
        { [KIMI_API]: json({ full_name: "someone/kimi-code", owner: { login: "someone" } }) },
        /owner changed/,
      ],
      [{ [KIMI_API]: undefined }, /did not confirm the repository/],
      [
        { [KIMI_API + "/git/ref/tags/%40moonshot-ai/kimi-code%402.10.2"]: undefined },
        /does not list/,
      ],
      [
        { [KIMI_API + "/git/tags/" + TAG_OBJECT]: json({ object: { type: "tree", sha: COMMIT } }) },
        /does not list/,
      ],
    ] as const) {
      const fixture = ownerFixture("kimiCode");
      const { host, calls } = fakeHost({ checkout: kimiSource(), downloads });
      await expect(
        stageMacSteeringWith(
          host,
          "kimiCode",
          fixture.command,
          fixture.folder,
          "2.10.2",
          new AbortController().signal,
          approvedKimi,
        ),
      ).rejects.toThrow(message);
      expect(calls.filter((call) => call.program !== "download")).toEqual([]);
    }
  });

  it("installs upstream's own steering only from the tarball npm provenance approved", async () => {
    for (const [packed, succeeds] of [
      [sri512("other tarball"), false],
      [approvedKimi.integrity, true],
    ] as const) {
      const fixture = ownerFixture("kimiCode");
      NodeFS.rmSync(fixture.patches, { recursive: true });
      const { host, calls } = fakeHost({ checkout: kimiSource(true), packedIntegrity: packed });
      const staged = stageMacSteeringWith(
        host,
        "kimiCode",
        fixture.command,
        fixture.folder,
        "2.10.2",
        new AbortController().signal,
        approvedKimi,
      );
      const install = () =>
        calls.filter((call) => call.program === "npm" && call.args[0] === "install");
      if (!succeeds) {
        await expect(staged).rejects.toThrow(/does not match its provenance/);
        expect(install()).toEqual([]);
        continue;
      }
      await staged;
      expect(install().map((call) => call.args.at(-1))).toEqual([
        NodePath.join(fixture.folder, "work/packed/moonshot-ai-kimi-code-2.10.2.tgz"),
      ]);
      expect(
        JSON.parse(
          NodeFS.readFileSync(
            NodePath.join(fixture.folder, "steer/2.10.2/.kimi-code-steer-install.json"),
            "utf8",
          ),
        ),
      ).toMatchObject({ mode: "native", patchHash: null, npmIntegrity: approvedKimi.integrity });
    }
  });

  it("keeps current when a patch conflicts or the series is not the owner's", async () => {
    const conflict = ownerFixture("kimiCode");
    const first = fakeHost({ checkout: kimiSource(), conflict: true });
    await expect(
      stageMacSteeringWith(
        first.host,
        "kimiCode",
        conflict.command,
        conflict.folder,
        "2.10.2",
        new AbortController().signal,
        approvedKimi,
      ),
    ).rejects.toThrow(/0001-steer-server.patch no longer applies \(conflict\)/);
    expect(runsCode(first.calls)).toEqual([]);

    const writable = ownerFixture("kimiCode");
    NodeFS.chmodSync(NodePath.join(writable.patches, "0002-steer-session.patch"), 0o666);
    const second = fakeHost({ checkout: kimiSource() });
    await expect(
      stageMacSteeringWith(
        second.host,
        "kimiCode",
        writable.command,
        writable.folder,
        "2.10.2",
        new AbortController().signal,
        approvedKimi,
      ),
    ).rejects.toThrow(/Unrecognized steering updater/);
    expect(runsCode(second.calls)).toEqual([]);
  });

  it("migrates legacy scratch patches into the tool home once while preserving trust checks", async () => {
    const fixture = ownerFixture("kimiCode");
    NodeFS.rmSync(fixture.patches, { recursive: true });
    const legacy = NodePath.join(fixture.home, ".t3/scratch/kimi-steering/kimi-code-patches");
    write(NodePath.join(legacy, "0001-steer-server.patch"), "first");
    write(NodePath.join(legacy, "0002-steer-session.patch"), "second");
    const { host } = fakeHost({ checkout: kimiSource() });

    await stageMacSteeringWith(
      host,
      "kimiCode",
      fixture.command,
      fixture.folder,
      "2.10.2",
      new AbortController().signal,
      approvedKimi,
    );

    expect(NodeFS.readdirSync(fixture.patches).sort()).toEqual([
      "0001-steer-server.patch",
      "0002-steer-session.patch",
    ]);
    expect(NodeFS.lstatSync(fixture.patches).mode & 0o077).toBe(0);
    expect(
      NodeFS.lstatSync(NodePath.join(fixture.patches, "0001-steer-server.patch")).mode & 0o077,
    ).toBe(0);
    expect(NodeFS.existsSync(legacy)).toBe(false);

    // Subsequent runs read directly from the tool home without scratch.
    const nextSlot = NodePath.join(NodePath.dirname(fixture.folder), "slot-2");
    NodeFS.mkdirSync(NodePath.join(nextSlot, "home"), { recursive: true, mode: 0o700 });
    NodeFS.mkdirSync(NodePath.join(nextSlot, "tmp"), { mode: 0o700 });
    const second = fakeHost({ checkout: kimiSource() });
    await stageMacSteeringWith(
      second.host,
      "kimiCode",
      fixture.command,
      nextSlot,
      "2.10.2",
      new AbortController().signal,
      approvedKimi,
    );
    expect(
      JSON.parse(
        NodeFS.readFileSync(
          NodePath.join(nextSlot, "steer/2.10.2/.kimi-code-steer-install.json"),
          "utf8",
        ),
      ),
    ).toMatchObject({ patchHash: sha256("firstsecond") });
  });

  it("refuses untrusted legacy scratch patches and never falls back when the durable path exists", async () => {
    // Symlinked legacy patches directory is refused before creating source/patches.
    const symlinked = ownerFixture("kimiCode");
    NodeFS.rmSync(symlinked.patches, { recursive: true });
    const realLegacy = NodePath.join(symlinked.home, "other-patches");
    write(NodePath.join(realLegacy, "0001-steer.patch"), "first");
    const legacyLink = NodePath.join(symlinked.home, ".t3/scratch/kimi-steering/kimi-code-patches");
    NodeFS.mkdirSync(NodePath.dirname(legacyLink), { recursive: true });
    NodeFS.symlinkSync(realLegacy, legacyLink);
    const first = fakeHost({ checkout: kimiSource() });
    await expect(
      stageMacSteeringWith(
        first.host,
        "kimiCode",
        symlinked.command,
        symlinked.folder,
        "2.10.2",
        new AbortController().signal,
        approvedKimi,
      ),
    ).rejects.toThrow(/steering patches are missing/);
    expect(NodeFS.existsSync(symlinked.patches)).toBe(false);
    expect(runsCode(first.calls)).toEqual([]);

    // Group-writable legacy patch file is refused.
    const writable = ownerFixture("kimiCode");
    NodeFS.rmSync(writable.patches, { recursive: true });
    const legacyWritable = NodePath.join(
      writable.home,
      ".t3/scratch/kimi-steering/kimi-code-patches",
    );
    write(NodePath.join(legacyWritable, "0001-steer.patch"), "first", 0o664);
    const second = fakeHost({ checkout: kimiSource() });
    await expect(
      stageMacSteeringWith(
        second.host,
        "kimiCode",
        writable.command,
        writable.folder,
        "2.10.2",
        new AbortController().signal,
        approvedKimi,
      ),
    ).rejects.toThrow(/Unrecognized steering updater/);
    expect(NodeFS.existsSync(writable.patches)).toBe(false);
    expect(runsCode(second.calls)).toEqual([]);

    // Existing durable path (even empty or symlinked) never falls back to legacy.
    const emptyPrimary = ownerFixture("kimiCode");
    for (const file of NodeFS.readdirSync(emptyPrimary.patches)) {
      NodeFS.unlinkSync(NodePath.join(emptyPrimary.patches, file));
    }
    const legacyValid = NodePath.join(
      emptyPrimary.home,
      ".t3/scratch/kimi-steering/kimi-code-patches",
    );
    write(NodePath.join(legacyValid, "0001-steer.patch"), "first");
    const third = fakeHost({ checkout: kimiSource() });
    await expect(
      stageMacSteeringWith(
        third.host,
        "kimiCode",
        emptyPrimary.command,
        emptyPrimary.folder,
        "2.10.2",
        new AbortController().signal,
        approvedKimi,
      ),
    ).rejects.toThrow(/patch series is empty/);
    expect(runsCode(third.calls)).toEqual([]);
  });
});

describe("Mistral Vibe steering stage", () => {
  const metadataUrl = "https://pypi.org/pypi/mistral-vibe/3.3.0/json";
  const wheelName = "mistral_vibe-3.3.0-cp312-cp312-macosx_11_0_arm64.whl";
  const wheelUrl = "https://files.pythonhosted.org/packages/ab/cd/" + wheelName;
  const wheel = new TextEncoder().encode("upstream wheel");
  const metadata = (digest: string) =>
    new TextEncoder().encode(
      JSON.stringify({
        info: { name: "mistral-vibe", version: "3.3.0" },
        urls: [
          {
            packagetype: "sdist",
            filename: "mistral_vibe-3.3.0.tar.gz",
            url: "https://files.pythonhosted.org/packages/x/mistral_vibe-3.3.0.tar.gz",
            digests: { sha256: "0".repeat(64) },
          },
          {
            packagetype: "bdist_wheel",
            filename: wheelName,
            url: wheelUrl,
            digests: { sha256: digest },
          },
        ],
      }),
    );
  const provenanceUrl =
    "https://pypi.org/integrity/mistral-vibe/3.3.0/" + wheelName + "/provenance";
  const provenance = (
    digest: string,
    publisher?: Record<string, unknown>,
    extra: Partial<Parameters<typeof signedProvenance>[0]> = {},
  ) =>
    json(
      signedProvenance({
        filename: wheelName,
        sha256: digest,
        ...(publisher ? { publisher } : {}),
        ...extra,
      }),
    );
  const vibeSource = {
    "pyproject.toml":
      '[project]\nname = "mistral-vibe"\nversion = "3.3.0"\n\n[tool.x]\nversion = "9"\n',
    "vibe/acp/agent.py": "class Agent: ...\n",
    "tests/app_server/backend_contract/__init__.py": "",
  };
  const stage = (
    host: MacSteeringHost,
    fixture: ReturnType<typeof ownerFixture>,
    approved?: ApprovedSteeringRelease,
  ) =>
    stageMacSteeringWith(
      host,
      "vibePython",
      fixture.command,
      fixture.folder,
      "3.3.0",
      new AbortController().signal,
      approved,
    );

  it("installs nothing from PyPI until the wheel matches PyPI's digest and the approval", async () => {
    for (const [digest, approved] of [
      ["f".repeat(64), undefined],
      [
        sha256(wheel),
        {
          repo: "https://github.com/mistralai/mistral-vibe",
          integrity: "sha256:" + "e".repeat(64),
        },
      ],
    ] as const) {
      const fixture = ownerFixture("vibePython");
      const { host, calls } = fakeHost({
        checkout: vibeSource,
        downloads: {
          [metadataUrl]: metadata(digest),
          [provenanceUrl]: provenance(digest),
          [wheelUrl]: wheel,
        },
      });
      await expect(stage(host, fixture, approved)).rejects.toThrow(/checksum does not match/);
      expect(calls.some((call) => call.program === "uv" && call.args[1] === "pip")).toBe(false);
      expect(runsCode(calls).map((call) => call.program.split("/").at(-1))).toEqual([
        "uv",
        "python",
      ]);
    }
    const drift = ownerFixture("vibePython");
    const { host, calls } = fakeHost({ checkout: vibeSource });
    await expect(
      stage(host, drift, {
        repo: "https://github.com/someone/mistral-vibe",
        integrity: sha256(wheel),
      }),
    ).rejects.toThrow(/repository changed/);
    expect(calls).toEqual([]);
  });

  it("never writes the contract test through a link the release planted", async () => {
    for (const planted of ["file", "folder"] as const) {
      const fixture = ownerFixture("vibePython");
      const outside = NodePath.join(NodePath.dirname(fixture.home), "outside");
      const victim = NodePath.join(outside, "test_local_steering_contract.py");
      write(victim, "owner's file");
      const { host } = fakeHost({ checkout: vibeSource });
      const planting: MacSteeringHost = {
        ...host,
        exec: async (program, args, options) => {
          const output = await host.exec(program, args, options);
          if (program === GIT && args[4] === "checkout") {
            const folder = NodePath.join(options.cwd, "tests/app_server/backend_contract");
            if (planted === "folder") {
              NodeFS.rmSync(folder, { recursive: true });
              NodeFS.symlinkSync(outside, folder);
            } else NodeFS.symlinkSync(victim, NodePath.join(folder, NodePath.basename(victim)));
          }
          return output;
        },
      };
      // Offline, the stage stops at PyPI either way; the owner's file must be untouched.
      await expect(stage(planting, fixture)).rejects.toThrow();
      expect(NodeFS.readFileSync(victim, "utf8")).toBe("owner's file");
    }
  });

  it("requires the release workflow's PyPI provenance for this exact wheel", async () => {
    const digest = sha256(wheel);
    for (const [attestation, message] of [
      [undefined, /lost its PyPI provenance/],
      [json({ version: 1, attestation_bundles: [] }), /lost its PyPI provenance/],
      [
        provenance(digest, {
          kind: "GitHub",
          repository: "mistralai/mistral-vibe",
          workflow: "other.yml",
        }),
        /trusted publisher changed/,
      ],
      [
        provenance(digest, {
          kind: "GitHub",
          repository: "someone/mistral-vibe",
          workflow: "release.yml",
        }),
        /trusted publisher changed/,
      ],
      [provenance("0".repeat(64)), /does not cover this wheel/],
      // The PyPI upload checks alone are not evidence: unsigned or unlogged material refuses.
      [
        json({
          ...signedProvenance({ filename: wheelName, sha256: digest }),
          attestation_bundles: [
            {
              publisher: {
                kind: "GitHub",
                repository: "mistralai/mistral-vibe",
                workflow: "release.yml",
              },
              attestations: [
                {
                  version: 1,
                  envelope: {
                    statement: signedProvenance({ filename: wheelName, sha256: digest })
                      .attestation_bundles[0]!.attestations[0]!.envelope.statement,
                  },
                },
              ],
            },
          ],
        }),
        /lost its PyPI provenance/,
      ],
      [provenance(digest, undefined, { forge: true }), /signature does not verify/],
      // Signed by Mistral's workflow, but for another tag or from a commit other than the checkout.
      [provenance(digest, undefined, { version: "3.2.9" }), /not signed by its release workflow/],
      [
        provenance(digest, undefined, { claims: { 15: "1" } }),
        /not signed by its release workflow/,
      ],
      [provenance(digest, undefined, { commit: "e".repeat(40) }), /signed release commit/],
      [provenance(digest, undefined, { claims: { 13: undefined } }), /signed release commit/],
    ] as const) {
      const fixture = ownerFixture("vibePython");
      const { host, calls } = fakeHost({
        checkout: vibeSource,
        downloads: {
          [metadataUrl]: metadata(digest),
          [provenanceUrl]: attestation,
          [wheelUrl]: wheel,
        },
      });
      await expect(stage(host, fixture)).rejects.toThrow(message);
      expect(calls.some((call) => call.args[0] === wheelUrl)).toBe(false);
      expect(calls.some((call) => call.program === "uv" && call.args[1] === "pip")).toBe(false);
      expect(calls.some((call) => call.program === "uv" && call.args[1] === "build")).toBe(false);
    }
    const moved = ownerFixture("vibePython");
    const { host, calls } = fakeHost({
      checkout: vibeSource,
      downloads: {
        [VIBE_API + "/git/ref/tags/v3.3.0"]: json({
          object: { type: "commit", sha: "e".repeat(40) },
        }),
      },
    });
    await expect(
      stage(host, moved, {
        repo: "https://github.com/mistralai/mistral-vibe",
        integrity: digest,
        gitHead: COMMIT,
      }),
    ).rejects.toThrow(/moved away from the published commit/);
    expect(calls.filter((call) => call.program !== "download")).toEqual([]);
  });

  it("builds the steering release from the verified wheel, never the updater's pip install", async () => {
    const fixture = ownerFixture("vibePython");
    const { host, calls } = fakeHost({
      checkout: vibeSource,
      downloads: {
        [metadataUrl]: metadata(sha256(wheel)),
        [provenanceUrl]: provenance(sha256(wheel)),
        [wheelUrl]: wheel,
      },
    });

    const launch = await stage(host, fixture, {
      repo: "https://github.com/mistralai/mistral-vibe.git",
      integrity: "sha256-" + Buffer.from(sha256(wheel), "hex").toString("base64"),
      gitHead: COMMIT,
    });

    const release = NodePath.join(fixture.folder, "steer/3.3.0");
    const python = NodePath.join(release, "venv/bin/python");
    expect(NodeFS.readFileSync(launch, "utf8")).toBe(
      '#!/bin/sh\nexec "' + python + '" -m vibe.acp.entrypoint "$@"\n',
    );
    const installs = calls.filter((call) => call.program === "uv" && call.args[1] === "pip");
    const firstInstall = calls.indexOf(installs[0]!);
    expect(calls.findIndex((call) => call.args[0] === wheelUrl)).toBeLessThan(firstInstall);
    expect(installs[0]!.args).toContain(NodePath.join(fixture.folder, "work", wheelName));
    expect(
      installs.flatMap((call) => call.args).some((arg) => arg.startsWith("mistral-vibe==")),
    ).toBe(false);
    expect(
      calls.findIndex((call) => call.args[4] === "apply" && call.args.length === 6),
    ).toBeLessThan(firstInstall);
    expect(calls.some((call) => call.args.join(" ").includes("pyright"))).toBe(true);
    expect(calls.some((call) => call.args.some((arg) => arg.endsWith("update.py")))).toBe(false);
    expect(
      NodeFS.readFileSync(
        NodePath.join(
          fixture.folder,
          "work/source/tests/app_server/backend_contract/test_local_steering_contract.py",
        ),
        "utf8",
      ),
    ).toBe("# contract");
    expect(
      JSON.parse(NodeFS.readFileSync(NodePath.join(release, "manifest.json"), "utf8")),
    ).toMatchObject({
      version: "3.3.0",
      tag: "v3.3.0",
      sourceSha: COMMIT,
      mode: "patched",
      upstreamWheelSha256: sha256(wheel),
      patches: { "0001-steer.patch": sha256("vibe patch") },
    });
    for (const call of calls.filter((entry) => entry.program !== "download"))
      expect(call.env.UV_PYTHON_INSTALL_DIR).toBe(NodePath.join(fixture.folder, "steer/python"));
  });

  it("applies the steering patch after upstream edits lines next to a hunk", async () => {
    // Vibe 3.2.7 added a refusal check right above the `finally:` the patch removes,
    // so the hunk's leading context no longer matches line for line.
    const released = [
      "class Agent:",
      "    async def prompt(self, session):",
      "        try:",
      "            started = await self.run(session)",
      "        except Exception as exc:",
      "            if isinstance(exc, ResponseError):",
      "                raise reply from exc",
      "            if refused(exc):",
      "                raise InvalidRequestError(str(exc)) from exc",
      "            report(exc)",
      "            raise InternalError(str(exc)) from exc",
      "        finally:",
      "            session.end_prompt()",
      "        send_usage(session)",
      "        if not started:",
      "            return cancelled()",
      "        return done()",
      "",
    ].join("\n");
    const patch = [
      "diff --git a/vibe/acp/agent.py b/vibe/acp/agent.py",
      "--- a/vibe/acp/agent.py",
      "+++ b/vibe/acp/agent.py",
      "@@ -7,8 +7,6 @@ class Agent:",
      "                 raise reply from exc",
      "             report(exc)",
      "             raise InternalError(str(exc)) from exc",
      "-        finally:",
      "-            session.end_prompt()",
      "         send_usage(session)",
      "         if not started:",
      "             return cancelled()",
      "",
    ].join("\n");
    const downloads = {
      [metadataUrl]: metadata(sha256(wheel)),
      [provenanceUrl]: provenance(sha256(wheel)),
      [wheelUrl]: wheel,
    };
    const fixture = ownerFixture("vibePython");
    write(NodePath.join(fixture.patches, "0001-steer.patch"), patch);
    const { host } = fakeHost({
      checkout: { ...vibeSource, "vibe/acp/agent.py": released },
      applyWithGit: true,
      downloads,
    });

    await stage(host, fixture);

    expect(
      NodeFS.readFileSync(NodePath.join(fixture.folder, "work/source/vibe/acp/agent.py"), "utf8"),
    ).toBe(released.replace("        finally:\n            session.end_prompt()\n", ""));

    // A hunk whose own lines are gone still refuses, naming the patch.
    const gone = ownerFixture("vibePython");
    write(NodePath.join(gone.patches, "0001-steer.patch"), patch);
    const conflict = fakeHost({
      checkout: {
        ...vibeSource,
        "vibe/acp/agent.py": released.replace("        finally:\n", "        else:\n"),
      },
      applyWithGit: true,
      downloads,
    });
    await expect(stage(conflict.host, gone)).rejects.toThrow(
      /Steering patch 0001-steer.patch no longer applies/,
    );
    expect(runsCode(conflict.calls)).toEqual([]);
  });
});

describe("steering release checks", () => {
  it("says which tool failed and the last thing it printed", () => {
    const exit = (code: number | string, extra: object = {}) =>
      Object.assign(new Error("Command failed"), { code, ...extra });
    expect(
      execFailure(
        "/usr/bin/git",
        exit(1),
        "",
        "error: patch failed: vibe/acp/agent.py:1270\nerror: vibe/acp/agent.py: patch does not apply\n",
      ),
    ).toBe("git exited with code 1: error: vibe/acp/agent.py: patch does not apply");
    // pytest reports to stdout; its summary is the last line.
    expect(
      execFailure("/slot/venv/bin/python", exit(1), "FAILED a\n=== 1 failed in 2s ===\n\n", ""),
    ).toBe("python exited with code 1: === 1 failed in 2s ===");
    expect(execFailure("uv", exit("ENOENT"), "", "")).toBe("uv could not start (ENOENT)");
    expect(
      execFailure(
        "uv",
        Object.assign(new Error("x"), { killed: true, signal: "SIGTERM" as const }),
        "",
        "",
      ),
    ).toBe("uv was stopped (SIGTERM)");
  });

  it("names one repository however npm spells it", () => {
    const official = "https://github.com/MoonshotAI/kimi-code.git";
    expect(KIMI_VERIFIED_REPO).toBe("MoonshotAI/kimi-code");
    for (const spelling of [
      KIMI_VERIFIED_REPO,
      "moonshotai/kimi-code",
      "git+https://github.com/MoonshotAI/kimi-code.git",
      "https://github.com/moonshotai/kimi-code",
      "github:MoonshotAI/kimi-code",
      "git@github.com:MoonshotAI/kimi-code.git",
    ])
      expect(sameRepository(spelling, official)).toBe(true);
    for (const other of [
      "https://github.com/MoonshotAI/kimi-code-fork",
      "https://gitlab.com/MoonshotAI/kimi-code",
      "",
      // A slug is matched strictly: another owner or repository, a suffix or a host is not it.
      "someone/kimi-code",
      "MoonshotAI/kimi-code-fork",
      "MoonshotAI/kimi-code.git",
      "MoonshotAI/kimi-code/",
      "MoonshotAI/kimi-code/extra",
      "gitlab.com/MoonshotAI/kimi-code",
      "github.com/MoonshotAI",
    ])
      expect(sameRepository(other, official)).toBe(false);
  });

  it("picks the wheel this Mac's Python runs, skipping yanked and off-host files", () => {
    const file = (filename: string, extra: Record<string, unknown> = {}) => ({
      packagetype: "bdist_wheel",
      filename,
      url: "https://files.pythonhosted.org/p/" + filename,
      digests: { sha256: sha256(filename) },
      ...extra,
    });
    const metadata = {
      info: { version: "3.3.0" },
      urls: [
        file("mistral_vibe-3.3.0-py3-none-any.whl"),
        file("mistral_vibe-3.3.0-cp312-cp312-macosx_11_0_universal2.whl"),
        file("mistral_vibe-3.3.0-cp312-cp312-macosx_11_0_arm64.whl", { yanked: true }),
        file("mistral_vibe-3.3.0-cp312-abi3-macosx_11_0_arm64.whl", {
          url: "https://example.com/mistral_vibe-3.3.0-cp312-abi3-macosx_11_0_arm64.whl",
        }),
        file("mistral_vibe-3.3.0-cp311-cp311-macosx_11_0_arm64.whl"),
        file("mistral_vibe-3.3.0-cp312-cp312-macosx_11_0_x86_64.whl"),
      ],
    };
    expect(pickVibeWheel(metadata, "3.3.0", { minor: 12, machine: "arm64" }).filename).toBe(
      "mistral_vibe-3.3.0-cp312-cp312-macosx_11_0_universal2.whl",
    );
    expect(pickVibeWheel(metadata, "3.3.0", { minor: 12, machine: "x86_64" }).filename).toBe(
      "mistral_vibe-3.3.0-cp312-cp312-macosx_11_0_x86_64.whl",
    );
    expect(() => pickVibeWheel(metadata, "3.3.1", { minor: 12, machine: "arm64" })).toThrow(
      /does not list/,
    );
  });
});

describe("Mistral Vibe PEP 740 provenance", () => {
  interface PublishedAttestation {
    envelope: { statement: string; signature?: string };
    verification_material?: { transparency_entries: Array<{ integratedTime: string }> };
  }
  interface PublishedBundle {
    publisher: Record<string, string>;
    attestations: PublishedAttestation[];
  }
  // PyPI's provenance for this wheel, verbatim; Remote's verifier checks the same file.
  const published: { version: number; attestation_bundles: PublishedBundle[] } = JSON.parse(
    NodeFS.readFileSync(
      new URL("./fixtures/mistral-vibe-3.2.4-manylinux-x86_64.provenance.json", import.meta.url),
      "utf8",
    ),
  );
  const file = {
    filename: "mistral_vibe-3.2.4-cp312-abi3-manylinux_2_28_x86_64.whl",
    sha256: "7f901613cda38911016e3fc1d7bab641830e184ed9961368ed6bae587285d05a",
  };
  // GitHub's commit for the v3.2.4 tag, which the release run's certificate names.
  const release = { version: "3.2.4", commit: "c4b1c91aad74874eee7e2d8f19b75ad73b7d9f60" };
  const altered = (
    change: (attestation: PublishedAttestation, bundle: PublishedBundle) => void,
  ) => {
    const copy = structuredClone(published);
    const bundle = copy.attestation_bundles[0]!;
    change(bundle.attestations[0]!, bundle);
    return copy;
  };

  it("verifies Mistral's published release offline against the pinned Sigstore roots", () => {
    expect(verifyVibeProvenance(published, file, release, SIGSTORE_PUBLIC_GOOD)).toBe(1);
    expect(
      verifyVibeProvenance(
        published,
        file,
        { ...release, commit: release.commit.toUpperCase() },
        SIGSTORE_PUBLIC_GOOD,
      ),
    ).toBe(1);
  });

  it("refuses the published provenance for anything its signature does not cover", () => {
    const flip = (value: string) => {
      const bytes = Buffer.from(value, "base64");
      bytes[bytes.length - 1]! ^= 1;
      return bytes.toString("base64");
    };
    const cases: Array<[unknown, typeof file, typeof release, SigstoreTrust, RegExp]> = [
      // The review's case: PyPI's upload record kept, the signature and its evidence gone.
      [
        altered((attestation) => {
          delete attestation.envelope.signature;
          delete attestation.verification_material;
        }),
        file,
        release,
        SIGSTORE_PUBLIC_GOOD,
        /lost its PyPI provenance/,
      ],
      [
        { ...published, version: 2 },
        file,
        release,
        SIGSTORE_PUBLIC_GOOD,
        /lost its PyPI provenance/,
      ],
      [
        altered((attestation) => {
          attestation.verification_material!.transparency_entries = [];
        }),
        file,
        release,
        SIGSTORE_PUBLIC_GOOD,
        /transparency log/,
      ],
      [
        published,
        { ...file, sha256: "3".repeat(64) },
        release,
        SIGSTORE_PUBLIC_GOOD,
        /does not cover/,
      ],
      [
        published,
        { ...file, filename: "mistral_vibe-3.2.4-cp312-abi3-macosx_11_0_arm64.whl" },
        release,
        SIGSTORE_PUBLIC_GOOD,
        /does not cover/,
      ],
      [
        published,
        file,
        { ...release, version: "3.2.5" },
        SIGSTORE_PUBLIC_GOOD,
        /not signed by its release workflow/,
      ],
      [
        published,
        file,
        { ...release, commit: "b".repeat(40) },
        SIGSTORE_PUBLIC_GOOD,
        /signed release commit/,
      ],
      [
        published,
        file,
        { ...release, commit: "HEAD" },
        SIGSTORE_PUBLIC_GOOD,
        /signed release commit/,
      ],
      [
        altered((_, bundle) => {
          bundle.publisher.workflow = "publish.yml";
        }),
        file,
        release,
        SIGSTORE_PUBLIC_GOOD,
        /trusted publisher changed/,
      ],
      [
        altered((attestation) => {
          const entry = attestation.verification_material!.transparency_entries[0]!;
          entry.integratedTime = String(Number(entry.integratedTime) + 60);
        }),
        file,
        release,
        SIGSTORE_PUBLIC_GOOD,
        /transparency log/,
      ],
      [
        altered((attestation) => {
          attestation.envelope.signature = flip(attestation.envelope.signature!);
        }),
        file,
        release,
        SIGSTORE_PUBLIC_GOOD,
        /transparency log/,
      ],
      [
        published,
        file,
        release,
        { ...SIGSTORE_PUBLIC_GOOD, fulcioRoot: SIGSTORE_PUBLIC_GOOD.fulcioIntermediate },
        /does not chain to Sigstore/,
      ],
      [published, file, release, SYNTHETIC.trust, /transparency log/],
    ];
    for (const [provenance, wheel, version, trust, message] of cases)
      expect(() => verifyVibeProvenance(provenance, wheel, version, trust)).toThrow(message);
  });

  it("checks the certificate's own signature over the statement", () => {
    const wheel = { filename: "mistral_vibe-3.3.0-py3-none-any.whl", sha256: "a".repeat(64) };
    const ok = { version: "3.3.0", commit: COMMIT };
    expect(verifyVibeProvenance(signedProvenance(wheel), wheel, ok, SYNTHETIC.trust)).toBe(1);
    // Logged by Rekor and chained to Fulcio, but the statement is not what the key signed.
    expect(() =>
      verifyVibeProvenance(signedProvenance({ ...wheel, forge: true }), wheel, ok, SYNTHETIC.trust),
    ).toThrow(/signature does not verify/);
    // A second bundle from another publisher beside Mistral's refuses the file.
    const second = signedProvenance(wheel);
    const extra = {
      ...second,
      attestation_bundles: [
        ...second.attestation_bundles,
        {
          ...second.attestation_bundles[0]!,
          publisher: {
            kind: "GitHub",
            repository: "someone/mistral-vibe",
            workflow: "release.yml",
          },
        },
      ],
    };
    expect(() => verifyVibeProvenance(extra, wheel, ok, SYNTHETIC.trust)).toThrow(
      /trusted publisher changed/,
    );
    // A self-hosted runner is not Mistral's release run.
    expect(() =>
      verifyVibeProvenance(
        signedProvenance({ ...wheel, claims: { 11: "self-hosted" } }),
        wheel,
        ok,
        SYNTHETIC.trust,
      ),
    ).toThrow(/not signed by its release workflow/);
  });
});
