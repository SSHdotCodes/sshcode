// @effect-diagnostics-next-line nodeBuiltinImport:off -- Generate ephemeral Ed25519 fixtures using Node’s signing API.
import * as NodeCrypto from "node:crypto";
import { describe, expect, it } from "vite-plus/test";

import {
  CLI_RELEASE_DEFAULT_BASE_URL,
  CliReleaseOriginError,
  cliArchiveFileName,
  cliArchivePlatformKey,
  cliArchiveTarCommand,
  cliReleaseChannelOf,
  cliReleaseDownloadBaseUrl,
  cliReleaseIndexPageUrl,
  decodeCliReleaseSignature,
  isExactCliReleaseVersion,
  isGitHubCliReleaseBaseUrl,
  isOfficialCliReleaseBaseUrl,
  newestCliReleaseVersion,
  normalizeCliReleaseBaseUrl,
  normalizeSha256Hex,
  parseChecksums,
  SERVER_DOWNLOADS_UNAVAILABLE,
  serverDownloadsUnavailable,
  serverUpdateUnavailable,
  parseCliReleaseArchiveSha256Env,
  parseCliReleaseMetadataDigests,
  parseCliReleasePublicKeyEnv,
  parseEd25519PublicKeyPem,
  parseGitHubAssetSha256Digest,
  resolveCliReleaseArchiveSha256ForPlatform,
  resolveEffectiveCliReleasePublicKeys,
  validateCliReleaseRedirectUrl,
  verifyCliReleaseChecksumsSignature,
} from "./cliRelease.ts";

