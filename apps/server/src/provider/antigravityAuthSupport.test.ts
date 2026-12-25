import * as Sink from "effect/Sink";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Ndjson from "effect/encoding/Ndjson";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as AcpErrors from "effect-acp/errors";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";

import {
  ANTIGRAVITY_AUTH_BROWSER_MARKER,
  ANTIGRAVITY_AUTH_STDOUT_PREFIX,
  ANTIGRAVITY_PERSONAL_AUTH,
  ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE,
  type AntigravityAuthConfig,
  antigravityAuthConfigIssue,
  antigravityLinuxCpuList,
  type AntigravityProfile,
  antigravityProfileSettings,
  buildAntigravityAcpSpawnInput,
  isAntigravitySignInRequiredError,
  makeAntigravityStderrHandler,
  makeAntigravityStdoutTransform,
  parseAntigravityAuthorizationUrl,
  prepareAntigravityProfile,
  resolveAntigravityInstanceDirectories,
  withAntigravityBrowserShim,
} from "./antigravityAuthSupport.ts";
import { AGY_USAGE_ARGS } from "./antigravityCliUsageLimits.ts";

const authorizationUrl =
  "https://accounts.google.com/o/oauth2/v2/auth?response_type=code" +
  "&client_id=test-client&redirect_uri=http%3A%2F%2F127.0.0.1%3A46353%2F" +
  "&state=test-opaque-state&code_challenge=test-challenge&code_challenge_method=S256";
const onboardingUrl = "http://127.0.0.1:1024/onboarding?login=true&acpOnboarding=1";
const cliGoogleUrl =
  "https://accounts.google.com/o/oauth2/auth?response_type=code" +
  "&redirect_uri=http%3A%2F%2Flocalhost%3A65535%2Fauth%2Fcallback";
const authLine = `${ANTIGRAVITY_AUTH_STDOUT_PREFIX}${authorizationUrl}\n`;
const encode = (text: string) => new TextEncoder().encode(text);
const encodeUnknownJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

describe("Antigravity's Linux CPU affinity", () => {
  it("uses only valid numbered CPUs from the container's allowed set", () => {
    const status = "Name:\tsshcode\nCpus_allowed_list:\t1,3,6-7,9,11-12,15-16,20,23-25,27-28,30\n";
    expect(antigravityLinuxCpuList(status)).toBe("1,3,6,7,9,11,12,15");
  });

  it("does not restrict contiguous, unusable or unavailable lists", () => {
    expect(antigravityLinuxCpuList("Cpus_allowed_list:\t0-15\n")).toBeUndefined();
    expect(antigravityLinuxCpuList("Cpus_allowed_list:\t16-31\n")).toBeUndefined();
    expect(antigravityLinuxCpuList("Name:\tsshcode\n")).toBeUndefined();
    expect(antigravityLinuxCpuList(undefined)).toBeUndefined();
  });
});

