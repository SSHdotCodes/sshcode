import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import type * as Scope from "effect/Scope";

import { SshCommandError, SshPasswordPromptError } from "./errors.ts";

export interface SshPasswordRequest {
  readonly destination: string;
  readonly username: string | null;
  readonly prompt: string;
  readonly attempt: number;
}

interface SshAskpassFile {
  readonly path: string;
  readonly contents: string;
  readonly mode?: number;
}

export interface SshAskpassHelperDescriptor {
  readonly launcherPath: string;
  readonly files: ReadonlyArray<SshAskpassFile>;
}

export interface SshAuthOptions {
  readonly authSecret?: string | null;
  readonly batchMode?: "yes" | "no";
  readonly interactiveAuth?: boolean;
}

export interface SshPasswordPromptShape {
  readonly isAvailable: boolean;
  readonly request: (
    request: SshPasswordRequest,
  ) => Effect.Effect<string | null, SshPasswordPromptError>;
}

export class SshPasswordPrompt extends Context.Service<SshPasswordPrompt, SshPasswordPromptShape>()(
  "@t3tools/ssh/auth/SshPasswordPrompt",
) {
  static readonly disabledLayer = Layer.succeed(
    SshPasswordPrompt,
    SshPasswordPrompt.of({
      isAvailable: false,
      request: () => Effect.succeed(null),
    }),
  );
}

export interface SshChildEnvironmentOptions {
  readonly interactiveAuth?: boolean;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly askpassDirectory?: string;
  readonly authSecret?: string | null;
  readonly expectedHosts?: ReadonlyArray<string>;
}

function normalizeExpectedHosts(hosts: ReadonlyArray<string> | undefined): string | undefined {
  if (!hosts || hosts.length === 0) return undefined;
  const cleaned = [
    ...new Set(
      hosts
        .map((host) =>
          host
            .trim()
            .toLowerCase()
            .replace(/^\[([^\]]+)\](?::\d+)?$/u, "$1"),
        )
        .filter((host) => host.length > 0 && !/[\s|]/u.test(host)),
    ),
  ];
  return cleaned.length > 0 ? `|${cleaned.join("|")}|` : undefined;
}

const SSH_ASKPASS_DIR_NAME = "t3code-ssh-askpass";

function joinSshAskpassPath(
  directory: string,
  fileName: string,
  platform: NodeJS.Platform,
): string {
  const trimmed = directory.replace(/[\\/]+$/u, "");
  return platform === "win32" ? `${trimmed}\\${fileName}` : `${trimmed}/${fileName}`;
}

const ASKPASS_POSIX_SCRIPT = `#!/bin/sh
# Invoked by ssh via SSH_ASKPASS when SSHCode re-runs ssh with a cached password
# from the renderer's in-app prompt. Refuse host-key confirmations, key
# passphrases, and prompts naming a different server.
if [ "\${T3_SSH_AUTH_SECRET+x}" != "x" ]; then
  printf 'SSHCode ssh-askpass invoked without T3_SSH_AUTH_SECRET.\\n' >&2
  exit 1
fi
case "\${SSH_ASKPASS_PROMPT:-}" in
  confirm|none)
    printf 'SSHCode ssh-askpass refused non-password prompt.\\n' >&2
    exit 1
    ;;
esac
PROMPT="\${1:-}"
case "$PROMPT" in
  ""|*'
'*)
    printf 'SSHCode ssh-askpass refused unexpected prompt.\\n' >&2
    exit 1
    ;;
esac
PROMPT_LOWER="$(printf '%s' "$PROMPT" | tr '[:upper:]' '[:lower:]' | sed 's/[[:space:]]*$//')"
PROMPT_HOST=""
# Newer ssh puts "(user@host) " before what the server asks.
case "$PROMPT_LOWER" in
  "("*"@"*") "*)
    BEFORE="\${PROMPT_LOWER%%) *}"
    PROMPT_HOST="\${BEFORE##*@}"
    PROMPT_LOWER="\${PROMPT_LOWER#*) }"
    case "$PROMPT_LOWER" in
      # FreeBSD and others ask "Password for user@name:", with the name the server has for itself.
      "password:"|"password for "*":") ;;
      *)
        printf 'SSHCode ssh-askpass refused unexpected prompt.\\n' >&2
        exit 1
        ;;
    esac
    ;;
  *"@"*"'s password:")
    BEFORE="\${PROMPT_LOWER%\\'s password:}"
    PROMPT_HOST="\${BEFORE##*@}"
    ;;
  "password:"|"password for "*":")
    ;;
  *)
    printf 'SSHCode ssh-askpass refused unexpected prompt.\\n' >&2
    exit 1
    ;;
esac
if [ -n "$PROMPT_HOST" ] && [ -n "\${T3_SSH_AUTH_HOSTS:-}" ]; then
  case "$PROMPT_HOST" in
    "["*"]":*) PROMPT_HOST="\${PROMPT_HOST#\\[}"; PROMPT_HOST="\${PROMPT_HOST%%\\]*}" ;;
    "["*"]") PROMPT_HOST="\${PROMPT_HOST#\\[}"; PROMPT_HOST="\${PROMPT_HOST%\\]}" ;;
  esac
  case "$PROMPT_HOST" in
    *"|"*)
      printf 'SSHCode ssh-askpass refused prompt for unexpected host.\\n' >&2
      exit 1
      ;;
  esac
  case "$T3_SSH_AUTH_HOSTS" in
    *"|$PROMPT_HOST|"*) ;;
    *)
      printf 'SSHCode ssh-askpass refused prompt for unexpected host.\\n' >&2
      exit 1
      ;;
  esac
fi
printf "%s\\n" "$T3_SSH_AUTH_SECRET"
exit 0
`;