describe("cliRelease", () => {
  it("names archives by version and platform, zip only on Windows", () => {
    expect(cliArchiveFileName("1.2.3-preview.20260911.4", "linux-x64")).toBe(
      "t3-1.2.3-preview.20260911.4-linux-x64.tar.gz",
    );
    expect(cliArchiveFileName("1.2.3", "win32-x64")).toBe("t3-1.2.3-win32-x64.zip");
  });

  it("only maps platforms and architectures that have a release archive", () => {
    expect(cliArchivePlatformKey("darwin", "arm64")).toBe("darwin-arm64");
    expect(cliArchivePlatformKey("linux", "x64")).toBe("linux-x64");
    expect(cliArchivePlatformKey("win32", "x64")).toBe("win32-x64");
    // Node single-executables are unsupported on x64 macOS.
    expect(cliArchivePlatformKey("darwin", "x64")).toBeUndefined();
    expect(cliArchivePlatformKey("linux", "arm64")).toBe("linux-arm64");
    expect(cliArchivePlatformKey("win32", "arm64")).toBe("win32-arm64");
    expect(cliArchivePlatformKey("freebsd", "x64")).toBeUndefined();
    expect(cliArchivePlatformKey("linux", "ia32")).toBeUndefined();
  });

  it("resolves download URLs under the tagged release, honoring a mirror", () => {
    expect(cliReleaseDownloadBaseUrl("1.2.3")).toBe(
      "https://github.com/SSHdotCodes/sshcode/releases/download/v1.2.3",
    );
    expect(cliReleaseDownloadBaseUrl("1.2.3", "https://mirror.example/t3/")).toBe(
      "https://mirror.example/t3/v1.2.3",
    );
  });

  it("parses sha256sum output including binary-mode markers", () => {
    const checksums = parseChecksums(
      [
        `${"a".repeat(64)}  t3-1.2.3-linux-x64.tar.gz`,
        `${"B".repeat(64)} *t3-1.2.3-win32-x64.zip`,
        "not a checksum line",
        "",
      ].join("\n"),
    );
    expect(checksums.get("t3-1.2.3-linux-x64.tar.gz")).toBe("a".repeat(64));
    expect(checksums.get("t3-1.2.3-win32-x64.zip")).toBe("b".repeat(64));
    expect(checksums.size).toBe(2);
  });

  it("extracts with the System32 bsdtar on Windows and plain tar elsewhere", () => {
    expect(cliArchiveTarCommand("linux", {})).toBe("tar");
    expect(cliArchiveTarCommand("win32", { SystemRoot: "D:\\Win" })).toBe(
      "D:\\Win\\System32\\tar.exe",
    );
    expect(cliArchiveTarCommand("win32", {})).toBe("C:\\Windows\\System32\\tar.exe");
  });

  it("derives the release channel from the version alone", () => {
    expect(cliReleaseChannelOf("1.2.3")).toBe("stable");
    expect(cliReleaseChannelOf("1.2.3-nightly.20260911.4")).toBe("nightly");
    expect(cliReleaseChannelOf("1.2.3-preview.20260911.4")).toBe("preview");
    // A prerelease that is not one of our trains is not silently a nightly.
    expect(cliReleaseChannelOf("1.2.3-rc.1")).toBe("stable");
  });

  it("picks the newest non-draft release on the requested channel", () => {
    const releases = [
      { tag_name: "v1.2.4-preview.20260912.9", draft: true },
      { tag_name: "v1.2.4-preview.20260912.8" },
      { tag_name: "v1.2.4-nightly.20260912.7" },
      { tag_name: "desktop-preview" },
      { tag_name: "v1.2.3" },
      { tag_name: "v1.2.3-nightly.20260911.2" },
    ];
    expect(newestCliReleaseVersion(releases, "preview")).toBe("1.2.4-preview.20260912.8");
    expect(newestCliReleaseVersion(releases, "nightly")).toBe("1.2.4-nightly.20260912.7");
    expect(newestCliReleaseVersion(releases, "stable")).toBe("1.2.3");
    expect(newestCliReleaseVersion([{ tag_name: "v1.2.3" }], "preview")).toBeUndefined();
  });

  it("pages through the release index at the largest page GitHub allows", () => {
    expect(cliReleaseIndexPageUrl(1)).toBe(
      "https://api.github.com/repos/SSHdotCodes/sshcode/releases?per_page=100&page=1",
    );
    expect(cliReleaseIndexPageUrl(3)).toContain("page=3");
  });

  it("turns server-download flows off or on with the one switch", () => {
    expect(serverDownloadsUnavailable(false)).toBe(SERVER_DOWNLOADS_UNAVAILABLE);
    expect(serverDownloadsUnavailable(true)).toBeNull();
    for (const selfUpdate of ["boot-service", "respawn"] as const) {
      expect(serverUpdateUnavailable(selfUpdate, false)).toBe(SERVER_DOWNLOADS_UNAVAILABLE);
      expect(serverUpdateUnavailable(selfUpdate, true)).toBeNull();
    }
    // The desktop app's own update and a manual update never need the download.
    for (const selfUpdate of ["desktop-managed", null, undefined] as const) {
      expect(serverUpdateUnavailable(selfUpdate, false)).toBeNull();
    }
  });

  it("enforces secure https origins and exact versions for release base URLs", () => {
    expect(normalizeCliReleaseBaseUrl()).toBe(CLI_RELEASE_DEFAULT_BASE_URL);
    expect(normalizeCliReleaseBaseUrl("   ")).toBe(CLI_RELEASE_DEFAULT_BASE_URL);
    expect(normalizeCliReleaseBaseUrl("https://mirror.example/t3///")).toBe(
      "https://mirror.example/t3",
    );
    expect(isOfficialCliReleaseBaseUrl(CLI_RELEASE_DEFAULT_BASE_URL)).toBe(true);
    expect(isOfficialCliReleaseBaseUrl("https://mirror.example/t3")).toBe(false);

    for (const unsafeUrl of [
      "http://mirror.example/t3",
      "http://127.0.0.1:8080/t3",
      "file:///tmp/mirror",
      "ftp://mirror.example/t3",
      "javascript:alert(1)",
      "https://user:pass@mirror.example/t3",
      "https://mirror.example/t3?token=1",
      "https://mirror.example/t3#frag",
      "https://mirror.example/t3/../evil",
      "https://mirror.example/t3/%2e%2e/evil",
      "https://mirror.example/t3\\evil",
      "https://mirror.example/t3\nhttp://evil.example",
      "not a url",
    ]) {
      expect(() => normalizeCliReleaseBaseUrl(unsafeUrl), unsafeUrl).toThrow(CliReleaseOriginError);
      expect(() => cliReleaseDownloadBaseUrl("1.2.3", unsafeUrl), unsafeUrl).toThrow(
        CliReleaseOriginError,
      );
    }

    expect(isExactCliReleaseVersion("1.2.3-preview.20260911.4")).toBe(true);
    for (const badVersion of ["", "../1.2.3", "v1.2.3", "1.2.3/evil", "1.2.3?x=1"]) {
      expect(isExactCliReleaseVersion(badVersion), badVersion).toBe(false);
      expect(() => cliReleaseDownloadBaseUrl(badVersion), badVersion).toThrow(
        CliReleaseOriginError,
      );
    }
  });

  it("validates redirect targets for official GitHub downloads, mirrors, and metadata", () => {
    expect(
      validateCliReleaseRedirectUrl({
        currentUrl: `${CLI_RELEASE_DEFAULT_BASE_URL}/v1.2.3/t3-1.2.3-linux-x64.tar.gz`,
        location: "https://objects.githubusercontent.com/github-production-release-asset/1?sig=ok",
        initialBaseUrl: CLI_RELEASE_DEFAULT_BASE_URL,
        mode: "download",
      }),
    ).toBe("https://objects.githubusercontent.com/github-production-release-asset/1?sig=ok");

    expect(
      validateCliReleaseRedirectUrl({
        currentUrl: `${CLI_RELEASE_DEFAULT_BASE_URL}/v1.2.3/t3-1.2.3-linux-x64.tar.gz`,
        location: "https://release-assets.githubusercontent.com/asset/1?sig=ok",
        initialBaseUrl: CLI_RELEASE_DEFAULT_BASE_URL,
        mode: "download",
      }),
    ).toBe("https://release-assets.githubusercontent.com/asset/1?sig=ok");

    // Official release downloads reject protocol downgrades and non-release hosts.
    for (const badLocation of [
      "http://objects.githubusercontent.com/asset",
      "file:///etc/passwd",
      "https://raw.githubusercontent.com/user/repo/main/t3.tar.gz",
      "https://evil.example/t3.tar.gz",
      "https://github.com:8443/asset",
      "https://user:pass@objects.githubusercontent.com/asset",
      "https://objects.githubusercontent.com/asset#frag",
      "//evil.example/t3.tar.gz",
    ]) {
      expect(
        () =>
          validateCliReleaseRedirectUrl({
            currentUrl: `${CLI_RELEASE_DEFAULT_BASE_URL}/v1.2.3/t3-1.2.3-linux-x64.tar.gz`,
            location: badLocation,
            initialBaseUrl: CLI_RELEASE_DEFAULT_BASE_URL,
            mode: "download",
          }),
        badLocation,
      ).toThrow(CliReleaseOriginError);
    }

    // Custom HTTPS mirrors only allow same-origin HTTPS redirects.
    expect(
      validateCliReleaseRedirectUrl({
        currentUrl: "https://mirror.example/t3/v1.2.3/t3-1.2.3-linux-x64.tar.gz",
        location: "/cdn/t3-1.2.3-linux-x64.tar.gz?sig=ok",
        initialBaseUrl: "https://mirror.example/t3",
        mode: "download",
      }),
    ).toBe("https://mirror.example/cdn/t3-1.2.3-linux-x64.tar.gz?sig=ok");

    for (const badMirrorRedirect of [
      "https://objects.githubusercontent.com/asset",
      "https://other.example/t3.tar.gz",
      "http://mirror.example/cdn/t3.tar.gz",
    ]) {
      expect(
        () =>
          validateCliReleaseRedirectUrl({
            currentUrl: "https://mirror.example/t3/v1.2.3/t3-1.2.3-linux-x64.tar.gz",
            location: badMirrorRedirect,
            initialBaseUrl: "https://mirror.example/t3",
            mode: "download",
          }),
        badMirrorRedirect,
      ).toThrow(CliReleaseOriginError);
    }

    // Metadata requests stay pinned to api.github.com.
    expect(
      validateCliReleaseRedirectUrl({
        currentUrl: "https://api.github.com/repos/SSHdotCodes/sshcode/releases/tags/v1.2.3",
        location: "/repositories/123/releases/tags/v1.2.3",
        initialBaseUrl: CLI_RELEASE_DEFAULT_BASE_URL,
        mode: "metadata",
      }),
    ).toBe("https://api.github.com/repositories/123/releases/tags/v1.2.3");

    expect(() =>
      validateCliReleaseRedirectUrl({
        currentUrl: "https://api.github.com/repos/SSHdotCodes/sshcode/releases/tags/v1.2.3",
        location: "https://github.com/repos/SSHdotCodes/sshcode/releases/tags/v1.2.3",
        initialBaseUrl: CLI_RELEASE_DEFAULT_BASE_URL,
        mode: "metadata",
      }),
    ).toThrow(CliReleaseOriginError);
  });

  it("drops conflicting duplicate checksum entries instead of letting the last line win", () => {
    const checksums = parseChecksums(
      [
        `${"a".repeat(64)}  t3-1.2.3-linux-x64.tar.gz`,
        `${"b".repeat(64)}  t3-1.2.3-linux-x64.tar.gz`,
        `${"c".repeat(64)}  t3-1.2.3-darwin-arm64.tar.gz`,
        `${"C".repeat(64)}  t3-1.2.3-darwin-arm64.tar.gz`,
      ].join("\n"),
    );
    expect(checksums.get("t3-1.2.3-linux-x64.tar.gz")).toBeUndefined();
    expect(checksums.get("t3-1.2.3-darwin-arm64.tar.gz")).toBe("c".repeat(64));
  });

  it("parses independent GitHub release asset digests and rejects drafts, wrong tags, and conflicts", () => {
    const hex = "a".repeat(64);
    const sumsHex = "b".repeat(64);
    expect(normalizeSha256Hex(hex.toUpperCase())).toBe(hex);
    expect(normalizeSha256Hex("not-hex")).toBeNull();
    expect(parseGitHubAssetSha256Digest(`sha256:${hex.toUpperCase()}`)).toBe(hex);
    expect(parseGitHubAssetSha256Digest(`sha512:${hex}`)).toBeNull();

    const parsed = parseCliReleaseMetadataDigests(
      {
        tag_name: "v1.2.3",
        draft: false,
        assets: [
          { name: "t3-1.2.3-linux-x64.tar.gz", digest: `sha256:${hex.toUpperCase()}` },
          { name: "SHA256SUMS", digest: `sha256:${sumsHex}` },
          { name: "ignored-no-digest.tar.gz", digest: null },
        ],
      },
      "1.2.3",
    );
    expect(parsed.get("t3-1.2.3-linux-x64.tar.gz")).toBe(hex);
    expect(parsed.get("SHA256SUMS")).toBe(sumsHex);

    expect(
      parseCliReleaseMetadataDigests(
        {
          tag_name: "v1.2.3",
          draft: true,
          assets: [{ name: "t3-1.2.3-linux-x64.tar.gz", digest: `sha256:${hex}` }],
        },
        "1.2.3",
      ).size,
    ).toBe(0);

    expect(
      parseCliReleaseMetadataDigests(
        {
          tag_name: "v9.9.9",
          draft: false,
          assets: [{ name: "t3-1.2.3-linux-x64.tar.gz", digest: `sha256:${hex}` }],
        },
        "1.2.3",
      ).size,
    ).toBe(0);

    expect(
      parseCliReleaseMetadataDigests(
        {
          tag_name: "v1.2.3",
          draft: false,
          assets: [
            { name: "t3-1.2.3-linux-x64.tar.gz", digest: `sha256:${hex}` },
            { name: "t3-1.2.3-linux-x64.tar.gz", digest: `sha256:${sumsHex}` },
          ],
        },
        "1.2.3",
      ).get("t3-1.2.3-linux-x64.tar.gz"),
    ).toBeUndefined();
  });

  it("verifies detached Ed25519 signatures over SHA256SUMS and rejects untrusted keys or tampering", async () => {
    const trusted = NodeCrypto.generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const untrusted = NodeCrypto.generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const rsa = NodeCrypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });

    expect(parseEd25519PublicKeyPem(trusted.publicKey)).not.toBeNull();
    expect(parseEd25519PublicKeyPem(rsa.publicKey)).toBeNull();
    expect(parseEd25519PublicKeyPem("not a pem")).toBeNull();

    const checksumsBytes = new TextEncoder().encode(
      `${"a".repeat(64)}  t3-1.2.3-linux-x64.tar.gz\n`,
    );
    const rawSig = new Uint8Array(NodeCrypto.sign(null, checksumsBytes, trusted.privateKey));
    const base64Sig = new TextEncoder().encode(`${Buffer.from(rawSig).toString("base64")}\n`);
    const hexSig = new TextEncoder().encode(`${Buffer.from(rawSig).toString("hex")}\n`);
    const wrongKeySig = new Uint8Array(NodeCrypto.sign(null, checksumsBytes, untrusted.privateKey));

    expect(decodeCliReleaseSignature(rawSig)?.byteLength).toBe(64);
    expect(decodeCliReleaseSignature(base64Sig)?.byteLength).toBe(64);
    expect(decodeCliReleaseSignature(hexSig)?.byteLength).toBe(64);
    expect(decodeCliReleaseSignature(new Uint8Array([1, 2, 3]))).toBeNull();

    for (const signatureBytes of [rawSig, base64Sig, hexSig]) {
      expect(
        await verifyCliReleaseChecksumsSignature({
          checksumsBytes,
          signatureBytes,
          trustedPublicKeys: [trusted.publicKey],
        }),
      ).toBe(true);
    }

    // Wrong key fails closed.
    expect(
      await verifyCliReleaseChecksumsSignature({
        checksumsBytes,
        signatureBytes: wrongKeySig,
        trustedPublicKeys: [trusted.publicKey],
      }),
    ).toBe(false);

    // Tampered SHA256SUMS bytes fail closed.
    expect(
      await verifyCliReleaseChecksumsSignature({
        checksumsBytes: new TextEncoder().encode(`${"f".repeat(64)}  t3-1.2.3-linux-x64.tar.gz\n`),
        signatureBytes: rawSig,
        trustedPublicKeys: [trusted.publicKey],
      }),
    ).toBe(false);

    // Empty trusted key list fails closed.
    expect(
      await verifyCliReleaseChecksumsSignature({
        checksumsBytes,
        signatureBytes: rawSig,
        trustedPublicKeys: [],
      }),
    ).toBe(false);
  });

  it("parses operator-controlled archive SHA-256 and Ed25519 public key env vars and fails closed on invalid input", () => {
    const linuxHex = "a".repeat(64);
    const darwinHex = "b".repeat(64);

    expect(parseCliReleaseArchiveSha256Env(undefined)).toBeUndefined();
    expect(parseCliReleaseArchiveSha256Env("   ")).toBeUndefined();

    const single = parseCliReleaseArchiveSha256Env(linuxHex.toUpperCase());
    expect(single).toEqual({ kind: "single", sha256: linuxHex });
    expect(resolveCliReleaseArchiveSha256ForPlatform(single!, "linux-x64")).toBe(linuxHex);
    expect(resolveCliReleaseArchiveSha256ForPlatform(single!, "darwin-arm64")).toBe(linuxHex);

    const byPlatform = parseCliReleaseArchiveSha256Env(
      `linux-x64=${linuxHex.toUpperCase()}, darwin-arm64=${darwinHex}\nlinux-x64=${linuxHex}`,
    );
    expect(byPlatform).toEqual({
      kind: "by-platform",
      digests: { "linux-x64": linuxHex, "darwin-arm64": darwinHex },
    });
    expect(resolveCliReleaseArchiveSha256ForPlatform(byPlatform!, "linux-x64")).toBe(linuxHex);
    expect(resolveCliReleaseArchiveSha256ForPlatform(byPlatform!, "linux-arm64")).toBeUndefined();

    for (const invalid of [
      "not-a-digest",
      `unknown-os=${linuxHex}`,
      `linux-x64=short`,
      `linux-x64=${linuxHex},linux-x64=${darwinHex}`,
      "linux-x64==bad",
    ]) {
      expect(() => parseCliReleaseArchiveSha256Env(invalid), invalid).toThrow(
        CliReleaseOriginError,
      );
    }

    const compiled = NodeCrypto.generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const envKey = NodeCrypto.generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });

    const escaped = envKey.publicKey.replaceAll("\n", "\\n");
    const parsedEnvKeys = parseCliReleasePublicKeyEnv(escaped);
    expect(parsedEnvKeys).toHaveLength(1);
    expect(parseCliReleasePublicKeyEnv(`${compiled.publicKey}\n${envKey.publicKey}`)).toHaveLength(
      2,
    );
    expect(() => parseCliReleasePublicKeyEnv(`${envKey.publicKey}\nextra-junk`)).toThrow(
      CliReleaseOriginError,
    );
    expect(() => parseCliReleasePublicKeyEnv("not-a-pem")).toThrow(CliReleaseOriginError);

    // On the official origin, compiled-in keys cannot be overridden by env.
    expect(
      resolveEffectiveCliReleasePublicKeys({
        normalizedBaseUrl: CLI_RELEASE_DEFAULT_BASE_URL,
        envPublicKeyRaw: escaped,
        compiledPublicKeys: [compiled.publicKey],
      }),
    ).toEqual([compiled.publicKey]);

    // On a custom HTTPS mirror, operator env key is honored.
    expect(
      resolveEffectiveCliReleasePublicKeys({
        normalizedBaseUrl: "https://mirror.example/t3",
        envPublicKeyRaw: escaped,
        compiledPublicKeys: [compiled.publicKey],
      }),
    ).toEqual(parsedEnvKeys);

    // GitHub fork release URLs share GitHub's release CDN redirect allowlist.
    const forkBase = "https://github.com/myfork/sshcode/releases/download";
    expect(isGitHubCliReleaseBaseUrl(forkBase)).toBe(true);
    expect(isOfficialCliReleaseBaseUrl(forkBase)).toBe(false);
    expect(
      validateCliReleaseRedirectUrl({
        currentUrl: `${forkBase}/v1.2.3/t3-1.2.3-linux-x64.tar.gz`,
        location: "https://release-assets.githubusercontent.com/fork-asset?sig=ok",
        initialBaseUrl: forkBase,
        mode: "download",
      }),
    ).toBe("https://release-assets.githubusercontent.com/fork-asset?sig=ok");
  });
});