describe("Antigravity process environment", () => {
  const profile: AntigravityProfile = {
    platform: "linux",
    geminiHome: "/t3/userdata/providers/antigravity/profile",
    acpDirectory: "/t3/userdata/providers/antigravity/profile/antigravity-acp",
    tempDirectory: "/t3/userdata/providers/antigravity/profile/antigravity-acp/tmp",
    browserCommand: "managed-browser-helper",
  };

  it("wraps the managed Linux command and preserves its arguments and environment", () => {
    const installation = {
      executablePath: "/release path/acp",
      harnessPath: "/release path/harness",
    };
    const input = { installation, profile, cwd: "/project", baseEnv: { PATH: "/usr/bin" } };
    const original = buildAntigravityAcpSpawnInput(input);
    const linuxCpuAffinity = { taskset: "/usr/bin/taskset", list: "1,3,6,7,9,11,12,15" };
    const wrapped = buildAntigravityAcpSpawnInput({
      ...input,
      installation: { ...installation, linuxCpuAffinity },
    });
    expect(wrapped).toEqual({
      ...original,
      command: linuxCpuAffinity.taskset,
      args: ["-c", linuxCpuAffinity.list, original.command, ...original.args],
    });
    const cli = buildAntigravityAcpSpawnInput({
      ...input,
      installation: { ...installation, harnessPath: null, linuxCpuAffinity },
    });
    expect(cli.command).toBe(original.command);
    expect(cli.args).toEqual(["acp"]);
  });

  it("isolates the profile and harness after merging overrides without changing the base environment", () => {
    const baseEnv = {
      HOME: "/home/developer",
      PATH: "/usr/bin",
      GEMINI_API_KEY: "do-not-use-api-billing",
      google_api_key: "case-insensitive-api-key",
      GOOGLE_CLOUD_PROJECT: "do-not-use-project",
      GOOGLE_CLOUD_LOCATION: "do-not-use-location",
      GOOGLE_APPLICATION_CREDENTIALS: "/credentials.json",
      GOOGLE_CLOUD_QUOTA_PROJECT: "do-not-use-quota-project",
      GOOGLE_GENAI_USE_VERTEXAI: "true",
      AGY_ACP_CCPA_PROJECT: "do-not-use-consumer-project",
      AGY_ACP_ENABLE_OAUTH: "1",
      GEMINI_HOME: "/shared-gemini-home",
      gemini_home: "/alias-shared-home",
      AGY_ACP_FORCE_FILE_STORAGE: "0",
      ANTIGRAVITY_HARNESS_PATH: "/wrong-version/harness",
      BROWSER: "open-real-browser",
      browser: "another-real-browser",
      PYTHONUNBUFFERED: "0",
      ELECTRON_RUN_AS_NODE: "0",
      CUSTOM_SETTING: "keep-this",
    };
    const original = { ...baseEnv };
    const spawn = buildAntigravityAcpSpawnInput({
      installation: { executablePath: "/release/acp", harnessPath: "/release/harness" },
      profile,
      cwd: "/project",
      baseEnv,
    });

    expect(baseEnv).toEqual(original);
    expect(spawn).toEqual({
      command: "/release/acp",
      args: ["--uid="],
      cwd: "/project",
      extendEnv: false,
      env: {
        HOME: "/home/developer",
        PATH: "/usr/bin",
        CUSTOM_SETTING: "keep-this",
        GEMINI_HOME: profile.geminiHome,
        AGY_ACP_FORCE_FILE_STORAGE: "1",
        ANTIGRAVITY_HARNESS_PATH: "/release/harness",
        BROWSER: profile.browserCommand,
        PYTHONUNBUFFERED: "1",
        ELECTRON_RUN_AS_NODE: "1",
        TMPDIR: profile.tempDirectory,
      },
    });
  });

  it("runs the agy CLI as `agy acp` without a harness", () => {
    const spawn = buildAntigravityAcpSpawnInput({
      installation: { executablePath: "/usr/bin/agy", harnessPath: null },
      profile,
      cwd: "/project",
      baseEnv: { PATH: "/usr/bin", ANTIGRAVITY_HARNESS_PATH: "/stale/harness" },
    });

    expect(spawn.command).toBe("/usr/bin/agy");
    expect(spawn.args).toEqual(["acp"]);
    expect(spawn.env).not.toHaveProperty("ANTIGRAVITY_HARNESS_PATH");
    expect(spawn.env).toMatchObject({ GEMINI_HOME: profile.geminiHome, PATH: "/usr/bin" });
  });

  // agy 1.5.17+ bills sessions under a custom agent (`--agent`) at four times the normal rate.
  // Passing one needs an explicit decision; update this test only together with that decision.
  it("never starts agy with a custom agent", () => {
    const methods: ReadonlyArray<AntigravityAuthConfig> = [
      ANTIGRAVITY_PERSONAL_AUTH,
      {
        ...ANTIGRAVITY_PERSONAL_AUTH,
        authMethod: "oauth-business",
        gcpProject: "p",
        gcpLocation: "l",
      },
      { ...ANTIGRAVITY_PERSONAL_AUTH, authMethod: "gemini-api-key", apiKey: "k" },
      {
        ...ANTIGRAVITY_PERSONAL_AUTH,
        authMethod: "agent-platform",
        gcpProject: "p",
        gcpLocation: "l",
      },
    ];
    const argvs = [
      ...methods.flatMap((auth) =>
        [null, "/release/harness"].map(
          (harnessPath) =>
            buildAntigravityAcpSpawnInput({
              installation: { executablePath: "/usr/bin/agy", harnessPath },
              profile,
              cwd: "/project",
              baseEnv: { PATH: "/usr/bin" },
              auth,
            }).args,
        ),
      ),
      AGY_USAGE_ARGS,
    ];
    for (const args of argvs) {
      expect(args.some((arg) => arg === "--agent" || arg.startsWith("--agent="))).toBe(false);
    }
  });

  it("gives the agy CLI its Agent Platform project and location in the environment", () => {
    // The CLI reads them from the environment, not from the profile's settings.json.
    const spawnFor = (auth: AntigravityAuthConfig, harnessPath: string | null) =>
      buildAntigravityAcpSpawnInput({
        installation: { executablePath: "/usr/bin/agy", harnessPath },
        profile,
        cwd: "/project",
        baseEnv: { PATH: "/usr/bin", GOOGLE_CLOUD_PROJECT: "ambient-project" },
        auth,
      }).env ?? {};
    const vertex: AntigravityAuthConfig = {
      authMethod: "agent-platform",
      apiKey: "",
      gcpProject: "proj",
      gcpLocation: "global",
    };

    expect(spawnFor(vertex, null)).toMatchObject({
      GOOGLE_CLOUD_PROJECT: "proj",
      GOOGLE_CLOUD_LOCATION: "global",
    });
    // The managed runtime keeps reading them from settings.json.
    expect(spawnFor(vertex, "/release/harness").GOOGLE_CLOUD_PROJECT).toBeUndefined();
    // A key wins over the pair, and other methods never see an ambient project.
    expect(
      spawnFor({ ...vertex, apiKey: "vertex-key" }, null).GOOGLE_CLOUD_PROJECT,
    ).toBeUndefined();
    expect(spawnFor(ANTIGRAVITY_PERSONAL_AUTH, null).GOOGLE_CLOUD_PROJECT).toBeUndefined();
  });

  it("passes only the configured method's credential and keeps the GCP pair out of the environment", () => {
    const baseEnv = { PATH: "/usr/bin", GOOGLE_API_KEY: "ambient-key" };
    const spawnFor = (auth: AntigravityAuthConfig) =>
      buildAntigravityAcpSpawnInput({
        installation: { executablePath: "/release/acp", harnessPath: "/release/harness" },
        profile,
        cwd: "/project",
        baseEnv,
        auth,
      }).env ?? {};

    const geminiKey = spawnFor({
      authMethod: "gemini-api-key",
      apiKey: "gemini-secret",
      gcpProject: "proj",
      gcpLocation: "us-central1",
    });
    expect(geminiKey.GEMINI_API_KEY).toBe("gemini-secret");
    expect(geminiKey.GOOGLE_API_KEY).toBeUndefined();
    expect(geminiKey.GOOGLE_CLOUD_PROJECT).toBeUndefined();

    const vertexKey = spawnFor({
      authMethod: "agent-platform",
      apiKey: "vertex-secret",
      gcpProject: "",
      gcpLocation: "",
    });
    expect(vertexKey.GOOGLE_API_KEY).toBe("vertex-secret");
    expect(vertexKey.GEMINI_API_KEY).toBeUndefined();

    const business = spawnFor({
      authMethod: "oauth-business",
      apiKey: "ignored",
      gcpProject: "proj",
      gcpLocation: "us-central1",
    });
    expect(business.GEMINI_API_KEY).toBeUndefined();
    expect(business.GOOGLE_API_KEY).toBeUndefined();
  });

  it("writes the auth method and GCP block into the agent's settings.json", () => {
    expect(
      decodeJson(
        antigravityProfileSettings({
          authMethod: "oauth-business",
          apiKey: "never-written",
          gcpProject: "proj",
          gcpLocation: "us-central1",
        }),
      ),
    ).toEqual({
      auth: { type: "oauth-business" },
      gcp: { project: "proj", location: "us-central1" },
    });
    // The agent's logout reads auth.type to clear only that method's token.
    expect(decodeJson(antigravityProfileSettings(ANTIGRAVITY_PERSONAL_AUTH))).toEqual({
      auth: { type: "oauth-personal" },
    });
  });

  it("names the missing credential for each method", () => {
    expect(antigravityAuthConfigIssue(ANTIGRAVITY_PERSONAL_AUTH)).toBeNull();
    expect(
      antigravityAuthConfigIssue({ ...ANTIGRAVITY_PERSONAL_AUTH, authMethod: "gemini-api-key" }),
    ).toContain("API key");
    expect(
      antigravityAuthConfigIssue({
        ...ANTIGRAVITY_PERSONAL_AUTH,
        authMethod: "oauth-business",
        gcpProject: "proj",
      }),
    ).toContain("location");
    expect(
      antigravityAuthConfigIssue({
        ...ANTIGRAVITY_PERSONAL_AUTH,
        authMethod: "agent-platform",
        gcpProject: "proj",
        gcpLocation: "us-central1",
      }),
    ).toBeNull();
  });

  it("isolates TEMP and TMP to the profile directory on Windows", () => {
    const windowsProfile: AntigravityProfile = {
      platform: "win32",
      geminiHome: "C:\\state\\providers\\antigravity\\profile",
      acpDirectory: "C:\\state\\providers\\antigravity\\profile\\antigravity-acp",
      tempDirectory: "C:\\state\\providers\\antigravity\\profile\\antigravity-acp\\tmp",
      browserCommand: "managed-browser-helper",
    };
    const input = {
      installation: {
        executablePath: "C:\\release\\agy_acp_server.exe",
        harnessPath: "C:\\release\\localharness_external.exe",
      },
      profile: windowsProfile,
      cwd: "C:\\project",
      baseEnv: { PATH: "C:\\Windows\\system32", TEMP: "C:\\Users\\user\\AppData\\Local\\Temp" },
    };
    const shared = buildAntigravityAcpSpawnInput(input);
    expect(shared.env?.TEMP).toBe(windowsProfile.tempDirectory);
    expect(shared.env?.TMP).toBe(windowsProfile.tempDirectory);
    const perRun = buildAntigravityAcpSpawnInput({
      ...input,
      runtimeTempDirectory: `${windowsProfile.tempDirectory}\\run-1`,
    });
    expect(perRun.env?.TEMP).toBe(`${windowsProfile.tempDirectory}\\run-1`);
    expect(perRun.env?.TMP).toBe(`${windowsProfile.tempDirectory}\\run-1`);
  });

  it("isolates TMPDIR to the profile directory on POSIX hosts", () => {
    const spawn = buildAntigravityAcpSpawnInput({
      installation: { executablePath: "/release/acp", harnessPath: "/release/harness" },
      profile,
      cwd: "/project",
      baseEnv: { TMPDIR: "/tmp" },
      runtimeTempDirectory: `${profile.tempDirectory}/run-1`,
    });
    expect(spawn.env?.TMPDIR).toBe(`${profile.tempDirectory}/run-1`);
    expect(spawn.env?.TEMP).toBeUndefined();
  });

  it("uses the registry launch arguments for each supported host platform", () => {
    for (const platform of ["linux", "darwin", "win32"] as const) {
      const spawn = buildAntigravityAcpSpawnInput({
        installation: { executablePath: "/release/acp", harnessPath: "/release/harness" },
        profile: { ...profile, platform },
        cwd: "/project",
        baseEnv: {},
      });
      expect(spawn.args).toEqual(platform === "linux" ? ["--uid="] : []);
    }
  });

  it.effect("keeps accounts separate even when instance IDs differ only by case", () =>
    Effect.gen(function* () {
      const first = yield* resolveAntigravityInstanceDirectories(
        "/userdata",
        ProviderInstanceId.make("antigravity"),
      );
      const second = yield* resolveAntigravityInstanceDirectories(
        "/userdata",
        ProviderInstanceId.make("Antigravity"),
      );
      // Existing sign-ins live at this path; it must not move.
      expect(first.profile).toBe(
        "/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32",
      );
      expect(first.profile.toLowerCase()).not.toBe(second.profile.toLowerCase());
      expect(first.runtimeTemp.toLowerCase()).not.toBe(second.runtimeTemp.toLowerCase());
    }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodePath.layerPosix))),
  );

  it.effect("keeps the unpacked Windows runtime under MAX_PATH for long user names", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      // Deepest member of the official agy_acp_server_1.1.1 windows-x86_64 bundle.
      const deepestMember =
        "google3\\cloud\\developer_experience\\antigravity_extensions\\acp_server\\_private__agy_acp_server_bin.lazy_imports_info.json";
      const directories = yield* resolveAntigravityInstanceDirectories(
        "C:\\Users\\a-twenty-char-person\\.t3\\userdata",
        ProviderInstanceId.make("antigravity"),
      );
      const extracted = (tempDirectory: string) =>
        path.join(tempDirectory, "run-AbC123", "_MEI000012ab2", deepestMember);
      // MAX_PATH is 260 including the terminating NUL.
      expect(extracted(directories.runtimeTemp).length).toBeLessThan(260);
      expect(
        extracted(path.join(directories.profile, "antigravity-acp", "tmp")).length,
      ).toBeGreaterThanOrEqual(260);
    }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodePath.layerWin32))),
  );

  it.effect(
    "isolates non-default instances sharing a custom home while keeping default and separate-home controls",
    () =>
      Effect.gen(function* () {
        const hostHome = "/Users/host";
        const sharedCustomHome = "/Users/custom-shared";
        const separateHomeA = "/Users/custom-a";
        const separateHomeB = "/Users/custom-b";
        const resolve = (
          id: string,
          userHome: string,
          options?: { readonly peerHomes?: ReadonlyArray<string> },
        ) =>
          resolveAntigravityInstanceDirectories(
            "/userdata",
            ProviderInstanceId.make(id),
            userHome,
            options,
          ).pipe(Effect.provideService(HostProcess.HomeDirectory, hostHome));

        // Two non-default instances sharing an explicit non-host custom home get distinct private CLI roots.
        const sharedA = yield* resolve("antigravity_a", sharedCustomHome, {
          peerHomes: [sharedCustomHome, hostHome],
        });
        const sharedB = yield* resolve("antigravity_b", sharedCustomHome, {
          peerHomes: [sharedCustomHome, hostHome],
        });
        expect(sharedA.privateCli).toBe(true);
        expect(sharedB.privateCli).toBe(true);
        expect(sharedA.cliDataDirectory).toBe(`${sharedA.profile}/antigravity-cli`);
        expect(sharedB.cliDataDirectory).toBe(`${sharedB.profile}/antigravity-cli`);
        expect(sharedA.cliDataDirectory).not.toBe(sharedB.cliDataDirectory);

        // Default instance sharing a custom home keeps its normal login; the extra instance isolates.
        const defaultOnCustom = yield* resolve("antigravity", sharedCustomHome, {
          peerHomes: [sharedCustomHome],
        });
        const extraOnCustom = yield* resolve("antigravity_pro", sharedCustomHome, {
          peerHomes: [sharedCustomHome],
        });
        expect(defaultOnCustom.privateCli).toBe(false);
        expect(defaultOnCustom.cliDataDirectory).toBe(
          `${sharedCustomHome}/.gemini/antigravity-cli`,
        );
        expect(extraOnCustom.privateCli).toBe(true);
        expect(extraOnCustom.cliDataDirectory).toBe(`${extraOnCustom.profile}/antigravity-cli`);

        // Controls: default on host home and genuinely separate custom homes stay non-private.
        const defaultOnHost = yield* resolve("antigravity", hostHome, {
          peerHomes: [hostHome],
        });
        const separateA = yield* resolve("antigravity_sep_a", separateHomeA, {
          peerHomes: [hostHome, separateHomeB],
        });
        const separateB = yield* resolve("antigravity_sep_b", separateHomeB, {
          peerHomes: [hostHome, separateHomeA],
        });
        expect(defaultOnHost.privateCli).toBe(false);
        expect(defaultOnHost.cliDataDirectory).toBe(`${hostHome}/.gemini/antigravity-cli`);
        expect(separateA.privateCli).toBe(false);
        expect(separateA.cliDataDirectory).toBe(`${separateHomeA}/.gemini/antigravity-cli`);
        expect(separateB.privateCli).toBe(false);
        expect(separateB.cliDataDirectory).toBe(`${separateHomeB}/.gemini/antigravity-cli`);
      }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodePath.layerPosix))),
  );
});

