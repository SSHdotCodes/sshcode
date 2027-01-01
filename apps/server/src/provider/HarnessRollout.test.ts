// @effect-diagnostics nodeBuiltinImport:off -- exercise actual NodeOS processes, symlinks and renames.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { it, expect, vi } from "vite-plus/test";
import * as DateTime from "effect/DateTime";
import {
  HarnessTimeoutError,
  HarnessUpdateDeferredError,
  installRelease,
  undoUpdate,
  lastUpdate,
  skipRelease,
  recoverUpdate,
} from "./HarnessRollout.ts";
import { verifyStartup } from "./HarnessHandshake.ts";
import type { ProviderInstallation } from "@t3tools/provider-core/server/maintenance";

vi.mock("node:fs/promises", async (original) => ({ ...(await original<typeof NodeFSP>()) }));

const versionOne = "2.0.0",
  versionTwo = "2.0.1";
const signal = () => AbortSignal.timeout(12000);
const chat = '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"one"}}';
function mockHarness(version: string, opened = chat) {
  return `#!/bin/sh
if [ "$1" = --version ];then echo ${version};exit;fi
if [ "$1" = wait ];then echo ready;read -r _;echo ${version};exit;fi
while read -r msg;do
case "$msg" in
 *'"initialize"'*) echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"userAgent":"test"}}';;
 *session/new*|*thread/start*) echo '${opened}';;
esac
done
`;
}
async function installed(
  test: (install: ProviderInstallation, restoreCount: () => number) => Promise<void>,
) {
  const dir = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "harness-update-")),
  );
  try {
    const entry = NodePath.join(dir, "tool");
    const old = NodePath.join(dir, "old");
    await NodeFSP.writeFile(old, mockHarness(versionOne), { mode: 0o700 });
    await NodeFSP.symlink("old", entry);
    let restores = 0;
    return await test(
      {
        key: "demo",
        root: NodePath.join(dir, "releases"),
        entry,
        stage: async (folder, to) => {
          const file = NodePath.join(folder, "tool");
          await NodeFSP.writeFile(file, mockHarness(to), { mode: 0o700 });
          return file;
        },
        check: async (file, version, abort) => {
          if (
            NodeChildProcess.execFileSync(file, ["--version"], { encoding: "utf8" }).trim() !==
            version
          )
            throw Error("version");
          await verifyStartup("devin", file, abort);
        },
        restorePreferences: async () => {
          restores++;
        },
      },
      () => restores,
    );
  } finally {
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
}
it.runIf(NodePath.sep === "/")("clears homes an earlier startup check left behind", async () => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "leftover-"));
  const [old, fresh, other] = ["sshcode-handshake-old", "sshcode-handshake-new", "other"].map(
    (name) => NodePath.join(root, name),
  ) as [string, string, string];
  vi.stubEnv("TMPDIR", root);
  try {
    for (const dir of [old, fresh, other]) await NodeFSP.mkdir(dir);
    await NodeFSP.writeFile(NodePath.join(old, "file"), "x");
    const hourAgo = DateTime.toEpochMillis(DateTime.nowUnsafe()) / 1000 - 3600;
    for (const dir of [old, other]) await NodeFSP.utimes(dir, hourAgo, hourAgo);
    await verifyStartup("devin", "/usr/bin/false", new AbortController().signal).catch(() => {});
    expect((await NodeFSP.readdir(root)).toSorted()).toEqual(["other", "sshcode-handshake-new"]);
  } finally {
    vi.unstubAllEnvs();
    await NodeFSP.rm(root, { recursive: true, force: true });
  }
});
const unexpected = async () => {
  throw new Error("cannot use in-place updater");
};
it.runIf(NodePath.sep === "/")(
  "leaves a session running, takes the new version at next launch, and can undo",
  async () => {
    await installed(async (inst, restored) => {
      const previous = await NodeFSP.stat(inst.entry);
      const child = NodeChildProcess.spawn(inst.entry, ["wait"]);
      const read = () =>
        new Promise<string>((resolve, reject) => {
          child.stdout.once("data", (line: Buffer) => resolve(line.toString().trim()));
          child.stdout.once("error", reject);
        });
      try {
        expect(await read()).toBe("ready");
        const receipt = await installRelease(inst, versionOne, versionTwo, unexpected, signal());
        expect(receipt.phase).toBe("updated");
        expect(await NodeFSP.readlink(NodePath.join(inst.root, receipt.id + ".previous"))).toBe(
          "old",
        );
        expect(receipt.backup).not.toBe(receipt.before);
        expect(restored()).toBe(1);
        expect((await NodeFSP.stat(inst.entry)).ino).not.toBe(previous.ino);
        expect(child.exitCode).toBeNull();
        const exit = new Promise<number | null>((resolve) => child.once("exit", resolve));
        const reply = read();
        child.stdin.end("\n");
        expect(await reply).toBe(versionOne);
        expect(await exit).toBe(0);
        await inst.check(inst.entry, versionTwo, signal());
        await expect(undoUpdate(inst, "0".repeat(32))).rejects.toThrow();
        expect((await undoUpdate(inst, receipt.id)).phase).toBe("undone");
        expect(await NodeFSP.readlink(inst.entry)).toBe("old");
        expect(restored()).toBe(2);
        expect(skipRelease(await lastUpdate(inst), versionTwo)).toBe(true);
        expect(skipRelease(await lastUpdate(inst), "2.0.2")).toBe(false);
        await expect(undoUpdate(inst, receipt.id)).rejects.toThrow();
      } finally {
        child.kill();
      }
    });
  },
);
for (const failure of ["handshake", "version", "preferences"]) {
  it.runIf(NodePath.sep === "/")(
    "verifies the previous install after failed " + failure,
    async () => {
      await installed(async (inst) => {
        const calls: string[] = [];
        const receipt = await installRelease(
          {
            ...inst,
            check: async (file, version, abort) => {
              calls.push(version);
              if (file === inst.entry && version === versionTwo) {
                if (failure === "handshake") return verifyStartup("devin", "/usr/bin/false", abort);
                if (failure === "version") return inst.check(file, "9.9.9", abort);
              }
              await inst.check(file, version, abort);
            },
            restorePreferences: async () => {
              if (failure === "preferences" && calls.length === 2) throw Error("changed");
            },
          },
          versionOne,
          versionTwo,
          unexpected,
          signal(),
        );
        expect(calls).toEqual([versionTwo, versionTwo, versionOne]);
        expect(receipt.phase).toBe("restored");
        await inst.check(inst.entry, versionOne, signal());
        expect(skipRelease(await lastUpdate(inst), versionTwo)).toBe(true);
      });
    },
  );
}
/** Answers the hello with `answer`, or ends with `printed` on its error output. */
const refusing = (answer: string | null, printed = "") =>
  `#!/bin/sh\n${answer === null ? "" : `read -r msg;echo '${answer}';cat >/dev/null;`}cat >&2 <<'END'\n${printed}\nEND\nexit 1\n`;
