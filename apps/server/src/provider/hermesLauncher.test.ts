// @effect-diagnostics nodeBuiltinImport:off - a fake Hermes release in temp folders, run by the real shell.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { ProviderDriverKind } from "@t3tools/contracts";
import { useTempDirs } from "@t3tools/shared/testing/tempDirs";
import { describe, expect, it } from "vite-plus/test";
import { verifyStartup } from "./HarnessHandshake.ts";
import { hermesLauncher } from "./hermesLauncher.ts";
import {
  identifyInstalledHarness,
  maintenanceForInstalled,
  refreshInstalledHermes,
} from "./InstalledHarness.ts";

const makeTempDir = useTempDirs();
const execFile = NodeUtil.promisify(NodeChildProcess.execFile);
const KEY = "36ed38eb8450e2e9";
const posix = NodePath.sep === "/";
const shells = ["/bin/sh", "/bin/dash"].filter((shell) => NodeFS.existsSync(shell));

/** Like Hermes 1.0.8: refuses a home without its record, then opens a chat over ACP. */
const FAKE_HERMES = `#!/bin/sh
home=\${HERMES_HOME:-$HOME/.hermes}
case $home in */profiles/*) home=\${home%/profiles/*} ;; esac
if [ ! -f "$home/installs/${KEY}/facts.json" ]; then
  echo "no dependency environment is committed for this install" >&2
  exit 1
fi
if [ "$1" = acp ]; then
  read -r _
  [ -f "$HERMES_RUNTIME_DIR/facts.json" ] || exit 1
  echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}'
  read -r _
  echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"one"}}'
  exit
fi
echo "$HERMES_RUNTIME_DIR|$1|$2"
`;

/** A release as Hermes's installer leaves it, below `folder`. */
function release(folder: string) {
  const own = NodePath.join(folder, "home/.hermes");
  const record = NodePath.join(own, "installs", KEY);
  const program = NodePath.join(own, "hermes-agent/.hermes/bin/hermes");
  for (const dir of [record, NodePath.join(own, "tools"), NodePath.dirname(program)])
    NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
  NodeFS.writeFileSync(NodePath.join(record, "facts.json"), "{}");
  NodeFS.writeFileSync(NodePath.join(own, "tools/facts.json"), "{}");
  NodeFS.writeFileSync(program, FAKE_HERMES, { mode: 0o755 });
  return { own, record, program };
}
/** The release and the launcher today's SSHCode writes for it, in a folder with spaces. */
function installed() {
  const root = NodeFS.realpathSync(makeTempDir("hermes launcher "));
  const made = release(NodePath.join(root, "a release"));
  const launcher = NodePath.join(root, "a release/launch");
  NodeFS.writeFileSync(launcher, hermesLauncher(made.program), { mode: 0o700 });
  return { root, ...made, launcher };
}
const macEarlier = (program: string) => `#!/bin/sh\nexec "${program}"  "$@"\n`;

