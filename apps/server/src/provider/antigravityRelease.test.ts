import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import {
  ANTIGRAVITY_VENDOR_MANIFESTS,
  checkAntigravityRelease,
  fetchAntigravityReleaseAsset,
  resolveAntigravityReleaseAsset,
} from "./antigravityRelease.ts";

const pinned = resolveAntigravityReleaseAsset("darwin", "arm64")!;
it.effect.each([
  { version: pinned.version, archive: pinned.url, sha256: pinned.sha256, expected: "1.4.1" },
  {
    version: "3.2.1",
    archive: "https://dl.google.com/agy-extensions/releases/macos/latest.zip",
    sha256: "a".repeat(64),
    expected: null,
  },
  { version: pinned.version, archive: pinned.url, sha256: "a".repeat(64), expected: null },
  {
    version: pinned.version,
    archive: "https://untrusted.test/latest.zip",
    sha256: pinned.sha256,
    expected: null,
  },
  { version: pinned.version, archive: pinned.url, sha256: undefined, expected: null },
])(
  "accepts a two-file registry release only as the checked pin, from Google's host",
  ({ version, archive, sha256, expected }) =>
    Effect.all([
      fetchAntigravityReleaseAsset("darwin", "arm64"),
      // The pin is held back on purpose, so another two-file release is never a refusal.
      checkAntigravityRelease("darwin", "arm64"),
    ]).pipe(
      Effect.tap(([asset, checked]) =>
        Effect.sync(() => {
          expect(asset?.version ?? null).toBe(expected);
          expect(checked).toEqual(asset);
        }),
      ),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                agents: [
                  { id: "unrelated", version: "1.0.0", distribution: {} },
                  {
                    id: "antigravity-acp",
                    version,
                    distribution: {
                      binary: {
                        "darwin-aarch64": { archive, sha256, cmd: "./agy_acp_server.par" },
                      },
                    },
                  },
                ],
              }),
            ),
          ),
        ),
      ),
    ),
);

const google =
  "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.32-12345/darwin-arm/cli_mac_arm64.tar.gz";
const sha512 = "b".repeat(128);
interface CliSources {
  readonly archive?: string;
  readonly args?: ReadonlyArray<string>;
  readonly sha256?: string | undefined;
  /** Google's updater manifest; null answers 404. */
  readonly vendor?: unknown;
}
/** The ACP registry and Google's updater for unified CLI 1.5.32 on darwin-arm64. */
const cliSources = (sources: CliSources) =>
  HttpClient.make((request) =>
    Effect.succeed(
      request.url === ANTIGRAVITY_VENDOR_MANIFESTS + "darwin_arm64.json"
        ? HttpClientResponse.fromWeb(
            request,
            sources.vendor === null
              ? new Response(null, { status: 404 })
              : Response.json(sources.vendor ?? { version: "1.5.32", url: google, sha512 }),
          )
        : HttpClientResponse.fromWeb(
            request,
            Response.json({
              agents: [
                {
                  id: "antigravity-acp",
                  version: "1.5.32",
                  distribution: {
                    binary: {
                      "darwin-aarch64": {
                        archive: sources.archive ?? google,
                        cmd: "./antigravity",
                        args: sources.args ?? ["acp", "--process-per-session"],
                        sha256: "sha256" in sources ? sources.sha256 : "a".repeat(64),
                      },
                    },
                  },
                },
              ],
            }),
          ),
    ),
  );

it.effect.each([
  { archive: google, valid: true },
  { archive: google, vendor: { version: "1.5.31", url: google, sha512 }, valid: false },
  { archive: google, vendor: { version: "1.5.32", url: google + "x", sha512 }, valid: false },
  { archive: google, vendor: { version: "1.5.32", url: google, sha512: "b" }, valid: false },
  { archive: google, vendor: null, valid: false },
  { archive: google.replace("1.5.32", "1.5.30"), valid: false },
  { archive: google.replace("darwin-arm", "darwin-x64"), valid: false },
  { archive: google.replace("/antigravity-public/", "/other/"), valid: false },
  { archive: google + "?x", valid: false },
  { archive: google, args: ["acp", "--other"], valid: false },
])(
  "matches the exact Google CLI build, bucket, architecture, ACP command and Google's updater",
  ({ archive, valid, args, vendor }) =>
    fetchAntigravityReleaseAsset("darwin", "arm64").pipe(
      Effect.tap((asset) =>
        Effect.sync(() => {
          expect(asset?.executable.name ?? null).toBe(valid ? "agy" : null);
          if (valid) expect(asset?.vendorSha512).toBe(sha512);
        }),
      ),
      Effect.provideService(
        HttpClient.HttpClient,
        cliSources({ archive, ...(args ? { args } : {}), vendor }),
      ),
    ),
);

it.effect.each([
  { case: "agreeing sources", sources: {}, expected: "release" },
  {
    case: "an updater on another version",
    sources: { vendor: { version: "1.5.31", url: google, sha512 } },
    expected: null,
  },
  { case: "an unreachable updater", sources: { vendor: null }, expected: null },
  {
    case: "an updater that is not a manifest",
    sources: { vendor: "<html>proxy</html>" },
    expected: null,
  },
  {
    case: "an updater naming another download",
    sources: { vendor: { version: "1.5.32", url: google + "x", sha512 } },
    expected: "refusal",
  },
  {
    case: "an updater without a valid SHA-512",
    sources: { vendor: { version: "1.5.32", url: google, sha512: "b" } },
    expected: "refusal",
  },
  {
    case: "a registry archive outside Google's bucket",
    sources: { archive: google.replace("/antigravity-public/", "/other/") },
    expected: "refusal",
  },
  {
    case: "a registry archive for another build",
    sources: { archive: google.replace("1.5.32", "1.5.30") },
    expected: "refusal",
  },
  {
    case: "a registry entry with other ACP arguments",
    sources: { args: ["acp", "--other"] },
    expected: "refusal",
  },
  {
    case: "a registry entry without a SHA-256",
    sources: { sha256: undefined },
    expected: "refusal",
  },
] satisfies ReadonlyArray<{
  case: string;
  sources: CliSources;
  expected: "release" | "refusal" | null;
}>)(
  "names a unified CLI whose Google sources disagree as a refusal, never on network errors: $case",
  ({ sources, expected }) =>
    checkAntigravityRelease("darwin", "arm64").pipe(
      Effect.tap((checked) =>
        Effect.sync(() => {
          if (expected === null) expect(checked).toBeNull();
          else if (expected === "refusal")
            expect(checked).toEqual({ version: "1.5.32", refusal: expect.any(String) });
          else expect(checked).toMatchObject({ version: "1.5.32", vendorSha512: sha512 });
        }),
      ),
      Effect.provideService(HttpClient.HttpClient, cliSources(sources)),
    ),
);