it.runIf(NodePath.sep === "/").each([
  {
    release: "speaks a newer protocol",
    kind: "devin",
    script: refusing('{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":2}}'),
    reason: "It speaks another version of the protocol than SSHCode.",
  },
  {
    release: "refuses the hello",
    kind: "@openai/codex",
    script: refusing('{"id":1,"error":{"code":-32600,"message":"clientInfo is too old"}}'),
    reason: "It refused to start: clientInfo is too old",
  },
  {
    release: "refuses the hello over Claude's protocol",
    kind: "@anthropic-ai/claude-code",
    script: refusing(
      '{"type":"control_response","response":{"request_id":"check","subtype":"error","error":"Unknown request"}}',
    ),
    reason: "It refused to start: Unknown request",
  },
  {
    release: "refuses the hello over Pi's protocol",
    kind: "@earendil-works/pi-coding-agent",
    script: refusing('{"type":"response","id":"check","command":"get_state","success":false}'),
    reason: "It speaks another version of the protocol than SSHCode.",
  },
  {
    release: "needs a newer Node",
    kind: "devin",
    script: refusing(
      null,
      `file:///x/cli.js:3\n\nError: This release needs Node.js 26.\n    at file:///x/cli.js:3:7\n\nNode.js v24.16.0`,
    ),
    reason: "It stopped while starting: Error: This release needs Node.js 26.",
  },
  {
    release: "ends without a word",
    kind: "devin",
    script: refusing(null),
    reason: "It stopped while starting.",
  },
] as const)(
  "a release that $release is refused at once, for good and in plain words",
  async ({ kind, script, reason }) => {
    await installed(async (inst) => {
      const receipt = await installRelease(
        {
          ...inst,
          stage: async (folder) => {
            const file = NodePath.join(folder, "tool");
            await NodeFSP.writeFile(file, script, { mode: 0o700 });
            return file;
          },
          check: async (file, _version, abort) => verifyStartup(kind, file, abort),
        },
        versionOne,
        versionTwo,
        unexpected,
        signal(),
      );
      expect(receipt).toMatchObject({ phase: "failed", reason });
      // Waiting can't help: it is not downloaded again each day.
      expect(receipt.retryFetch).toBeUndefined();
      await inst.check(inst.entry, versionOne, signal());
    });
  },
);
it.runIf(NodePath.sep === "/")(
  "recovers an interrupted activation and refuses to replace an external edit",
  async () => {
    await installed(async (inst) => {
      const broken: ProviderInstallation = {
        ...inst,
        check: async (file, version, abort) => {
          if (version === versionTwo) throw new Error("does not start");
          await inst.check(file, version, abort);
        },
      };
      const first = await installRelease(inst, versionOne, versionTwo, unexpected, signal());
      expect(first.phase).toBe("updated");
      const file = NodePath.join(inst.root, "demo.json");
      await NodeFSP.writeFile(file, JSON.stringify({ ...first, phase: "checking" }));
      expect((await recoverUpdate(broken))?.phase).toBe("restored");
      // The original link is back but power failed before the receipt was saved.
      await NodeFSP.writeFile(file, JSON.stringify({ ...first, phase: "checking" }));
      expect((await recoverUpdate(broken))?.phase).toBe("restored");
      const second = await installRelease(inst, versionOne, versionTwo, unexpected, signal());
      await NodeFSP.unlink(inst.entry);
      await NodeFSP.symlink("owner", inst.entry);
      await expect(undoUpdate(inst, second.id)).rejects.toThrow();
      expect(await NodeFSP.readlink(inst.entry)).toBe("owner");
    });
  },
);