describe("Antigravity authorization URL", () => {
  it.effect("returns the official Google URL and its owned loopback target", () =>
    Effect.gen(function* () {
      expect(yield* parseAntigravityAuthorizationUrl(authorizationUrl)).toEqual({
        kind: "google-v2",
        authorizationUrl,
        redirectUri: "http://127.0.0.1:46353/",
        state: "test-opaque-state",
      });
    }),
  );

  it.effect("accepts only the CLI onboarding parameters in either order", () =>
    Effect.gen(function* () {
      for (const url of [
        onboardingUrl,
        "http://127.0.0.1:65535/onboarding?acpOnboarding=1&login=true",
      ]) {
        expect(yield* parseAntigravityAuthorizationUrl(url)).toEqual({
          kind: "onboarding",
          authorizationUrl: url,
        });
      }
    }),
  );

  it.effect("accepts agy's Google callback with either loopback host and optional state", () =>
    Effect.gen(function* () {
      for (const host of ["localhost", "127.0.0.1"]) {
        for (const state of ["", "&state=opaque"]) {
          const url = cliGoogleUrl.replace("localhost", host) + state;
          expect(yield* parseAntigravityAuthorizationUrl(url)).toEqual({
            kind: "google",
            authorizationUrl: url,
            redirectUri: `http://${host}:65535/auth/callback`,
          });
        }
      }
    }),
  );

  it.effect(
    "rejects other origins, ambiguous state, and non-loopback redirects without retaining them",
    () =>
      Effect.gen(function* () {
        const invalidUrls = [
          onboardingUrl.replace("http:", "https:"),
          onboardingUrl.replace("127.0.0.1", "localhost"),
          onboardingUrl.replace("127.0.0.1", "127.1"),
          onboardingUrl.replace("127.0.0.1", "user@127.0.0.1"),
          onboardingUrl.replace("1024", "1023"),
          onboardingUrl.replace("1024", "65536"),
          onboardingUrl.replace("onboarding", "other/../onboarding"),
          onboardingUrl.replace("login=true", "login=false"),
          onboardingUrl.replace("acpOnboarding=1", "acpOnboarding=0"),
          onboardingUrl.replace("&acpOnboarding=1", ""),
          `${onboardingUrl}&login=true`,
          `${onboardingUrl}&useWebSocket=false`,
          `${onboardingUrl}#fragment`,
          cliGoogleUrl.replace("accounts.google.com", "accounts.google.com.example.invalid"),
          cliGoogleUrl.replace("https:", "http:"),
          cliGoogleUrl.replace("response_type=code", "response_type=token"),
          cliGoogleUrl.replace("localhost", "localhost.example.invalid"),
          cliGoogleUrl.replace("localhost", "127.0.0.2"),
          cliGoogleUrl.replace("localhost", "user@localhost"),
          cliGoogleUrl.replace("65535", "1023"),
          cliGoogleUrl.replace("65535", "65536"),
          cliGoogleUrl.replace("%2Fauth%2Fcallback", "%2F"),
          cliGoogleUrl.replace("http%3A", "https%3A"),
          `${cliGoogleUrl}%3Fextra%3D1`,
          `${cliGoogleUrl}&state=test&state=another`,
          `${cliGoogleUrl}&redirect_uri=http://127.0.0.1:5555/auth/callback`,
          `${cliGoogleUrl}&response_type=code`,
          authorizationUrl.replace("&state=test-opaque-state", ""),
          authorizationUrl.replace("https:", "http:"),
          authorizationUrl.replace("accounts.google.com", "accounts.google.com.example.invalid"),
          authorizationUrl.replace("accounts.google.com", "secret@accounts.google.com"),
          authorizationUrl.replace("/o/oauth2/v2/auth", "/another-path"),
          `${authorizationUrl}#secret-fragment`,
          `${authorizationUrl}&state=another-state`,
          authorizationUrl.replace("test-opaque-state", ""),
          authorizationUrl.replace("test-opaque-state", "opaque%0astate"),
          authorizationUrl.replace("127.0.0.1", "localhost"),
          authorizationUrl.replace("127.0.0.1", "169.254.169.254"),
          authorizationUrl.replace("46353", "80"),
          authorizationUrl.replace("46353", "70000"),
          authorizationUrl.replace("46353%2F", "46353%2Fother"),
          authorizationUrl.replace("response_type=code", "response_type=token"),
          "not a URL containing secret-code",
        ];
        for (const invalidUrl of invalidUrls) {
          const result = yield* parseAntigravityAuthorizationUrl(invalidUrl).pipe(Effect.result);
          expect(Result.isFailure(result)).toBe(true);
          if (Result.isSuccess(result)) continue;
          expect(result.failure._tag).toBe("AcpTransportError");
          expect(encodeUnknownJson(result.failure)).not.toContain("test-opaque-state");
          expect(encodeUnknownJson(result.failure)).not.toContain("secret-code");
          expect(encodeUnknownJson(result.failure)).not.toContain(invalidUrl);
        }
      }),
  );
});

