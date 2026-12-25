import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";

// 1.4.2 through 1.4.4 write skills/system/run-workflow/SKILL.md into every session workspace.
const ANTIGRAVITY_RELEASE_VERSION = "1.4.1";

export interface AntigravityReleaseAsset {
  readonly version: string;
  readonly url: string;
  readonly sha256: string;
  /** Google's own updater manifest SHA-512 for the unified CLI, checked beside the registry's SHA-256. */
  readonly vendorSha512?: string;
  readonly archiveBytes: number | null;
  readonly executable: {
    readonly name: string;
    readonly bytes: number | null;
  };
  /** The unified CLI implements ACP directly. */
  readonly harness: null | {
    readonly name: string;
    readonly bytes: number | null;
  };
}

// URLs come from the official registry. Hashes and sizes were checked on 2026-10-05.
// https://github.com/agentclientprotocol/registry/blob/dc55a34900fdd60e5e97c1cbd7825c5a1df673fc/antigravity-acp/agent.json
const releaseAssets = new Map<string, AntigravityReleaseAsset>([
  [
    "darwin-arm64",
    {
      version: ANTIGRAVITY_RELEASE_VERSION,
      url: "https://dl.google.com/agy-extensions/releases/macos/agy-acp-server-1.4.1-darwin-arm64.zip",
      sha256: "f9bdd68291ae78c38d2141e63bc86b84e6cc7b9f60f71652c68435a7943deb17",
      archiveBytes: 112_737_434,
      executable: { name: "agy_acp_server.par", bytes: 280_996_576 },
      harness: { name: "localharness_external", bytes: 120_246_928 },
    },
  ],
  [
    "darwin-x64",
    {
      version: ANTIGRAVITY_RELEASE_VERSION,
      url: "https://dl.google.com/agy-extensions/releases/macos/agy-acp-server-1.4.1-darwin-x86_64.zip",
      sha256: "27e31f096874704f14167b07ef9e84cc77134615ee41d024f7b1c957add85307",
      archiveBytes: 118_349_036,
      executable: { name: "agy_acp_server.par", bytes: 285_186_624 },
      harness: { name: "localharness_external", bytes: 124_910_048 },
    },
  ],
  [
    "linux-x64",
    {
      version: ANTIGRAVITY_RELEASE_VERSION,
      url: "https://dl.google.com/agy-extensions/releases/linux/agy-acp-server-1.4.1-linux-x86_64.zip",
      sha256: "2e37012ceb2a5c7fc7309b6e6596234fb637ee3c62a5199f65d4cbe777871384",
      archiveBytes: 336_170_339,
      executable: { name: "agy_acp_server.par", bytes: 930_826_753 },
      harness: { name: "localharness_external", bytes: 131_187_512 },
    },
  ],
  [
    "linux-arm64",
    {
      version: ANTIGRAVITY_RELEASE_VERSION,
      url: "https://dl.google.com/agy-extensions/releases/linux/agy-acp-server-1.4.1-linux-arm64.zip",
      sha256: "609336a1c97545487e3ddd55dbd153dc0f40f4e6534486cc1c5f4c0ebb85c2da",
      archiveBytes: 321_922_507,
      executable: { name: "agy_acp_server.par", bytes: 933_416_796 },
      harness: { name: "localharness_external", bytes: 124_895_000 },
    },
  ],
  [
    "win32-x64",
    {
      version: ANTIGRAVITY_RELEASE_VERSION,
      url: "https://dl.google.com/agy-extensions/releases/windows/agy-acp-server-1.4.1-windows-x86_64.zip",
      sha256: "5f5b7d0328df17c128b2be338d4567b0d24e56ace8196e88794fec37d1372554",
      archiveBytes: 129_599_308,
      executable: { name: "agy_acp_server.exe", bytes: 86_098_784 },
      harness: { name: "localharness_external.exe", bytes: 146_036_888 },
    },
  ],
  [
    "win32-arm64",
    {
      version: ANTIGRAVITY_RELEASE_VERSION,
      url: "https://dl.google.com/agy-extensions/releases/windows/agy-acp-server-1.4.1-windows-arm64.zip",
      sha256: "24c52bbc12aae20f55eb53d373669412d95a9c44fd59be4ea4e355918b91fbf7",
      archiveBytes: 132_507_344,
      executable: { name: "agy_acp_server.exe", bytes: 93_197_744 },
      harness: { name: "localharness_external.exe", bytes: 136_970_904 },
    },
  ],
]);

/**
 * A newer unified CLI whose registry entry or Google's updater fails the source rules.
 * Its update refuses before downloading, so Settings records a source refusal.
 */
export interface AntigravityReleaseRefusal {
  readonly version: string;
  readonly refusal: string;
}

export function resolveAntigravityReleaseAsset(
  platform: NodeJS.Platform,
  arch: string,
): AntigravityReleaseAsset | null {
  return releaseAssets.get(`${platform}-${arch}`) ?? null;
}

const RegistryRelease = Schema.Struct({
  agents: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      version: Schema.String,
      distribution: Schema.Struct({
        binary: Schema.optional(
          Schema.Record(
            Schema.String,
            Schema.Struct({
              archive: Schema.String,
              cmd: Schema.String,
              args: Schema.optional(Schema.Array(Schema.String)),
              sha256: Schema.optional(Schema.String),
            }),
          ),
        ),
      }),
    }),
  ),
});