it
  .runIf(NodePath.sep === "/")
  .each([
    "missing backup",
    "changed backup",
    "missing target",
    "empty target",
    "replaced target",
    "link loop",
    "not a directory",
  ])(
  "Undo with a damaged backup (%s) keeps the working version and allows the next update",
  async (damage) => {
    await installed(async (inst) => {
      const done = await installRelease(inst, versionOne, versionTwo, unexpected, signal());
      const backup = NodePath.join(inst.root, done.id + ".previous");
      const original = NodePath.join(NodePath.dirname(inst.entry), "old");
      if (damage === "missing backup") await NodeFSP.unlink(backup);
      if (damage === "changed backup") {
        await NodeFSP.unlink(backup);
        await NodeFSP.symlink("different", backup);
      }
      if (damage === "missing target") await NodeFSP.unlink(original);
      if (damage === "link loop" || damage === "not a directory") {
        await NodeFSP.unlink(original);
        await NodeFSP.symlink(damage === "link loop" ? "old" : "tool/missing", original);
      }
      if (damage === "empty target") await NodeFSP.truncate(original);
      if (damage === "replaced target") await NodeFSP.writeFile(original, mockHarness("1.0.0"));
      await expect(undoUpdate(inst, done.id)).rejects.toThrow();
      await inst.check(inst.entry, versionTwo, signal());
      expect(await lastUpdate(inst)).toBeUndefined();
      // A server that stopped just after recording Undo left the same broken backup.
      await NodeFSP.writeFile(
        NodePath.join(inst.root, "demo.json"),
        JSON.stringify({ ...done, phase: "checking", undo: true }),
      );
      expect(await recoverUpdate(inst)).toBeUndefined();
      await inst.check(inst.entry, versionTwo, signal());
      const next = await installRelease(inst, versionTwo, "2.0.2", unexpected, signal());
      expect(next.phase).toBe("updated");
      expect((await undoUpdate(inst, next.id)).phase).toBe("undone");
    });
  },
);

it.runIf(NodePath.sep === "/")("Undo can replace a launcher whose new target is gone", async () => {
  await installed(async (inst) => {
    const done = await installRelease(inst, versionOne, versionTwo, unexpected, signal());
    await NodeFSP.unlink(await NodeFSP.readlink(inst.entry));
    expect((await undoUpdate(inst, done.id)).phase).toBe("undone");
    await inst.check(inst.entry, versionOne, signal());
  });
});

it.runIf(NodePath.sep === "/").each([false, true])(
  "keeps a working launcher when Undo finds a missing dependency (restart: %s)",
  async (restart) => {
    await installed(async (inst) => {
      const old = await installRelease(inst, versionOne, versionTwo, unexpected, signal());
      const next = await installRelease(inst, versionTwo, "2.0.2", unexpected, signal());
      const selected = await NodeFSP.readlink(inst.entry);
      // The old launcher is intact, but a file it needs has gone.
      const broken: ProviderInstallation = {
        ...inst,
        check: async (file, version, abort) => {
          if (version === versionTwo) throw new Error("Missing dependency");
          await inst.check(file, version, abort);
        },
      };
      expect((await lastUpdate(inst))?.id).toBe(next.id);
      expect(selected).not.toContain(old.id);
      if (restart) {
        const stop = new AbortController();
        const cut = {
          ...inst,
          check: async () => {
            stop.abort();
            throw new Error("stopped");
          },
        };
        await expect(undoUpdate(cut, next.id, stop.signal)).rejects.toThrow("stopped");
        await expect(recoverUpdate(broken)).rejects.toThrow("Missing dependency");
      } else {
        await expect(undoUpdate(broken, next.id)).rejects.toThrow("Missing dependency");
      }
      expect(await NodeFSP.readlink(inst.entry)).toBe(selected);
      await inst.check(inst.entry, "2.0.2", signal());
      expect(await lastUpdate(inst)).toBeUndefined();
      const later = await installRelease(inst, "2.0.2", "2.0.3", unexpected, signal());
      expect(later.phase).toBe("updated");
    });
  },
);

it.runIf(NodePath.sep === "/").each(["Undo", "recovery"])(
  "%s never announces a launcher replaced during verification",
  async (action) => {
    await installed(async (inst) => {
      const done = await installRelease(inst, versionOne, versionTwo, unexpected, signal());
      const replacement = NodePath.join(NodePath.dirname(inst.entry), "external");
      await NodeFSP.writeFile(replacement, mockHarness("2.0.3"), { mode: 0o700 });
      const changed: ProviderInstallation = {
        ...inst,
        check: async (file, version, abort) => {
          await inst.check(file, version, abort);
          await NodeFSP.rename(replacement, inst.entry);
        },
      };
      if (action === "Undo") {
        await expect(undoUpdate(changed, done.id)).rejects.toThrow();
      } else {
        await NodeFSP.writeFile(
          NodePath.join(inst.root, "demo.json"),
          JSON.stringify({ ...done, phase: "checking" }),
        );
        await expect(recoverUpdate(changed)).rejects.toThrow();
      }
      await inst.check(inst.entry, "2.0.3", signal());
      expect(await recoverUpdate(inst)).toBeUndefined();
    });
  },
);

it.runIf(NodePath.sep === "/")(
  "a same-version reinstall by hand has no old Undo or verification record",
  async () => {
    await installed(async (inst) => {
      const done = await installRelease(inst, versionOne, versionTwo, unexpected, signal());
      await NodeFSP.unlink(inst.entry);
      await NodeFSP.writeFile(inst.entry, mockHarness(versionTwo), { mode: 0o700 });
      expect(await lastUpdate(inst)).toBeUndefined();
      await expect(undoUpdate(inst, done.id)).rejects.toThrow();
      await inst.check(inst.entry, versionTwo, signal());
    });
  },
);