describe.runIf(posix).each(shells)("Hermes's launcher in %s", (shell) => {
  const start = (launcher: string, env: Record<string, string>) =>
    execFile(shell, [launcher, "one two", "three"], {
      env: { PATH: "/usr/bin:/bin", ...env },
    }).then((result) => result.stdout.trim());

  it("starts in a home that does not exist yet, and links only this release's record", async () => {
    const { root, own, record, launcher } = installed();
    const answer = NodePath.join(own, "tools") + "|one two|three";
    const home = NodePath.join(root, "new homes/one");
    expect(await start(launcher, { HOME: root, HERMES_HOME: home })).toBe(answer);
    expect(NodeFS.readlinkSync(NodePath.join(home, "installs", KEY))).toBe(record);
    // Again, and in the default home.
    expect(await start(launcher, { HOME: root, HERMES_HOME: home + "/" })).toBe(answer);
    expect(await start(launcher, { HOME: root })).toBe(answer);
    expect(NodeFS.readlinkSync(NodePath.join(root, ".hermes/installs", KEY))).toBe(record);
    // A profile's record belongs to its home, and the release's own home needs no link.
    const profile = NodePath.join(root, "work/profiles/coder");
    expect(await start(launcher, { HOME: root, HERMES_HOME: profile })).toBe(answer);
    expect(NodeFS.readdirSync(NodePath.join(root, "work"))).toEqual(["installs"]);
    expect(await start(launcher, { HOME: root, HERMES_HOME: own })).toBe(answer);
    expect(NodeFS.readdirSync(NodePath.join(own, "installs"))).toEqual([KEY]);
    expect(NodeFS.readdirSync(record)).toEqual(["facts.json"]);
  });

  it("replaces a link whose folder is gone, never a folder, a file or a working link", async () => {
    const { root, record, launcher } = installed();
    const home = NodePath.join(root, "home");
    const installs = NodePath.join(home, "installs");
    const link = NodePath.join(installs, KEY);
    const env = { HOME: root, HERMES_HOME: home };
    NodeFS.mkdirSync(NodePath.join(installs, "0ec430fb771cfb9f"), { recursive: true });
    NodeFS.symlinkSync(NodePath.join(root, "gone"), link);
    await start(launcher, env);
    expect(NodeFS.readlinkSync(link)).toBe(record);
    expect(NodeFS.readdirSync(installs).toSorted()).toEqual(["0ec430fb771cfb9f", KEY]);

    const other = NodePath.join(root, "other");
    NodeFS.mkdirSync(other);
    NodeFS.writeFileSync(NodePath.join(other, "facts.json"), "other");
    NodeFS.unlinkSync(link);
    NodeFS.symlinkSync(other, link);
    await start(launcher, env);
    expect(NodeFS.readlinkSync(link)).toBe(other);

    NodeFS.unlinkSync(link);
    NodeFS.mkdirSync(link);
    NodeFS.writeFileSync(NodePath.join(link, "facts.json"), "own");
    await start(launcher, env);
    expect(NodeFS.readFileSync(NodePath.join(link, "facts.json"), "utf8")).toBe("own");

    NodeFS.rmSync(link, { recursive: true });
    NodeFS.writeFileSync(link, "a file");
    await expect(start(launcher, env)).rejects.toThrow("no dependency environment");
    expect(NodeFS.readFileSync(link, "utf8")).toBe("a file");
  });

  it.each(["missing", "dangling"])("lets many starts at once use a %s link", async (before) => {
    const { root, own, record, launcher } = installed();
    for (const round of [1, 2, 3]) {
      const home = NodePath.join(root, "home-" + round);
      const installs = NodePath.join(home, "installs");
      if (before === "dangling") {
        NodeFS.mkdirSync(installs, { recursive: true });
        NodeFS.symlinkSync(NodePath.join(root, "gone"), NodePath.join(installs, KEY));
      }
      const answers = await Promise.all(
        Array.from({ length: 12 }, () => start(launcher, { HOME: root, HERMES_HOME: home })),
      );
      expect(new Set(answers)).toEqual(new Set([NodePath.join(own, "tools") + "|one two|three"]));
      expect(NodeFS.readdirSync(installs)).toEqual([KEY]);
      expect(NodeFS.readlinkSync(NodePath.join(installs, KEY))).toBe(record);
    }
    // No start put its link inside the release.
    expect(NodeFS.readdirSync(record)).toEqual(["facts.json"]);
  });

  it("still starts Hermes when it cannot link, or the release keeps no record", async () => {
    const { root, own, record, program, launcher } = installed();
    NodeFS.writeFileSync(program, "#!/bin/sh\necho started\n", { mode: 0o755 });
    const file = NodePath.join(root, "file");
    NodeFS.writeFileSync(file, "x");
    expect(await start(launcher, { HOME: root, HERMES_HOME: file })).toBe("started");
    expect(await start(launcher, { HOME: root, PATH: "/nowhere" })).toBe("started");
    NodeFS.rmSync(record, { recursive: true });
    NodeFS.rmSync(NodePath.join(own, "tools"), { recursive: true });
    const home = NodePath.join(root, "older");
    expect(await start(launcher, { HOME: root, HERMES_HOME: home })).toBe("started");
    expect(NodeFS.existsSync(home)).toBe(false);
  });
});

it("refuses a path the shell would read as more than a path", () => {
  for (const path of ["relative", '/a"b', "/a$b", "/a`b", "/a\\b", "/a\nb"])
    expect(() => hermesLauncher(path)).toThrow("Invalid path");
});