const ASKPASS_WINDOWS_LAUNCHER_SCRIPT = `@echo off\r
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0ssh-askpass.ps1" %*\r
`;

const ASKPASS_WINDOWS_SCRIPT = `# Invoked by ssh via SSH_ASKPASS (through ssh-askpass.cmd) when SSHCode re-runs\r
# ssh with a cached password from the renderer's in-app prompt. Refuse host-key\r
# confirmations, key passphrases, and prompts naming a different server.\r
if ($null -eq $env:T3_SSH_AUTH_SECRET) {\r
  [Console]::Error.WriteLine("SSHCode ssh-askpass invoked without T3_SSH_AUTH_SECRET.")\r
  exit 1\r
}\r
if ($env:SSH_ASKPASS_PROMPT -in "confirm", "none") {\r
  [Console]::Error.WriteLine("SSHCode ssh-askpass refused non-password prompt.")\r
  exit 1\r
}\r
$prompt = $args -join " "\r
if ($prompt -eq "" -or $prompt -match "[\\r\\n]") {\r
  [Console]::Error.WriteLine("SSHCode ssh-askpass refused unexpected prompt.")\r
  exit 1\r
}\r
$lower = $prompt.TrimEnd().ToLowerInvariant()\r
$promptHost = $null\r
if ($lower -match "^[^@]+@([^'\\s]+)'s password:$") {\r
  $promptHost = $Matches[1]\r
} elseif ($lower -match "^\\([^@]+@([^)\\s]+)\\) password(:| for .*:)$") {\r
  $promptHost = $Matches[1]\r
} elseif ($lower -match "^password(:| for .*:)$") {\r
  $promptHost = ""\r
} else {\r
  [Console]::Error.WriteLine("SSHCode ssh-askpass refused unexpected prompt.")\r
  exit 1\r
}\r
if ($promptHost -ne "" -and -not [string]::IsNullOrEmpty($env:T3_SSH_AUTH_HOSTS)) {\r
  if ($promptHost -match "^\\[([^\\]]+)\\](?::\\d+)?$") { $promptHost = $Matches[1] }\r
  if ($promptHost.Contains("|") -or -not $env:T3_SSH_AUTH_HOSTS.Contains("|$promptHost|")) {\r
    [Console]::Error.WriteLine("SSHCode ssh-askpass refused prompt for unexpected host.")\r
    exit 1\r
  }\r
}\r
[Console]::Out.WriteLine($env:T3_SSH_AUTH_SECRET)\r
exit 0\r
`;

// Lives as long as the scope of the ssh process that uses it, then is removed.
const getDefaultSshAskpassDirectory = Effect.fn("ssh/auth.getDefaultSshAskpassDirectory")(
  function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parentDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-ssh-runtime-" });
    return path.join(parentDirectory, SSH_ASKPASS_DIR_NAME);
  },
);