it.runIf(NodePath.sep === "/")(
  "settles an update that could be neither kept nor put back once the program works again",
  async () => {
    await installed(async (inst) => {
      const old = await NodeFSP.readlink(inst.entry);
      // Too busy for the new version's check and then for the old one's.
      const busy: ProviderInstallation = {
        ...inst,
        check: async (file, version, abort) => {
          if (file === inst.entry) throw new HarnessTimeoutError();
          await inst.check(file, version, abort);
        },
      };
      const stuck = await installRelease(busy, versionOne, versionTwo, unexpected, signal());
      expect(stuck.phase).toBe("blocked");
      // Still too busy: it stays as it is.
      expect(await recoverUpdate(busy)).toEqual(stuck);
      const settled = await recoverUpdate(inst);
      expect(settled).toMatchObject({ phase: "failed", retryFetch: true, from: versionOne });
      expect(await NodeFSP.readlink(inst.entry)).toBe(old);
      const at = DateTime.makeUnsafe(settled!.at).epochMilliseconds;
      expect(skipRelease(settled, versionTwo, at + 30 * 60_000)).toBe(false);
      expect((await installRelease(inst, versionOne, versionTwo, unexpected, signal())).phase).toBe(
        "updated",
      );
    });
  },
);

for (const phase of ["checking", "blocked"] as const) {
  it.runIf(NodePath.sep === "/")(
    `forgets a ${phase} update once somebody installed the program anew`,
    async () => {
      await installed(async (inst) => {
        const done = await installRelease(inst, versionOne, versionTwo, unexpected, signal());
        const record = NodePath.join(inst.root, "demo.json");
        await NodeFSP.writeFile(record, JSON.stringify({ ...done, phase }));
        const own = NodePath.join(NodePath.dirname(inst.entry), "own");
        await NodeFSP.writeFile(own, mockHarness("2.0.2"), { mode: 0o700 });
        await NodeFSP.unlink(inst.entry);
        await NodeFSP.symlink("own", inst.entry);
        expect(await recoverUpdate(inst)).toBeUndefined();
        expect(await lastUpdate(inst)).toBeUndefined();
        expect(await NodeFSP.readlink(inst.entry)).toBe("own");
        const next = await installRelease(inst, "2.0.2", "2.0.3", unexpected, signal());
        expect(next.phase).toBe("updated");
      });
    },
  );
}

it.runIf(NodePath.sep === "/")(
  "holds nothing against a release that was cut off before its switch, or by a full disk",
  async () => {
    await installed(async (inst) => {
      // A regular file, so its kept copy is the same file and can stand in for the one never replaced.
      await NodeFSP.rename(NodePath.join(NodePath.dirname(inst.entry), "old"), inst.entry);
      const done = await installRelease(inst, versionOne, versionTwo, unexpected, signal());
      const kept = NodePath.join(inst.root, done.id + ".previous");
      const again = NodePath.join(inst.root, "again");
      await NodeFSP.link(kept, again);
      await NodeFSP.rename(again, inst.entry);
      const record = NodePath.join(inst.root, "demo.json");
      await NodeFSP.writeFile(record, JSON.stringify({ ...done, phase: "checking" }));
      const cut = await recoverUpdate(inst);
      expect(cut?.phase).toBe("failed");
      expect(skipRelease(cut, versionTwo, DateTime.toEpochMillis(DateTime.nowUnsafe()))).toBe(true);
      const at = DateTime.makeUnsafe(cut!.at).epochMilliseconds;
      expect(skipRelease(cut, versionTwo, at + 30 * 60_000)).toBe(false);

      // The release is on and works, but its last note no longer fits.
      const full: ProviderInstallation = {
        ...inst,
        restorePreferences: async () => {
          await NodeFSP.chmod(inst.root, 0o500);
        },
      };
      try {
        await expect(
          installRelease(full, versionOne, versionTwo, unexpected, signal()),
        ).rejects.toThrow();
      } finally {
        await NodeFSP.chmod(inst.root, 0o700);
      }
      await inst.check(inst.entry, versionTwo, signal());
      expect((await recoverUpdate(inst))?.phase).toBe("updated");
    });
  },
);

it.runIf(NodePath.sep === "/").each(["before", "after", "recovery"])(
  "a full disk during the %s check does not reject that release for good",
  async (step) => {
    await installed(async (inst) => {
      const full: ProviderInstallation = {
        ...inst,
        check: async (file, version, abort) => {
          if (version === versionTwo && (file === inst.entry) === (step !== "before"))
            throw Object.assign(new Error("ENOSPC creating probe folder"), { code: "ENOSPC" });
          return inst.check(file, version, abort);
        },
      };
      const receipt = await installRelease(
        step === "recovery" ? inst : full,
        versionOne,
        versionTwo,
        unexpected,
        signal(),
      );
      if (step === "recovery") {
        await NodeFSP.writeFile(
          NodePath.join(inst.root, "demo.json"),
          JSON.stringify({ ...receipt, phase: "checking" }),
        );
        await recoverUpdate(full);
      }
      await inst.check(inst.entry, versionOne, signal());
      const failed = (await lastUpdate(inst))!;
      const at = DateTime.makeUnsafe(failed.at).epochMilliseconds;
      expect(skipRelease(failed, versionTwo, at + 30 * 60_000)).toBe(false);
      expect(failed.reason).toContain("disk");
      expect((await installRelease(inst, versionOne, versionTwo, unexpected, signal())).phase).toBe(
        "updated",
      );
    });
  },
);