describe.runIf(posix)("a Hermes installed by an earlier SSHCode", () => {
  const ID = "f45a642431cdc30a1a9ce795fcac31ac";
  const signal = () => AbortSignal.timeout(20_000);

  /** The Mac's layout: `~/.local/bin/hermes` links to the release's launcher. */
  function onMac(text: (program: string) => string) {
    const home = NodeFS.realpathSync(makeTempDir("hermes-mac-"));
    const releases = NodePath.join(home, ".t3/tools/.releases");
    const folder = NodePath.join(releases, ID);
    const made = release(folder);
    for (const dir of [releases, folder]) NodeFS.chmodSync(dir, 0o700);
    const launcher = NodePath.join(folder, "launch");
    NodeFS.writeFileSync(launcher, text(made.program), { mode: 0o700 });
    NodeFS.writeFileSync(
      NodePath.join(folder, "verified.json"),
      JSON.stringify({ tool: "hermes", version: "1.1.0", entry: "launch", checks: ["commit"] }),
      { mode: 0o600 },
    );
    NodeFS.writeFileSync(
      NodePath.join(made.own, "hermes-agent/install-stamp.json"),
      JSON.stringify({ baseVersion: "1.1.0" }),
      { mode: 0o600 },
    );
    const command = NodePath.join(home, ".local/bin/hermes");
    NodeFS.mkdirSync(NodePath.dirname(command), { recursive: true });
    NodeFS.symlinkSync(launcher, command);
    return { ...made, home, folder, launcher, command };
  }

  it("gets today's launcher on the Mac when the server starts, once", async () => {
    const { home, folder, launcher, program, command } = onMac(macEarlier);
    const link = NodeFS.lstatSync(command, { bigint: true });
    expect(await refreshInstalledHermes("Mac", home)).toBe(true);
    expect(NodeFS.readFileSync(launcher, "utf8")).toBe(hermesLauncher(program));
    expect(NodeFS.statSync(launcher).mode & 0o777).toBe(0o700);
    // Undo and recovery identify the install by this link.
    const after = NodeFS.lstatSync(command, { bigint: true });
    expect([after.ino, after.mtimeNs]).toEqual([link.ino, link.mtimeNs]);
    expect(await refreshInstalledHermes("Mac", home)).toBe(false);
    expect(NodeFS.readdirSync(folder).toSorted()).toEqual(["home", "launch", "verified.json"]);
  });

  it("leaves commands SSHCode did not write alone", async () => {
    // Someone's own Hermes at the same place, with the very text SSHCode writes.
    const home = NodeFS.realpathSync(makeTempDir("hermes-own-"));
    expect(await refreshInstalledHermes("Mac", home)).toBe(false);
    const { program } = release(home);
    const command = NodePath.join(home, ".local/bin/hermes");
    NodeFS.mkdirSync(NodePath.dirname(command), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(home, ".t3/tools/.releases"), { recursive: true });
    NodeFS.writeFileSync(command, macEarlier(program), { mode: 0o700 });
    expect(await refreshInstalledHermes("Mac", home)).toBe(false);
    expect(NodeFS.readFileSync(command, "utf8")).toBe(macEarlier(program));
    // An edited launcher, and one that starts something outside the releases.
    for (const text of [
      (path: string) => macEarlier(path) + "# mine\n",
      () => macEarlier(program),
    ]) {
      const edited = onMac(text);
      const before = NodeFS.readFileSync(edited.launcher, "utf8");
      expect(await refreshInstalledHermes("Mac", edited.home)).toBe(false);
      expect(NodeFS.readFileSync(edited.launcher, "utf8")).toBe(before);
    }
  });

  it("is checked in a home with its record and tools, and an Undo brings the launcher along", async () => {
    const { home, own, launcher, program, command } = onMac(macEarlier);
    // The check itself, with the earlier launcher and with Hermes's own command.
    for (const file of [launcher, program])
      await verifyStartup("hermes", file, signal(), own, "Mac");
    const target = identifyInstalledHarness("Mac", home, "acpRegistry", { commandPath: command })!;
    const provider = ProviderDriverKind.make("acpRegistry");
    const installation = maintenanceForInstalled(target, provider, "1.1.0", null, {
      provider,
      packageName: null,
      update: null,
    }).update!.installation!;
    // What a finished Undo runs for the release it brought back.
    await installation.check(command, "1.1.0", signal());
    expect(NodeFS.readFileSync(launcher, "utf8")).toBe(hermesLauncher(program));
    await installation.check(command, "1.1.0", signal());
  });
});