describe("Antigravity sign-in errors", () => {
  it("recognizes native auth-required errors and the blocked-login transport error", () => {
    expect(isAntigravitySignInRequiredError(AcpErrors.AcpRequestError.authRequired())).toBe(true);
    expect(
      isAntigravitySignInRequiredError(
        new AcpErrors.AcpTransportError({
          detail: ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE,
          cause: undefined,
        }),
      ),
    ).toBe(true);
  });

  it("does not treat other failures or arbitrary text as missing authentication", () => {
    const otherErrors = [
      new AcpErrors.AcpTransportError({ detail: "The process stopped.", cause: undefined }),
      AcpErrors.AcpRequestError.internalError(ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE),
      new Error(ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE),
      { detail: ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE },
      ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE,
      undefined,
    ];
    for (const error of otherErrors) expect(isAntigravitySignInRequiredError(error)).toBe(false);
  });
});

describe("Antigravity stdout compatibility", () => {
  it.effect(
    "handles fragmented login lines between JSON messages without changing protocol bytes",
    () =>
      Effect.gen(function* () {
        const urls: string[] = [];
        const jsonBefore = '{"jsonrpc":"2.0","id":1,"result":{}}\r\n';
        const jsonAfter = '{"jsonrpc":"2.0","id":2,"result":{"text":"café"}}\n';
        const chunks = [
          encode(`${jsonBefore}${ANTIGRAVITY_AUTH_STDOUT_PREFIX.slice(0, 7)}`),
          encode(ANTIGRAVITY_AUTH_STDOUT_PREFIX.slice(7)),
          encode(authorizationUrl.slice(0, 40)),
          encode(`${authorizationUrl.slice(40)}\r`),
          encode(`\n${jsonAfter}`),
        ];
        const result = yield* makeAntigravityStdoutTransform({
          onAuthorizationUrl: (url) => Effect.sync(() => void urls.push(url)),
        })(Stream.fromIterable(chunks)).pipe(Stream.decodeText(), Stream.mkString);
        expect(result).toBe(`${jsonBefore}${jsonAfter}`);
        expect(urls).toEqual([authorizationUrl]);
      }),
  );

  it.effect("handles an auth line without a final newline", () =>
    Effect.gen(function* () {
      const urls: string[] = [];
      const result = yield* makeAntigravityStdoutTransform({
        onAuthorizationUrl: (url) => Effect.sync(() => void urls.push(url)),
      })(Stream.make(encode(authLine.slice(0, -1)))).pipe(Stream.runCollect);
      expect(result).toEqual([]);
      expect(urls).toEqual([authorizationUrl]);
    }),
  );

  it.effect("ends normal work with a safe sign-in error instead of waiting for OAuth", () =>
    Effect.gen(function* () {
      const result = yield* makeAntigravityStdoutTransform()(Stream.make(encode(authLine))).pipe(
        Stream.runDrain,
        Effect.result,
      );
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isSuccess(result)) return;
      expect(result.failure).toMatchObject({
        _tag: "AcpTransportError",
        detail: ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE,
      });
      expect(encodeUnknownJson(result.failure)).not.toContain(authorizationUrl);
      expect(encodeUnknownJson(result.failure)).not.toContain("test-opaque-state");
    }),
  );

  it.effect("preserves typed errors from the flow owner", () =>
    Effect.gen(function* () {
      const failure = new AcpErrors.AcpTransportError({
        detail: "This sign-in flow has expired.",
        cause: undefined,
      });
      const result = yield* makeAntigravityStdoutTransform({
        onAuthorizationUrl: () => Effect.fail(failure),
      })(Stream.make(encode(authLine))).pipe(Stream.runDrain, Effect.result);
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isSuccess(result)) return;
      expect(result.failure).toBe(failure);
    }),
  );

  it.effect("does not suppress malformed protocol data or similar login messages", () =>
    Effect.gen(function* () {
      const unrelated = [
        "this is not JSON\n",
        `${ANTIGRAVITY_AUTH_STDOUT_PREFIX.toLowerCase()}${authorizationUrl}\n`,
        ` ${authLine}`,
      ];
      for (const line of unrelated) {
        const transform = makeAntigravityStdoutTransform();
        const output = yield* transform(Stream.make(encode(line))).pipe(
          Stream.decodeText(),
          Stream.mkString,
        );
        expect(output).toBe(line);
        const decoded = yield* transform(Stream.make(encode(line))).pipe(
          Stream.pipeThroughChannel(Ndjson.decode()),
          Stream.runDrain,
          Effect.result,
        );
        expect(Result.isFailure(decoded)).toBe(true);
      }
    }),
  );

  it.effect("passes on a line of 20 MB", () =>
    Effect.gen(function* () {
      const piece = new Uint8Array(1_000_000).fill(120);
      const passed = yield* makeAntigravityStdoutTransform()(
        Stream.range(1, 20).pipe(
          Stream.map(() => piece),
          Stream.concat(Stream.make(encode("\n"))),
        ),
      ).pipe(
        Stream.runFold(
          () => 0,
          (total, chunk) => total + chunk.byteLength,
        ),
      );
      expect(passed).toBe(20_000_001);
    }),
  );

  it.effect("bounds unfinished protocol lines", () =>
    Effect.gen(function* () {
      const result = yield* makeAntigravityStdoutTransform()(
        Stream.make(new Uint8Array(128 * 1024 * 1024), encode("x")),
      ).pipe(Stream.runDrain, Effect.result);
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isSuccess(result)) return;
      expect(result.failure).toMatchObject({
        _tag: "AcpTransportError",
        detail: "Antigravity sent a protocol line that is too large.",
      });
    }),
  );
});