it.runIf(NodePath.sep === "/")(
  "a full disk that prevents both the switch and the failure record leaves proof nothing switched",
  async () => {
    await installed(async (inst) => {
      const rename = NodeFSP.rename;
      let full = false;
      using _rename = vi.spyOn(NodeFSP, "rename").mockImplementation(async (from, to) => {
        if (to === inst.entry) full = true;
        if (full) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
        return rename(from, to);
      });
      await expect(
        installRelease(inst, versionOne, versionTwo, unexpected, signal()),
      ).rejects.toThrow("disk full");
      full = false;
      expect((await lastUpdate(inst))?.phase).toBe("checking");
      await inst.check(inst.entry, versionOne, signal());
      expect(await recoverUpdate(inst)).toMatchObject({ phase: "failed", retryFetch: true });
    });
  },
);

it.runIf(NodePath.sep === "/").each(["link", "regular file", "cut during recovery"])(
  "retries a direct update when a full disk loses the post-switch check (%s)",
  async (scenario) => {
    await installed(async (inst) => {
      const { stage: _stage, ...direct } = inst;
      if (scenario !== "link")
        await NodeFSP.rename(NodePath.join(NodePath.dirname(inst.entry), "old"), inst.entry);
      const switchVersion = async () => {
        const next = NodePath.join(inst.root, "candidate");
        await NodeFSP.writeFile(next, mockHarness(versionTwo), { mode: 0o700 });
        await NodeFSP.rename(next, inst.entry);
      };
      const full = Object.assign(new Error("disk full"), { code: "ENOSPC" });
      {
        // The check and both attempts to save its result run out of space.
        using rename = vi.spyOn(NodeFSP, "rename");
        const failCheck = async () => {
          rename.mockRejectedValue(full);
          throw full;
        };
        await expect(
          installRelease(
            { ...direct, check: failCheck },
            versionOne,
            versionTwo,
            switchVersion,
            signal(),
          ),
        ).rejects.toThrow("disk full");
      }
      expect(await lastUpdate(direct)).toMatchObject({ phase: "checking", after: "" });
      await inst.check(inst.entry, versionTwo, signal());
      if (scenario === "cut during recovery")
        await expect(
          recoverUpdate({
            ...direct,
            check: async () => {
              throw full;
            },
          }),
        ).rejects.toThrow("disk full");
      const recovered = await recoverUpdate(direct);
      await inst.check(inst.entry, versionOne, signal());
      expect(recovered).toMatchObject({ phase: "failed", retryFetch: true });
      const at = DateTime.makeUnsafe(recovered!.at).epochMilliseconds;
      expect(skipRelease(recovered, versionTwo, at)).toBe(true);
      expect(skipRelease(await recoverUpdate(direct), versionTwo, at + 30 * 60_000)).toBe(false);
      const done = await installRelease(direct, versionOne, versionTwo, switchVersion, signal());
      expect(done.phase).toBe("updated");
    });
  },
);

it.runIf(NodePath.sep === "/").each([false, true])(
  "retries a release if its startup check times out during recovery (interrupted restore: %s)",
  async (interrupt) => {
    await installed(async (inst) => {
      const done = await installRelease(inst, versionOne, versionTwo, unexpected, signal());
      const record = NodePath.join(inst.root, "demo.json");
      await NodeFSP.writeFile(record, JSON.stringify({ ...done, phase: "checking" }));
      const stop = new AbortController();
      const recovering = recoverUpdate(
        {
          ...inst,
          check: async (file, version, abort) => {
            if (version === versionTwo) throw new HarnessTimeoutError();
            if (interrupt) stop.abort();
            abort.throwIfAborted();
            await inst.check(file, version, abort);
          },
        },
        stop.signal,
      );
      if (interrupt) await expect(recovering).rejects.toThrow();
      const slow = await (interrupt ? recoverUpdate(inst) : recovering);
      await inst.check(inst.entry, versionOne, signal());
      const at = DateTime.makeUnsafe(slow!.at).epochMilliseconds;
      expect(skipRelease(slow, versionTwo, at)).toBe(true);
      expect(skipRelease(await lastUpdate(inst), versionTwo, at + 30 * 60_000)).toBe(false);
    });
  },
);

it.runIf(NodePath.sep === "/")(
  "keeps a verified release and its backup if recovery cannot save its result",
  async () => {
    await installed(async (inst) => {
      const done = await installRelease(inst, versionOne, versionTwo, unexpected, signal());
      const record = NodePath.join(inst.root, "demo.json");
      await NodeFSP.writeFile(record, JSON.stringify({ ...done, phase: "checking" }));
      const before = (await NodeFSP.readdir(inst.root)).toSorted();
      const full = Object.assign(new Error("disk full"), { code: "ENOSPC" });
      using _rename = vi.spyOn(NodeFSP, "rename").mockRejectedValueOnce(full);
      await expect(recoverUpdate(inst)).rejects.toThrow("disk full");
      expect((await lastUpdate(inst))?.phase).toBe("checking");
      expect((await NodeFSP.readdir(inst.root)).toSorted()).toEqual(before);
      await inst.check(inst.entry, versionTwo, signal());
      expect((await recoverUpdate(inst))?.phase).toBe("updated");
      expect((await undoUpdate(inst, done.id)).phase).toBe("undone");
    });
  },
);