export const buildSshAskpassHelperDescriptor = Effect.fn(
  "ssh/auth.buildSshAskpassHelperDescriptor",
)(function* (input: {
  readonly directory: string;
}): Effect.fn.Return<SshAskpassHelperDescriptor, never, Path.Path> {
  const platform = yield* HostProcess.Platform;
  const path = yield* Path.Path;
  const directory = input.directory;

  if (platform === "win32") {
    const powershellPath = joinSshAskpassPath(directory, "ssh-askpass.ps1", platform);
    return {
      launcherPath: joinSshAskpassPath(directory, "ssh-askpass.cmd", platform),
      files: [
        {
          path: joinSshAskpassPath(directory, "ssh-askpass.cmd", platform),
          contents: ASKPASS_WINDOWS_LAUNCHER_SCRIPT,
        },
        {
          path: powershellPath,
          contents: ASKPASS_WINDOWS_SCRIPT,
        },
      ],
    };
  }

  return {
    launcherPath: path.join(directory, "ssh-askpass.sh"),
    files: [
      {
        path: path.join(directory, "ssh-askpass.sh"),
        contents: ASKPASS_POSIX_SCRIPT,
        mode: 0o700,
      },
    ],
  };
});

const ensureSshAskpassHelpers = Effect.fn("ssh/auth.ensureSshAskpassHelpers")(function* (input: {
  readonly directory: string;
}): Effect.fn.Return<string, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const descriptor = yield* buildSshAskpassHelperDescriptor(input);
  const platform = yield* HostProcess.Platform;

  yield* fs.makeDirectory(path.dirname(descriptor.launcherPath), { recursive: true });

  for (const file of descriptor.files) {
    const existing = yield* fs.exists(file.path);
    const current = existing ? yield* fs.readFileString(file.path) : null;
    if (current !== file.contents) {
      yield* fs.writeFileString(file.path, file.contents);
    }
    if (file.mode !== undefined && platform !== "win32") {
      yield* fs.chmod(file.path, file.mode);
    }
  }

  return descriptor.launcherPath;
});

export const buildSshChildEnvironment = Effect.fn("ssh/auth.buildSshChildEnvironment")(function* (
  input: SshChildEnvironmentOptions = {},
): Effect.fn.Return<
  NodeJS.ProcessEnv,
  PlatformError.PlatformError,
  FileSystem.FileSystem | Path.Path | Scope.Scope
> {
  const baseEnv = { ...input.baseEnv };
  if (!input.interactiveAuth) {
    return baseEnv;
  }

  const platform = yield* HostProcess.Platform;
  const hostDisplay = input.baseEnv
    ? input.baseEnv.DISPLAY
    : yield* Config.String("DISPLAY").pipe(
        Config.option,
        Effect.orElseSucceed(() => Option.none<string>()),
        Effect.map(Option.getOrUndefined),
      );
  const directory = input.askpassDirectory ?? (yield* getDefaultSshAskpassDirectory());
  const sshAskpass = yield* ensureSshAskpassHelpers({ directory });

  const expectedHosts = normalizeExpectedHosts(input.expectedHosts);
  return {
    ...baseEnv,
    SSH_ASKPASS: sshAskpass,
    SSH_ASKPASS_REQUIRE: "force",
    ...(input.authSecret === undefined ? {} : { T3_SSH_AUTH_SECRET: input.authSecret ?? "" }),
    ...(expectedHosts === undefined ? {} : { T3_SSH_AUTH_HOSTS: expectedHosts }),
    ...(platform === "win32" || baseEnv.DISPLAY || hostDisplay ? {} : { DISPLAY: "t3code" }),
  };
});

export function isSshAuthFailure(error: unknown): boolean {
  // ssh ends with 255 when it fails itself. Any other code comes from the remote command,
  // whose output can quote the sign-in failure of another program.
  if (error instanceof SshCommandError && error.exitCode !== null && error.exitCode !== 255) {
    return false;
  }
  const message = error instanceof Error ? error.message : String(error);
  const normalized = message.toLowerCase();
  return (
    /permission denied \((?:publickey|password|keyboard-interactive|hostbased|gssapi-keyex|gssapi-with-mic)[^)]*\)/u.test(
      normalized,
    ) ||
    /authentication failed/u.test(normalized) ||
    /too many authentication failures/u.test(normalized)
  );
}
