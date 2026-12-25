// @effect-diagnostics-next-line nodeBuiltinImport:off -- Runs the generated POSIX askpass script directly.
import * as NodeChildProcess from "node:child_process";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  buildSshAskpassHelperDescriptor,
  buildSshChildEnvironment,
  isSshAuthFailure,
} from "./auth.ts";
import { SshCommandError } from "./errors.ts";

describe("ssh auth", () => {
  it.effect("detects ssh auth failures from common permission denied messages", () =>
    Effect.sync(() => {
      assert.equal(
        isSshAuthFailure(
          new Error(
            "julius@100.65.180.100: Permission denied (publickey,password,keyboard-interactive).",
          ),
        ),
        true,
      );
      assert.equal(isSshAuthFailure(new Error("Permission denied (publickey).")), true);
      // Red Hat and Fedora name this one first when key sign-in is off.
      assert.equal(
        isSshAuthFailure(
          new Error("me@host: Permission denied (gssapi-keyex,gssapi-with-mic,password)."),
        ),
        true,
      );
      assert.equal(isSshAuthFailure(new Error("Connection timed out")), false);
      assert.equal(isSshAuthFailure(new Error("mkdir: Permission denied")), false);
    }),
  );

  it.effect("does not take a sign-in failure in the remote server's log for its own", () =>
    Effect.sync(() => {
      const failure = (exitCode: number) =>
        new SshCommandError({
          command: ["ssh"],
          exitCode,
          stderr: "",
          message:
            "Remote T3 server did not become ready on 127.0.0.1:3773.\ngit@github.com: Permission denied (publickey).",
        });
      // ssh reports its own failures as 255 and otherwise passes on the remote command's code.
      assert.equal(isSshAuthFailure(failure(1)), false);
      assert.equal(isSshAuthFailure(failure(255)), true);
    }),
  );

  it.effect("creates askpass env for cached password prompts", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ssh-askpass-test-" });
      const env = yield* buildSshChildEnvironment({
        authSecret: "super-secret",
        interactiveAuth: true,
        askpassDirectory: directory,
        baseEnv: {},
      });

      const askpassPath = path.join(directory, "ssh-askpass.sh");
      assert.equal(env.SSH_ASKPASS, askpassPath);
      assert.equal(env.SSH_ASKPASS_REQUIRE, "force");
      assert.equal(env.T3_SSH_AUTH_SECRET, "super-secret");
      assert.equal(env.DISPLAY, "t3code");
      assert.equal(yield* fs.exists(askpassPath), true);
      assert.include(yield* fs.readFileString(askpassPath), 'printf "%s\\n" "$T3_SSH_AUTH_SECRET"');
    }).pipe(
      Effect.provide(Layer.merge(NodeServices.layer, Layer.succeed(HostProcess.Platform, "linux"))),
      Effect.scoped,
    ),
  );

  it.effect("refuses askpass prompts for host keys, key passphrases, or other servers", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ssh-askpass-guard-" });
      const env = yield* buildSshChildEnvironment({
        authSecret: "super-secret",
        interactiveAuth: true,
        askpassDirectory: directory,
        expectedHosts: ["devbox", "10.0.0.5"],
        baseEnv: { PATH: process.env.PATH },
      });
      const askpass = env.SSH_ASKPASS!;
      const invoke = (prompt?: string, extraEnv?: NodeJS.ProcessEnv) =>
        NodeChildProcess.spawnSync(askpass, prompt === undefined ? [] : [prompt], {
          env: extraEnv ? { ...env, ...extraEnv } : env,
          encoding: "utf8",
        });

      for (const allowed of [
        "me@devbox's password: ",
        "me@10.0.0.5's password:",
        "(me@devbox) Password: ",
        "Password: ",
        "Password for me@freebsd.local:",
        "(me@devbox) Password for me@freebsd.local:",
      ]) {
        const result = invoke(allowed);
        assert.equal(result.status, 0, `expected allowed for ${allowed}: ${result.stderr}`);
        assert.equal(result.stdout, "super-secret\n");
      }

      for (const refused of [
        undefined,
        "",
        "Are you sure you want to continue connecting (yes/no/[fingerprint])? ",
        "The authenticity of host 'devbox' can't be established.\nme@devbox's password:",
        "Enter passphrase for key '/home/me/.ssh/id_ed25519': ",
        "me@bastion's password: ",
        "(me@bastion) Password: ",
        "(me@bastion) Password for me@devbox:",
        "(me@bastion) me@devbox's password: ",
        "(me@devbox) Verification code: ",
        "Please type 'yes', 'no' or the fingerprint: ",
        "Accept updated hostkeys? (yes/no): ",
        "Allow shared connection to devbox? ",
        "Enter PIN for ED25519-SK key /home/me/.ssh/id_ed25519_sk: ",
        "Enter PIN for 'smart card': ",
      ]) {
        const result = invoke(refused);
        assert.notEqual(result.status, 0, `expected refused for ${String(refused)}`);
        assert.equal(result.stdout, "");
      }

      for (const promptType of ["confirm", "none"]) {
        const result = invoke("Password: ", { SSH_ASKPASS_PROMPT: promptType });
        assert.notEqual(result.status, 0, `expected refused for SSH_ASKPASS_PROMPT=${promptType}`);
        assert.equal(result.stdout, "");
      }
    }).pipe(
      Effect.provide(Layer.merge(NodeServices.layer, Layer.succeed(HostProcess.Platform, "linux"))),
      Effect.scoped,
    ),
  );

  it.effect("builds a windows askpass launcher pair", () =>
    Effect.gen(function* () {
      const descriptor = yield* buildSshAskpassHelperDescriptor({
        directory: "C:\\temp\\t3code-ssh-askpass",
      }).pipe(
        Effect.provide(
          Layer.merge(NodeServices.layer, Layer.succeed(HostProcess.Platform, "win32")),
        ),
      );

      assert.equal(descriptor.launcherPath, "C:\\temp\\t3code-ssh-askpass\\ssh-askpass.cmd");
      assert.deepEqual(
        descriptor.files.map((file) => file.path.split("\\").at(-1)),
        ["ssh-askpass.cmd", "ssh-askpass.ps1"],
      );
    }),
  );
});