it.runIf(NodePath.sep === "/")(
  "a server stopped while a release is fetched ends it without a trace, and starts it again",
  async () => {
    await installed(async (inst) => {
      const stop = new AbortController();
      const began = Promise.withResolvers<string>();
      const endless: ProviderInstallation = {
        ...inst,
        stage: async (folder, _to, abort) => {
          await NodeFSP.writeFile(NodePath.join(folder, "half"), "x");
          began.resolve(folder);
          return await new Promise<string>((_resolve, reject) =>
            abort.addEventListener("abort", () => reject(new Error("python3 was stopped"))),
          );
        },
      };
      const install = installRelease(
        endless,
        versionOne,
        versionTwo,
        unexpected,
        signal(),
        stop.signal,
      );
      await began.promise;
      stop.abort();
      await expect(install).rejects.toBeInstanceOf(HarnessUpdateDeferredError);
      expect(await lastUpdate(inst)).toBeUndefined();
      expect(await NodeFSP.readdir(inst.root)).toEqual([]);
      expect(await NodeFSP.readlink(inst.entry)).toBe("old");
      const again = await installRelease(inst, versionOne, versionTwo, unexpected, signal());
      expect(again.phase).toBe("updated");
    });
  },
);

it.runIf(NodePath.sep === "/")(
  "a server stopped while a release that was switched on is checked keeps it, once its check passes",
  async () => {
    await installed(async (inst) => {
      const stop = new AbortController();
      const cut = (version: string): ProviderInstallation => ({
        ...inst,
        check: async (file, checked, abort) => {
          if (file !== inst.entry || checked !== version) return inst.check(file, checked, abort);
          stop.abort();
          abort.throwIfAborted();
        },
      });
      await expect(
        installRelease(cut(versionTwo), versionOne, versionTwo, unexpected, signal(), stop.signal),
      ).rejects.toBeInstanceOf(HarnessUpdateDeferredError);
      expect((await lastUpdate(inst))?.phase).toBe("checking");
      // A second stop during the next start's check changes nothing either.
      await expect(recoverUpdate(cut(versionTwo), stop.signal)).rejects.toThrow();
      const kept = await recoverUpdate(inst);
      expect(kept).toMatchObject({ phase: "updated", from: versionOne, to: versionTwo });
      await inst.check(inst.entry, versionTwo, signal());

      // An Undo that was cut stays an Undo.
      await expect(undoUpdate(cut(versionOne), kept!.id, stop.signal)).rejects.toThrow();
      expect((await recoverUpdate(inst))?.phase).toBe("undone");
      await inst.check(inst.entry, versionOne, signal());
      expect(skipRelease(await lastUpdate(inst), versionTwo)).toBe(true);
    });
  },
);

it.runIf(NodePath.sep === "/")(
  "a server stopped during a non-staged download keeps the backup so recovery retries the release",
  async () => {
    await installed(async (inst) => {
      const { stage: _stage, ...direct } = inst;
      const stop = new AbortController();
      await expect(
        installRelease(
          direct,
          versionOne,
          versionTwo,
          async () => {
            stop.abort();
            throw new Error("download aborted");
          },
          signal(),
          stop.signal,
        ),
      ).rejects.toBeInstanceOf(HarnessUpdateDeferredError);
      const recovered = await recoverUpdate(direct);
      expect(recovered).toMatchObject({ phase: "failed", retryFetch: true });
      const at = DateTime.makeUnsafe(recovered!.at).epochMilliseconds;
      expect(skipRelease(recovered, versionTwo, at + 30 * 60_000)).toBe(false);
    });
  },
);

it.runIf(NodePath.sep === "/")("keeps a regular launcher's inode intact for undo", async () => {
  await installed(async (inst) => {
    await NodeFSP.unlink(inst.entry);
    await NodeFSP.writeFile(inst.entry, mockHarness(versionOne), { mode: 0o700 });
    const old = await NodeFSP.stat(inst.entry);
    const result = await installRelease(inst, versionOne, versionTwo, unexpected, signal());
    expect(result.phase).toBe("updated");
    expect(result.backup).toBe(result.before);
    await undoUpdate(inst, result.id);
    expect((await NodeFSP.lstat(inst.entry)).ino).toBe(old.ino);
  });
});

it.runIf(NodePath.sep === "/")(
  "does not reinstall an undone version when a later download fails and is withdrawn",
  async () => {
    await installed(async (inst) => {
      const done = await installRelease(inst, versionOne, versionTwo, unexpected, signal());
      await undoUpdate(inst, done.id);
      for (const version of ["2.0.2", "2.0.3"]) {
        const offline = {
          ...inst,
          stage: async () => {
            throw new Error("offline");
          },
        };
        const failed = await installRelease(offline, versionOne, version, unexpected, signal());
        const later = DateTime.makeUnsafe(failed.at).epochMilliseconds + 2 * 86_400_000;
        const record = await lastUpdate(inst);
        expect(skipRelease(record, versionTwo, later)).toBe(true);
        expect(skipRelease(record, version, later)).toBe(false);
        expect(skipRelease(record, "2.0.4", later)).toBe(false);
      }
      const manual = await installRelease(inst, versionOne, versionTwo, unexpected, signal());
      expect(manual.phase).toBe("updated");
    });
  },
);