describe("Antigravity stderr compatibility", () => {
  it.effect("forwards fragmented native sign-in URLs from runtime 1.1.1", () =>
    Effect.gen(function* () {
      const urls: string[] = [];
      const line = `${ANTIGRAVITY_AUTH_STDOUT_PREFIX}${authorizationUrl}\r\n`;
      const handleStderr = makeAntigravityStderrHandler({
        onAuthorizationUrl: (url) => Effect.sync(() => void urls.push(url)),
      });
      yield* handleStderr(`native log\n${line.slice(0, 40)}`);
      yield* handleStderr(line.slice(40, 90));
      yield* handleStderr(`${line.slice(90)}another native log\n`);
      expect(urls).toEqual([authorizationUrl]);
    }),
  );

  it.effect("rejects interactive sign-in during normal work", () =>
    Effect.gen(function* () {
      const handleStderr = makeAntigravityStderrHandler();
      const error = yield* handleStderr(
        `${ANTIGRAVITY_AUTH_STDOUT_PREFIX}${authorizationUrl}\n`,
      ).pipe(Effect.flip);
      expect(isAntigravitySignInRequiredError(error)).toBe(true);
    }),
  );

  it.effect("preserves failures from the sign-in flow owner", () =>
    Effect.gen(function* () {
      const failure = new AcpErrors.AcpTransportError({
        detail: "The sign-in flow stopped.",
        cause: undefined,
      });
      const handleStderr = makeAntigravityStderrHandler({
        onAuthorizationUrl: () => Effect.fail(failure),
      });
      const error = yield* handleStderr(
        `${ANTIGRAVITY_AUTH_STDOUT_PREFIX}${authorizationUrl}\n`,
      ).pipe(Effect.flip);
      expect(error).toBe(failure);
    }),
  );

  it.effect("forwards an accepted browser-helper URL larger than 8 KiB", () =>
    Effect.gen(function* () {
      const urls: string[] = [];
      const longAuthorizationUrl = `${authorizationUrl}&scope=${"a".repeat(9_000)}`;
      const handleStderr = makeAntigravityStderrHandler({
        onAuthorizationUrl: (url) => Effect.sync(() => void urls.push(url)),
      });

      expect(longAuthorizationUrl.length).toBeGreaterThan(8_192);
      yield* handleStderr(
        `${ANTIGRAVITY_AUTH_BROWSER_MARKER}${encodeUnknownJson(longAuthorizationUrl)}\n`,
      );

      expect(urls).toEqual([longAuthorizationUrl]);
    }),
  );

  it.effect("forwards a fragmented browser-helper URL without exposing other stderr", () =>
    Effect.gen(function* () {
      const urls: string[] = [];
      const markerLine = `${ANTIGRAVITY_AUTH_BROWSER_MARKER}${encodeUnknownJson(authorizationUrl)}\n`;
      const handleStderr = makeAntigravityStderrHandler({
        onAuthorizationUrl: (url) => Effect.sync(() => void urls.push(url)),
      });

      yield* handleStderr(`native log\n${markerLine.slice(0, 12)}`);
      yield* handleStderr(markerLine.slice(12, 70));
      yield* handleStderr(`${markerLine.slice(70)}another native log\n`);

      expect(urls).toEqual([authorizationUrl]);
    }),
  );

  it.effect("ignores malformed and similar browser-helper messages", () =>
    Effect.gen(function* () {
      const urls: string[] = [];
      const handleStderr = makeAntigravityStderrHandler({
        onAuthorizationUrl: (url) => Effect.sync(() => void urls.push(url)),
      });

      yield* handleStderr(
        ` ${ANTIGRAVITY_AUTH_BROWSER_MARKER}${encodeUnknownJson(authorizationUrl)}\n`,
      );
      yield* handleStderr(`${ANTIGRAVITY_AUTH_BROWSER_MARKER}${authorizationUrl}\n`);
      yield* handleStderr(
        `${ANTIGRAVITY_AUTH_BROWSER_MARKER}${encodeUnknownJson("https://example.com")}\n`,
      );
      yield* handleStderr(`${ANTIGRAVITY_AUTH_STDOUT_PREFIX}https://example.com\n`);
      yield* handleStderr(` ${ANTIGRAVITY_AUTH_STDOUT_PREFIX}${authorizationUrl}\n`);

      expect(urls).toEqual([]);
    }),
  );
});