const decodeRegistryRelease = Schema.decodeUnknownEffect(Schema.fromJsonString(RegistryRelease));
const decodeVendorManifest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({ version: Schema.String, url: Schema.String, sha512: Schema.String }),
  ),
);

/** The unified CLI's own auto-updater manifest, the same one the Mac artifact stage reads. */
export const ANTIGRAVITY_VENDOR_MANIFESTS =
  "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/";

/**
 * Only the official registry can select a new Google runtime and checksum. Network
 * and format failures, and an updater on another version (the two often trail each
 * other), return null. Legacy two-file releases are only ever the pin.
 */
export const checkAntigravityRelease = Effect.fn("checkAntigravityRelease")(function* (
  platform: NodeJS.Platform,
  arch: string,
) {
  const targetPlatform = platform === "win32" ? "windows" : platform;
  const targetArch = arch === "arm64" ? "aarch64" : arch === "x64" ? "x86_64" : null;
  if (!targetArch || !["darwin", "linux", "windows"].includes(targetPlatform)) return null;
  const client = yield* HttpClient.HttpClient;
  const read = Effect.fnUntraced(function* (url: string) {
    const response = yield* client.execute(
      HttpClientRequest.get(url).pipe(HttpClientRequest.setHeader("user-agent", "SSHCode")),
    );
    if (response.status !== 200) return null;
    const text = yield* collectUint8StreamText({
      stream: response.stream,
      maxBytes: 4 * 1024 * 1024,
    });
    return text.truncated ? null : text.text;
  });
  return yield* Effect.gen(function* () {
    const text = yield* read(
      "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json",
    );
    if (text === null) return null;
    const registry = yield* decodeRegistryRelease(text);
    const agent = registry.agents.find((agent) => agent.id === "antigravity-acp");
    const release = agent?.distribution.binary?.[`${targetPlatform}-${targetArch}`];
    const executable = platform === "win32" ? "agy_acp_server.exe" : "agy_acp_server.par";
    if (!agent || !release || !/^\d+\.\d+\.\d+$/.test(agent.version)) return null;
    if (release.cmd === "./antigravity" && platform !== "win32") {
      const refuse = (refusal: string): AntigravityReleaseRefusal => ({
        version: agent.version,
        refusal,
      });
      // New releases put the ACP entrypoint in a single CLI. Derive the
      // complete host, build and archive path here, never run registry args.
      const directory = platform + "-" + (arch === "arm64" ? "arm" : "x64");
      const filename = "cli_" + (platform === "darwin" ? "mac" : platform) + "_" + arch + ".tar.gz";
      const prefix =
        "https://storage.googleapis.com/antigravity-public/antigravity-cli/" + agent.version + "-";
      const suffix = "/" + directory + "/" + filename;
      if (
        !/^[a-f0-9]{64}$/i.test(release.sha256 ?? "") ||
        !release.archive.startsWith(prefix) ||
        !release.archive.endsWith(suffix) ||
        !/^\d{1,20}$/.test(release.archive.slice(prefix.length, -suffix.length)) ||
        release.args?.length !== 2 ||
        release.args[0] !== "acp" ||
        release.args[1] !== "--process-per-session"
      )
        return refuse(
          `The ACP registry's Antigravity ${agent.version} could not be checked as Google's own program for this computer (no matching SHA-256). The installed version stays.`,
        );
      // Google's updater must name this exact version and URL; its SHA-512 is checked too.
      const manifest = yield* read(
        ANTIGRAVITY_VENDOR_MANIFESTS +
          platform +
          "_" +
          (arch === "arm64" ? "arm64" : "amd64") +
          ".json",
      );
      if (manifest === null) return null;
      const vendor = yield* decodeVendorManifest(manifest);
      if (vendor.version !== agent.version) return null;
      if (vendor.url !== release.archive || !/^[a-f0-9]{128}$/.test(vendor.sha512))
        return refuse(
          `Google's own updater does not confirm the download of Antigravity ${agent.version} (SHA-512). The installed version stays.`,
        );
      return {
        version: agent.version,
        url: release.archive,
        sha256: release.sha256!.toLowerCase(),
        vendorSha512: vendor.sha512,
        archiveBytes: null,
        executable: { name: "agy", bytes: null },
        harness: null,
      };
    }
    if (release.cmd !== `./${executable}` || !/^[a-f0-9]{64}$/i.test(release.sha256 ?? ""))
      return null;
    const url = new URL(release.archive);
    if (
      url.protocol !== "https:" ||
      url.hostname !== "dl.google.com" ||
      !url.pathname.startsWith("/agy-extensions/releases/") ||
      !url.pathname.endsWith(".zip") ||
      url.username ||
      url.password
    )
      return null;
    // Google publishes no checksum of its own for the two-file ACP server, so only a
    // release this file pinned (registry, URL and SHA-256 checked by hand) is accepted.
    const pinned = resolveAntigravityReleaseAsset(platform, arch);
    if (
      pinned === null ||
      pinned.version !== agent.version ||
      pinned.url !== url.href ||
      pinned.sha256 !== release.sha256!.toLowerCase()
    )
      return null;
    return pinned;
  }).pipe(
    Effect.timeout("8 seconds"),
    Effect.orElseSucceed(() => null),
  );
});

/** The checked release, or null when it is unavailable or refused. */
export const fetchAntigravityReleaseAsset = (platform: NodeJS.Platform, arch: string) =>
  checkAntigravityRelease(platform, arch).pipe(
    Effect.map((release) => (release === null || "refusal" in release ? null : release)),
  );