it.runIf(NodePath.sep === "/")(
  "retries a failed download after half an hour, then once a day, never in the same pass",
  async () => {
    await installed(async (inst) => {
      const download = {
        ...inst,
        stage: async () => {
          throw new Error("network offline");
        },
      };
      const first = await installRelease(download, versionOne, versionTwo, unexpected, signal());
      expect(first.phase).toBe("failed");
      const at = DateTime.makeUnsafe(first.at).epochMilliseconds;
      expect(skipRelease(first, versionTwo, at)).toBe(true);
      expect(skipRelease(first, versionTwo, at + 30 * 60_000)).toBe(false);
      // A clock correction must not turn a brief retry into days without an update.
      expect(skipRelease(first, versionTwo, at - 2 * 86_400_000)).toBe(false);
      const second = await installRelease(download, versionOne, versionTwo, unexpected, signal());
      expect(skipRelease(second, versionTwo, at + 60 * 60_000)).toBe(true);
      expect(skipRelease(second, versionTwo, at + 25 * 60 * 60_000)).toBe(false);
      await installRelease(download, versionOne, versionTwo, unexpected, signal());
      const third = await lastUpdate(download);
      expect(skipRelease(third, versionTwo, at + 60 * 60_000)).toBe(true);
      expect(skipRelease(third, versionTwo, at + 25 * 60 * 60_000)).toBe(false);
      // The next release doesn't wait for that.
      expect(skipRelease(third, "2.0.2", at)).toBe(false);
      await inst.check(inst.entry, versionOne, signal());
    });
  },
);

it.runIf(NodePath.sep === "/")(
  "tries a release again that only ran out of time, and not one that failed its check",
  async () => {
    await installed(async (inst) => {
      const old = await NodeFSP.readlink(inst.entry);
      // Runs, but gives no answer before the time is over.
      const silent: ProviderInstallation = {
        ...inst,
        stage: async (folder) => {
          const file = NodePath.join(folder, "tool");
          await NodeFSP.writeFile(file, "#!/bin/sh\nread -r _\nexec sleep 60\n", { mode: 0o700 });
          return file;
        },
        check: (file, _version, abort) =>
          verifyStartup("devin", file, AbortSignal.any([abort, AbortSignal.timeout(300)])),
      };
      const slow = await installRelease(silent, versionOne, versionTwo, unexpected, signal());
      expect(slow.phase).toBe("failed");
      expect(slow.reason).toContain("took too long");
      const at = DateTime.makeUnsafe(slow.at).epochMilliseconds;
      expect(skipRelease(slow, versionTwo, at + 30 * 60_000)).toBe(false);
      expect(await NodeFSP.readlink(inst.entry)).toBe(old);

      const broken: ProviderInstallation = {
        ...inst,
        check: () => verifyStartup("devin", "/usr/bin/false", signal()),
      };
      const refused = await installRelease(broken, versionOne, versionTwo, unexpected, signal());
      expect(refused.phase).toBe("failed");
      expect(skipRelease(refused, versionTwo, at + 25 * 60 * 60_000)).toBe(true);
    });
  },
);

it.runIf(NodePath.sep === "/")(
  "retries a release whose post-swap check ran out of time after restoring the previous build",
  async () => {
    await installed(async (inst) => {
      const old = await NodeFSP.readlink(inst.entry);
      const slowAfterSwap: ProviderInstallation = {
        ...inst,
        check: async (file, version, abort) => {
          if (file === inst.entry && version === versionTwo) {
            throw new HarnessTimeoutError();
          }
          return inst.check(file, version, abort);
        },
      };
      const first = await installRelease(
        slowAfterSwap,
        versionOne,
        versionTwo,
        unexpected,
        signal(),
      );
      expect(first).toMatchObject({ phase: "failed", retryFetch: true });
      expect(first.reason).toContain("took too long");
      expect(await NodeFSP.readlink(inst.entry)).toBe(old);
      const at = DateTime.makeUnsafe(first.at).epochMilliseconds;
      expect(skipRelease(first, versionTwo, at)).toBe(true);
      expect(skipRelease(first, versionTwo, at + 30 * 60_000)).toBe(false);
      // A second timeout backs off to once a day.
      const second = await installRelease(
        slowAfterSwap,
        versionOne,
        versionTwo,
        unexpected,
        signal(),
      );
      expect(second).toMatchObject({ phase: "failed", retryFetch: true, again: true });
      expect(skipRelease(second, versionTwo, at + 60 * 60_000)).toBe(true);
      expect(skipRelease(second, versionTwo, at + 25 * 60 * 60_000)).toBe(false);
    });
  },
);

it.runIf(NodePath.sep === "/").each([
  ["devin", { error: { code: -32603, message: "Cannot find module ./auth.js" } }],
  ["@openai/codex", { error: { code: -32000, message: "Failed to open credentials database" } }],
  ["devin", { result: { sessionId: "" } }],
  ["@openai/codex", { result: { thread: {} } }],
  ["@openai/codex", { error: { code: -32000, message: "Could not load database" } }],
] as const)("keeps the working %s when opening a chat returns %j", async (tool, answer) => {
  await installed(async (inst) => {
    const update: ProviderInstallation = {
      ...inst,
      stage: async (folder, to) => {
        const file = NodePath.join(folder, "tool");
        await NodeFSP.writeFile(file, mockHarness(to, JSON.stringify({ id: 2, ...answer })), {
          mode: 0o700,
        });
        return file;
      },
      check: async (file, _version, abort) => verifyStartup(tool, file, abort),
    };
    const failed = await installRelease(update, versionOne, versionTwo, unexpected, signal());
    expect(failed.phase).toBe("failed");
    expect(failed.reason).toContain("open a chat");
    await inst.check(inst.entry, versionOne, signal());
  });
});