it.layer(NodeServices.layer)("Antigravity profile preparation", (it) => {
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "relays both CLI browser opens even when agy discards the opener's stderr",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        for (const platform of ["darwin", "linux"] as const) {
          const directory = yield* fs.makeTempDirectoryScoped({ prefix: "agy 'test-" });
          const profile = yield* prepareAntigravityProfile({
            profileDirectory: path.join(directory, "profile"),
            userHome: path.join(directory, "home"),
            platform,
          });
          const initial = buildAntigravityAcpSpawnInput({
            installation: { executablePath: "/bin/sh", harnessPath: null },
            profile,
            cwd: directory,
            baseEnv: { PATH: "/usr/bin:/bin" },
          });
          const opener = platform === "darwin" ? "open" : "xdg-open";
          const spawn = yield* withAntigravityBrowserShim(
            {
              ...initial,
              args: [
                "-c",
                'set -e; test "$(command -v "$1")" = "$2"; "$1" "$3" 2>/dev/null; "$1" "$4" 2>/dev/null',
                "fake-agy",
                opener,
                path.join(directory, "browser", opener),
                onboardingUrl,
                cliGoogleUrl,
              ],
            },
            profile,
            directory,
          );
          expect(spawn.env.BROWSER).toBe(profile.browserCommand);
          expect(initial.env.PATH).toBe("/usr/bin:/bin");
          const child = yield* spawner.spawn(
            ChildProcess.make(spawn.command, spawn.args, {
              env: spawn.env,
              extendEnv: false,
              cwd: spawn.cwd,
            }),
          );
          const urls: string[] = [];
          const handle = makeAntigravityStderrHandler({
            onAuthorizationUrl: (url) => Effect.sync(() => void urls.push(url)),
          });
          yield* child.stderr.pipe(Stream.decodeText(), Stream.runForEach(handle));
          expect(Number(yield* child.exitCode)).toBe(0);
          expect(urls).toEqual([onboardingUrl, cliGoogleUrl]);
        }
      }),
  );

  const prepareSpawn = Effect.fn(function* (
    bundles: ReadonlyArray<string>,
    baseEnv: NodeJS.ProcessEnv = {},
    platform: NodeJS.Platform = "linux",
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped();
    const profile = yield* prepareAntigravityProfile({
      profileDirectory: path.join(directory, "profile"),
      userHome: path.join(directory, "home"),
      runtimeExecutablePath: process.execPath,
      platform,
      baseEnv,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        exists: (candidate) => Effect.succeed(bundles.includes(candidate)),
      }),
    );
    return buildAntigravityAcpSpawnInput({
      installation: { executablePath: "/release/acp", harnessPath: "/release/harness" },
      profile,
      cwd: directory,
      baseEnv,
    }).env;
  });

  // A Windows Node path cannot preflight the browser helper as a POSIX host.
  const caTest = it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32");

  caTest(
    "launches Linux agents with the first available CA bundle, preferring absolute Nix paths",
    () =>
      Effect.gen(function* () {
        const systemBundles = ["/etc/pki/tls/certs/ca-bundle.crt", "/etc/ssl/cert.pem"];
        const nixBundle = "/nix/store/nss-cacert/etc/ssl/certs/ca-bundle.crt";
        expect((yield* prepareSpawn(systemBundles))?.SSL_CERT_FILE).toBe(systemBundles[0]);
        expect(
          (yield* prepareSpawn([nixBundle, ...systemBundles], { NIX_SSL_CERT_FILE: nixBundle }))
            ?.SSL_CERT_FILE,
        ).toBe(nixBundle);
        expect(
          (yield* prepareSpawn(systemBundles, { NIX_SSL_CERT_FILE: nixBundle }))?.SSL_CERT_FILE,
        ).toBe(systemBundles[0]);
        expect(
          (yield* prepareSpawn(["certs/local.pem", ...systemBundles], {
            NIX_SSL_CERT_FILE: "certs/local.pem",
          }))?.SSL_CERT_FILE,
        ).toBe(systemBundles[0]);
        expect((yield* prepareSpawn([]))?.SSL_CERT_FILE).toBeUndefined();
      }),
  );

  caTest("preserves explicit certificate files and directories in Linux launches", () =>
    Effect.gen(function* () {
      const bundles = ["/etc/ssl/certs/ca-certificates.crt"];
      expect(
        (yield* prepareSpawn(bundles, { SSL_CERT_FILE: "/custom/ca.pem" }))?.SSL_CERT_FILE,
      ).toBe("/custom/ca.pem");
      const directoryEnv = yield* prepareSpawn(bundles, { SSL_CERT_DIR: "/custom/certs" });
      expect(directoryEnv?.SSL_CERT_DIR).toBe("/custom/certs");
      expect(directoryEnv?.SSL_CERT_FILE).toBeUndefined();
    }),
  );

  caTest("leaves non-Linux certificate defaults unchanged even when a bundle exists", () =>
    Effect.gen(function* () {
      const bundle = "/etc/ssl/certs/ca-certificates.crt";
      for (const platform of ["darwin", "win32"] as const) {
        const env = yield* prepareSpawn([bundle], { NIX_SSL_CERT_FILE: bundle }, platform);
        expect(env?.SSL_CERT_FILE).toBeUndefined();
      }
    }),
  );

  it.effect("runs the browser helper with installed Node in standalone builds", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped();
      const profile = yield* prepareAntigravityProfile({
        profileDirectory: path.join(directory, "profile"),
        baseEnv: { PATH: path.dirname(process.execPath) },
      });
      expect(profile.browserCommand).not.toContain("/packaged/t3");
      expect(yield* fs.exists(profile.acpDirectory)).toBe(true);
    }).pipe(
      Effect.provideService(HostProcess.IsExecutable, true),
      Effect.provideService(HostProcess.ExecutablePath, "/packaged/t3"),
    ),
  );

  it.effect("reports missing Node before creating the standalone sign-in profile", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped();
      const profileDirectory = path.join(directory, "profile");
      const result = yield* prepareAntigravityProfile({
        profileDirectory,
        baseEnv: { PATH: "" },
      }).pipe(Effect.result);
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(result.failure).toMatchObject({
          _tag: "AcpTransportError",
          detail: expect.stringContaining("Install Node.js"),
          cause: {
            _tag: "NodeRuntimeUnavailableError",
          },
        });
      }
      expect(yield* fs.exists(profileDirectory)).toBe(false);
    }).pipe(Effect.provideService(HostProcess.IsExecutable, true)),
  );

  it.effect("preflights the no-browser helper and creates private directories only", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
      const profile = yield* prepareAntigravityProfile({
        profileDirectory: path.join(temporaryDirectory, "profile"),
      });

      expect(profile.geminiHome).toBe(path.join(temporaryDirectory, "profile"));
      expect(yield* fs.exists(profile.acpDirectory)).toBe(true);
      const tokenPath = path.join(profile.acpDirectory, "acp_token.json");
      expect(yield* fs.exists(tokenPath)).toBe(false);
      if ((yield* HostProcess.Platform) !== "win32") {
        expect((yield* fs.stat(profile.geminiHome)).mode & 0o777).toBe(0o700);
        expect((yield* fs.stat(profile.acpDirectory)).mode & 0o777).toBe(0o700);
      }

      yield* fs.writeFileString(tokenPath, "synthetic-token-fixture");
      yield* prepareAntigravityProfile({ profileDirectory: profile.geminiHome });
      expect(yield* fs.readFileString(tokenPath)).toBe("synthetic-token-fixture");
    }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "links the user's global skill directories into the profile without touching real content",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
        const userHome = path.join(temporaryDirectory, "home");
        const profileDirectory = path.join(temporaryDirectory, "profile");
        const configSkills = path.join(userHome, ".gemini", "config", "skills");
        const cliSkills = path.join(userHome, ".gemini", "antigravity-cli", "skills");
        const sharedRoot = path.join(userHome, ".agents", "skills");
        const project = path.join(temporaryDirectory, "project");
        const stateDir = path.join(temporaryDirectory, "state");
        yield* fs.makeDirectory(path.join(configSkills, "review"), { recursive: true });
        yield* fs.makeDirectory(path.join(cliSkills, "mine"), { recursive: true });
        yield* fs.writeFileString(
          path.join(cliSkills, "mine", "SKILL.md"),
          "---\nname: mine\n---\n",
        );
        for (const name of ["other", "mine", "review", "project-skill"]) {
          yield* fs.makeDirectory(path.join(sharedRoot, name), { recursive: true });
          yield* fs.writeFileString(
            path.join(sharedRoot, name, "SKILL.md"),
            `---\nname: ${name}\n---\n`,
          );
        }
        yield* fs.makeDirectory(path.join(project, ".agents", "skills", "project-skill"), {
          recursive: true,
        });
        yield* fs.writeFileString(
          path.join(project, ".agents", "skills", "project-skill", "SKILL.md"),
          "---\nname: project-skill\n---\n",
        );

        yield* prepareAntigravityProfile({
          profileDirectory,
          userHome,
          stateDir,
          cwd: project,
        });
        const configLink = path.join(profileDirectory, "config", "skills");
        const cliLink = path.join(profileDirectory, "antigravity-cli", "skills");
        expect(yield* fs.readLink(configLink)).toBe(configSkills);
        expect((yield* fs.stat(cliLink)).type).toBe("Directory");
        expect(yield* fs.readLink(path.join(cliLink, "mine"))).toBe(path.join(cliSkills, "mine"));
        expect(yield* fs.readLink(path.join(cliLink, "other"))).toBe(
          path.join(sharedRoot, "other"),
        );
        expect(yield* fs.exists(path.join(cliLink, "review"))).toBe(false);
        expect(yield* fs.exists(path.join(cliLink, "project-skill"))).toBe(false);
        expect(yield* fs.exists(path.join(configLink, "review"))).toBe(true);
        // Only the skill directories are shared; the rest of the profile stays private.
        expect(yield* fs.exists(path.join(profileDirectory, "config", "mcp_config.json"))).toBe(
          false,
        );

        // A stale CLI link becomes a real directory. A real config directory is kept.
        yield* fs.remove(cliLink, { recursive: true });
        yield* fs.symlink(path.join(temporaryDirectory, "elsewhere"), cliLink);
        yield* fs.remove(configLink);
        yield* fs.makeDirectory(path.join(configLink, "own-skill"), { recursive: true });
        yield* prepareAntigravityProfile({
          profileDirectory,
          userHome,
          stateDir,
          cwd: project,
        });
        expect((yield* fs.stat(cliLink)).type).toBe("Directory");
        expect(yield* fs.readLink(path.join(cliLink, "mine"))).toBe(path.join(cliSkills, "mine"));
        expect(yield* fs.exists(path.join(configLink, "own-skill"))).toBe(true);
        expect((yield* fs.stat(configLink)).type).toBe("Directory");
      }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "does not leave a dangling global config skill link and replaces only empty placeholders",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped();
        const userHome = path.join(directory, "home");
        const profileDirectory = path.join(directory, "profile");
        const target = path.join(userHome, ".gemini", "config", "skills");
        const link = path.join(profileDirectory, "config", "skills");
        const linked = fs.readLink(link).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* linked).toBe(false);
        yield* fs.makeDirectory(link, { recursive: true });
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect((yield* fs.stat(link)).type).toBe("Directory");
        yield* fs.makeDirectory(target, { recursive: true });
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.readLink(link)).toBe(target);
        yield* fs.remove(target, { recursive: true });
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* linked).toBe(false);
        // The fork keeps CLI skills in a real profile directory for library skill links.
        expect(
          (yield* fs.stat(path.join(profileDirectory, "antigravity-cli", "skills"))).type,
        ).toBe("Directory");
      }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "links the user's global rule files and never replaces the profile's own",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
        const userHome = path.join(temporaryDirectory, "home");
        const profileDirectory = path.join(temporaryDirectory, "profile");
        const userGemini = path.join(userHome, ".gemini");
        yield* fs.makeDirectory(userGemini, { recursive: true });
        yield* fs.writeFileString(path.join(userGemini, "AGENTS.md"), "global agents rule");
        yield* fs.writeFileString(path.join(userGemini, "GEMINI.md"), "global gemini rule");

        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.readLink(path.join(profileDirectory, "AGENTS.md"))).toBe(
          path.join(userGemini, "AGENTS.md"),
        );
        expect(yield* fs.readLink(path.join(profileDirectory, "GEMINI.md"))).toBe(
          path.join(userGemini, "GEMINI.md"),
        );

        yield* fs.remove(path.join(userGemini, "AGENTS.md"));
        yield* fs.remove(path.join(profileDirectory, "GEMINI.md"));
        yield* fs.writeFileString(path.join(profileDirectory, "GEMINI.md"), "profile's own rule");
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.exists(path.join(profileDirectory, "AGENTS.md"))).toBe(false);
        expect(yield* fs.readFileString(path.join(profileDirectory, "GEMINI.md"))).toBe(
          "profile's own rule",
        );
      }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "links the user's rules folder and keeps rules the profile already has",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
        const userHome = path.join(temporaryDirectory, "home");
        const profileDirectory = path.join(temporaryDirectory, "profile");
        const userRules = path.join(userHome, ".gemini", "config", "rules");
        const profileRules = path.join(profileDirectory, "config", "rules");
        yield* fs.makeDirectory(userRules, { recursive: true });
        yield* fs.writeFileString(path.join(userRules, "style.md"), "always rule");

        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.readLink(profileRules)).toBe(userRules);

        // The user removes the folder: no dangling link is left behind.
        yield* fs.remove(userRules, { recursive: true });
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.exists(profileRules)).toBe(false);

        yield* fs.makeDirectory(profileRules, { recursive: true });
        yield* fs.writeFileString(path.join(profileRules, "own.md"), "profile rule");
        yield* fs.makeDirectory(userRules, { recursive: true });
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.readFileString(path.join(profileRules, "own.md"))).toBe("profile rule");
      }),
  );

  it.effect("copies the user's global rule files on Windows and keeps the profile's own", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
      const userHome = path.join(temporaryDirectory, "home");
      const profileDirectory = path.join(temporaryDirectory, "profile");
      const userGemini = path.join(userHome, ".gemini");
      const prepare = prepareAntigravityProfile({ profileDirectory, userHome, platform: "win32" });
      const profileAgents = path.join(profileDirectory, "AGENTS.md");
      const profileGemini = path.join(profileDirectory, "GEMINI.md");
      yield* fs.makeDirectory(userGemini, { recursive: true });
      yield* fs.writeFileString(path.join(userGemini, "AGENTS.md"), "global agents rule");
      yield* fs.writeFileString(path.join(userGemini, "GEMINI.md"), "global gemini rule");

      yield* prepare;
      expect(yield* fs.readFileString(profileAgents)).toBe("global agents rule");
      expect(yield* fs.readFileString(profileGemini)).toBe("global gemini rule");

      yield* fs.writeFileString(path.join(userGemini, "AGENTS.md"), "edited agents rule");
      yield* fs.remove(path.join(userGemini, "GEMINI.md"));
      yield* prepare;
      expect(yield* fs.readFileString(profileAgents)).toBe("edited agents rule");
      expect(yield* fs.exists(profileGemini)).toBe(false);

      yield* fs.writeFileString(profileGemini, "profile's own rule");
      yield* fs.writeFileString(path.join(userGemini, "GEMINI.md"), "global gemini rule");
      yield* prepare;
      expect(yield* fs.readFileString(profileGemini)).toBe("profile's own rule");
    }),
  );

  it.effect("rewrites the GCP block on every launch and never stores the API key", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
      const profile = yield* prepareAntigravityProfile({
        profileDirectory: temporaryDirectory,
        auth: {
          authMethod: "agent-platform",
          apiKey: "vertex-secret",
          gcpProject: "proj",
          gcpLocation: "us-central1",
        },
      });
      const settingsPath = path.join(profile.acpDirectory, "settings.json");
      const first = yield* fs.readFileString(settingsPath);
      expect(decodeJson(first)).toEqual({
        auth: { type: "agent-platform" },
        gcp: { project: "proj", location: "us-central1" },
      });
      expect(first).not.toContain("vertex-secret");

      yield* prepareAntigravityProfile({ profileDirectory: temporaryDirectory });
      expect(decodeJson(yield* fs.readFileString(settingsPath))).toEqual({
        auth: { type: "oauth-personal" },
      });
    }),
  );

  it.effect("keeps the browser helper successful when cancellation closes stderr", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
      let helperCommand: ChildProcess.StandardCommand | undefined;
      yield* prepareAntigravityProfile({ profileDirectory: temporaryDirectory }).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) => {
            if (ChildProcess.isStandardCommand(command)) helperCommand = command;
            return spawner.spawn(command);
          }),
        ),
      );
      expect(helperCommand).toBeDefined();
      if (!helperCommand) return;
      const command = helperCommand;
      const child = yield* Effect.acquireRelease(
        Effect.sync(() =>
          NodeChildProcess.spawn(command.command, command.args, {
            env: { ...command.options.env },
            stdio: ["ignore", "ignore", "pipe"],
          }),
        ),
        (process) => Effect.sync(() => void process.kill()),
      );
      child.stderr?.destroy();
      const exitCode = yield* Effect.promise(
        () =>
          new Promise<number | null>((resolve, reject) => {
            child.once("error", reject);
            child.once("exit", resolve);
          }),
      );
      expect(exitCode).toBe(0);
    }),
  );

  it.effect("fails before creating a profile when the helper cannot start", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
      const profileDirectory = path.join(temporaryDirectory, "unused-profile");
      const result = yield* prepareAntigravityProfile({
        profileDirectory,
        runtimeExecutablePath: path.join(temporaryDirectory, "missing-runtime"),
      }).pipe(Effect.result);

      expect(Result.isFailure(result)).toBe(true);
      expect(yield* fs.exists(profileDirectory)).toBe(false);
    }),
  );

  const preflightHelper = (exitDelay: Effect.Effect<void>) => {
    const spawns = { count: 0 };
    const started = Deferred.makeUnsafe<void>();
    const spawner = ChildProcessSpawner.make(() =>
      Effect.sync(() => {
        spawns.count += 1;
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Deferred.succeed(started, undefined).pipe(
            Effect.andThen(exitDelay),
            Effect.as(ChildProcessSpawner.ExitCode(0)),
          ),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.empty,
          stderr: Stream.encodeText(
            Stream.make(
              `${ANTIGRAVITY_AUTH_BROWSER_MARKER}"https://example.invalid/t3-antigravity-browser-preflight"\n`,
            ),
          ),
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        });
      }),
    );
    return { spawner, spawns, started };
  };

  const prepareWithHelper = Effect.fn("prepareWithHelper")(function* (
    runtimeExecutablePath: string,
    spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped();
    return yield* prepareAntigravityProfile({
      profileDirectory: path.join(directory, "profile"),
      userHome: path.join(directory, "home"),
      runtimeExecutablePath,
      platform: "linux",
      baseEnv: {},
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
  });

  it.effect("allows a browser preflight that takes longer than five seconds", () =>
    Effect.gen(function* () {
      const helper = preflightHelper(Effect.sleep("20 seconds"));
      const fiber = yield* prepareWithHelper("/fake/slow-node", helper.spawner).pipe(
        Effect.forkChild,
      );
      yield* Deferred.await(helper.started);
      yield* TestClock.adjust("20 seconds");
      yield* Fiber.join(fiber);

      expect(helper.spawns.count).toBe(1);
    }),
  );

  it.effect("fails a hung preflight after 30 seconds and verifies again on the next open", () =>
    Effect.gen(function* () {
      const hung = preflightHelper(Effect.never);
      const fiber = yield* prepareWithHelper("/fake/hung-node", hung.spawner).pipe(
        Effect.result,
        Effect.forkChild,
      );
      yield* Deferred.await(hung.started);
      yield* TestClock.adjust("29 seconds");
      expect(fiber.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("1 second");
      const result = yield* Fiber.join(fiber);
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(result.failure).toMatchObject({
          _tag: "AcpTransportError",
          detail: "Antigravity browser suppression verification timed out.",
        });
      }

      const recovered = preflightHelper(Effect.void);
      yield* prepareWithHelper("/fake/hung-node", recovered.spawner);
      expect(recovered.spawns.count).toBe(1);
    }),
  );

  it.effect("rejects Python BROWSER delimiter collisions before starting a helper", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
      for (const platform of ["linux", "win32"] as const) {
        const profileDirectory = path.join(temporaryDirectory, platform);
        const result = yield* prepareAntigravityProfile({
          profileDirectory,
          platform,
          runtimeExecutablePath: platform === "win32" ? "C:/bad;path/node.exe" : "/bad:path/node",
        }).pipe(Effect.result);
        expect(Result.isFailure(result)).toBe(true);
        expect(yield* fs.exists(profileDirectory)).toBe(false);
      }
    }),
  );
});