it.runIf(NodePath.sep === "/")(
  "accepts an opened Codex thread or an explicit request to sign in",
  async () => {
    await installed(async (inst) => {
      const file = NodePath.join(NodePath.dirname(inst.entry), "codex-test");
      for (const answer of [
        { result: { thread: { id: "new" } } },
        { error: { code: -32000, message: "Please sign in" } },
        { error: { code: -32000, message: "Authentication required" } },
        { error: { code: -32000, message: "Missing API key" } },
      ]) {
        await NodeFSP.writeFile(
          file,
          mockHarness(versionTwo, JSON.stringify({ id: 2, ...answer })),
          { mode: 0o700 },
        );
        await verifyStartup("@openai/codex", file, signal());
      }
    });
  },
);

it.runIf(NodePath.sep === "/")(
  "refuses a release that starts but can't open a chat, and takes one that only needs a sign-in",
  async () => {
    await installed(async (inst) => {
      const answers = (error: object): ProviderInstallation => ({
        ...inst,
        stage: async (folder, to) => {
          const file = NodePath.join(folder, "tool");
          const opened = JSON.stringify({ jsonrpc: "2.0", id: 2, error });
          await NodeFSP.writeFile(file, mockHarness(to, opened), { mode: 0o700 });
          return file;
        },
      });
      const old = await NodeFSP.readlink(inst.entry);
      // What MiniMax answers when its database module is missing.
      const half = answers({
        code: -32603,
        message: "Internal error",
        data: { details: "Could not locate the bindings file." },
      });
      const refused = await installRelease(half, versionOne, versionTwo, unexpected, signal());
      expect(refused.phase).toBe("failed");
      expect(refused.reason).toBe("It can't open a chat: Could not locate the bindings file.");
      expect(await NodeFSP.readlink(inst.entry)).toBe(old);

      for (const [index, error] of [
        { code: -32000, message: "log in to Muse before opening a session" },
        { code: -32603, message: "Internal error", data: "Please sign in first" },
      ].entries()) {
        const next = "2.0." + (index + 2);
        const from = index === 0 ? versionOne : "2.0.2";
        const done = await installRelease(answers(error), from, next, unexpected, signal());
        expect(done.phase).toBe("updated");
      }
    });
  },
);

it.runIf(NodePath.sep === "/")(
  "records why a refused release kept the current version",
  async () => {
    await installed(async (inst) => {
      const cause =
        "SSHCode's steering patch doesn't fit this release yet (packages/acp-server/src/session.ts changed).";
      const refused: ProviderInstallation = {
        ...inst,
        sourceChecks: () => [],
        stage: async () => {
          throw new Error(cause + "\n" + "x".repeat(400));
        },
      };
      const old = await NodeFSP.readlink(inst.entry);
      const failed = await installRelease(refused, versionOne, versionTwo, unexpected, signal());
      expect(failed.phase).toBe("failed");
      expect(failed.reason?.startsWith(cause + " xxx")).toBe(true);
      expect(failed.reason?.length).toBe(240);
      // The saved record still reads back, so the reason survives a restart.
      expect((await lastUpdate(refused))?.reason).toBe(failed.reason);
      expect(await NodeFSP.readlink(inst.entry)).toBe(old);
    });
  },
);

it.runIf(NodePath.sep === "/")(
  "keeps the selected version until identity checks pass, then saves only the verified checks",
  async () => {
    await installed(async (inst) => {
      let trusted = false,
        launches = 0;
      const guarded: ProviderInstallation = {
        ...inst,
        sourceChecks: () => (trusted ? ["provenance", "team"] : []),
        check: async (...args) => {
          launches++;
          return inst.check(...args);
        },
      };
      const old = await NodeFSP.readlink(inst.entry);
      const failed = await installRelease(guarded, versionOne, versionTwo, unexpected, signal());
      expect(failed).toMatchObject({ phase: "failed", sourceRefused: true });
      expect((await lastUpdate(guarded))?.sourceRefused).toBe(true);
      expect(await NodeFSP.readlink(inst.entry)).toBe(old);
      expect(launches).toBe(0);
      trusted = true;
      const ok = await installRelease(guarded, versionOne, versionTwo, unexpected, signal());
      expect(launches).toBe(2);
      expect(ok.phase).toBe("updated");
      expect((await lastUpdate(guarded))?.sourceChecks).toEqual(["provenance", "team"]);
      await undoUpdate(guarded, ok.id);
      expect(await NodeFSP.readlink(inst.entry)).toBe(old);
    });
  },
);

it.runIf(NodePath.sep === "/")(
  "defers a busy stage without writing a failure record or blocking the next retry",
  async () => {
    await installed(async (inst) => {
      const busy: ProviderInstallation = {
        ...inst,
        sourceChecks: () => [],
        stage: async () => {
          throw new HarnessUpdateDeferredError("Another update is running on Tower.");
        },
      };
      const old = await NodeFSP.readlink(inst.entry);
      await expect(
        installRelease(busy, versionOne, versionTwo, unexpected, signal()),
      ).rejects.toBeInstanceOf(HarnessUpdateDeferredError);
      expect(await lastUpdate(busy)).toBeUndefined();
      expect(await NodeFSP.readlink(inst.entry)).toBe(old);
      // Staging slot was cleaned up.
      expect(await NodeFSP.readdir(inst.root)).toEqual([]);
    });
  },
);
