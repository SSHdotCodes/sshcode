// @effect-diagnostics nodeBuiltinImport:off -- synthetic Mach-O and launcher fixtures on disk.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { useTempDirs } from "@t3tools/shared/testing/tempDirs";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import {
  type Codesign,
  NoSignatureVerdictError,
  verifyMacHarnessIdentity,
  verifyMacNativeIdentity,
} from "./MacHarnessIdentity.ts";

const tempDir = useTempDirs();

/** What a fixture binary is signed with. `developerId` defaults to a team-signed, non-ad-hoc build. */
type Sig = {
  readonly identifier: string;
  readonly team?: string;
  readonly adhoc?: boolean;
  readonly runtime?: boolean;
  readonly developerId?: boolean;
  /** Replaces codesign's `-d` text. */
  readonly display?: string;
};

const MAGIC = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0x00, 0x00, 0x01]);
const digest = (payload: string) => NodeCrypto.createHash("sha256").update(payload).digest("hex");

function write(file: string, content: string | Buffer) {
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFS.writeFileSync(file, content, { mode: 0o755 });
  return file;
}
/** A Mach-O whose "signature" covers its payload, as codesign's strict check would. */
const machO = (file: string, sig: Sig | null, payload = "code") =>
  write(
    file,
    Buffer.concat([
      MAGIC,
      Buffer.from(
        (sig
          ? JSON.stringify({
              digest: digest(payload),
              runtime: true,
              developerId: sig.team !== undefined && sig.adhoc !== true,
              ...sig,
            })
          : "") +
          "\n" +
          payload,
      ),
    ]),
  );
const script = (file: string, body = "#!/bin/sh\nexec true\n") => write(file, body);
function alter(file: string) {
  NodeFS.appendFileSync(file, "patched");
}
function link(target: string, file: string) {
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFS.symlinkSync(target, file);
  return file;
}

let calls: string[][];
/** codesign as macOS answers: strict verify, `-d --verbose=2` on stderr, `-R` requirements. */
const codesign: Codesign = async (args) => {
  calls.push([...args]);
  const target = args.at(-1)!;
  const file = target.endsWith(".app")
    ? NodePath.join(target, "Contents/MacOS", NodeFS.readdirSync(`${target}/Contents/MacOS`)[0]!)
    : target;
  const [header, ...rest] = NodeFS.readFileSync(file).subarray(8).toString().split("\n");
  const sig = header ? (JSON.parse(header) as Sig & { digest: string }) : null;
  if (!sig) return { code: 1, output: `${target}: code object is not signed at all` };
  if (args[0] === "-d") {
    const flags = sig.adhoc
      ? "0x20002(adhoc,linker-signed)"
      : sig.runtime
        ? "0x10000(runtime)"
        : "0x0(none)";
    return {
      code: 0,
      output:
        sig.display ??
        [
          `Executable=${file}`,
          `Identifier=${sig.identifier}`,
          "Format=Mach-O thin (arm64)",
          `CodeDirectory v=20500 size=1 flags=${flags} hashes=1+7 location=embedded`,
          sig.adhoc ? "Signature=adhoc" : "Signature size=9000",
          ...(sig.team ? [`Authority=Developer ID Application: Maker (${sig.team})`] : []),
          `TeamIdentifier=${sig.team ?? "not set"}`,
        ].join("\n"),
    };
  }
  if (digest(rest.join("\n")) !== sig.digest)
    return {
      code: 1,
      output: `${target}: invalid signature (code or signature have been modified)`,
    };
  const requirement = args.find((arg) => arg.startsWith("-R="));
  if (requirement) {
    const developerIdForm =
      requirement.includes("anchor apple generic") &&
      requirement.includes("certificate 1[field.1.2.840.113635.100.6.2.6] exists") &&
      requirement.includes("certificate leaf[field.1.2.840.113635.100.6.1.13] exists");
    if (
      !developerIdForm ||
      !sig.developerId ||
      sig.adhoc ||
      /identifier "([^"]+)"/.exec(requirement)?.[1] !== sig.identifier ||
      /subject\.OU\] = "([^"]+)"/.exec(requirement)?.[1] !== sig.team
    )
      return {
        code: 3,
        output: "test-requirement: code failed to satisfy specified code requirement(s)",
      };
  }
  return { code: 0, output: "" };
};

const signal = () => new AbortController().signal;
const OPENAI = "2DC432GLL2";
const codexSig = { identifier: "codex", team: OPENAI };
const rgSig = { identifier: "com.openai.codex.rg", team: OPENAI };

/** Codex as npm lays it out: a JS launcher, binaries in its darwin platform package. */
function codexPackage(root: string, nested: boolean, main: Sig = codexSig, rg: Sig = rgSig) {
  const pkg = NodePath.join(root, "node_modules/@openai/codex");
  write(NodePath.join(pkg, "package.json"), JSON.stringify({ name: "@openai/codex" }));
  script(NodePath.join(pkg, "bin/codex.js"), "#!/usr/bin/env node\nimport './x.js'\n");
  const platform = NodePath.join(
    nested ? pkg : root,
    "node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin",
  );
  machO(NodePath.join(platform, "bin/codex"), main);
  machO(NodePath.join(platform, "codex-path/rg"), rg);
  return link("../@openai/codex/bin/codex.js", NodePath.join(root, "node_modules/.bin/codex"));
}

const verify = (
  tool: Parameters<typeof verifyMacHarnessIdentity>[0],
  installed: string,
  candidate: string,
) => verifyMacHarnessIdentity(tool, installed, candidate, signal(), codesign);

beforeEach(() => {
  calls = [];
});

describe("verifyMacHarnessIdentity", () => {
  it("checks every binary behind the npm Codex launcher against OpenAI's team", async () => {
    const installed = codexPackage(tempDir("installed-"), true);
    const stage = tempDir("stage-");
    const candidate = codexPackage(stage, false);

    await expect(verify("@openai/codex", installed, candidate)).resolves.toBe("team");
    const pinned = calls.filter((args) => args.some((arg) => arg.startsWith("-R=")));
    expect(pinned.map((args) => NodePath.basename(args.at(-1)!)).toSorted()).toEqual([
      "codex",
      "rg",
    ]);
    expect(pinned.every((args) => args.at(-1)!.startsWith(NodeFS.realpathSync(stage)))).toBe(true);
    expect(pinned[0]!.find((arg) => arg.startsWith("-R="))).toContain(`subject.OU] = "${OPENAI}"`);
  });

  it.each([
    ["another team", { identifier: "codex", team: "ABCDE12345" }, rgSig, /not 2DC432GLL2/],
    ["an ad hoc main binary", { identifier: "codex", adhoc: true }, rgSig, /no team/],
    ["an ad hoc helper", codexSig, { identifier: "rg", adhoc: true }, /no team/],
    ["a non-Developer ID cert", { ...codexSig, developerId: false }, rgSig, /not a Developer ID/],
    ["another product", { identifier: "codex-helper", team: OPENAI }, rgSig, /identifier/],
    ["a dropped hardened runtime", { ...codexSig, runtime: false }, rgSig, /hardened runtime/],
  ])("refuses a staged Codex with %s", async (_, main, rg, error) => {
    const installed = codexPackage(tempDir("installed-"), true);
    const candidate = codexPackage(tempDir("stage-"), false, main, rg);
    await expect(verify("@openai/codex", installed, candidate)).rejects.toThrow(error);
  });

  it("refuses a binary altered after signing and one with no signature", async () => {
    const installed = codexPackage(tempDir("installed-"), true);
    const stage = tempDir("stage-");
    const candidate = codexPackage(stage, false);
    alter(
      NodePath.join(
        stage,
        "node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex",
      ),
    );
    await expect(verify("@openai/codex", installed, candidate)).rejects.toThrow(/altered/);

    machO(
      NodePath.join(
        stage,
        "node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex",
      ),
      null,
    );
    await expect(verify("@openai/codex", installed, candidate)).rejects.toThrow(/altered/);
  });

  it("refuses when the installed copy is already signed by another team", async () => {
    const installed = codexPackage(tempDir("installed-"), true, {
      identifier: "codex",
      team: "ZZZZZ99999",
    });
    const candidate = codexPackage(tempDir("stage-"), false);
    await expect(verify("@openai/codex", installed, candidate)).rejects.toThrow(
      /Installed harness is signed by ZZZZZ99999/,
    );
  });

  it("matches the installed Claude app bundle with the npm platform binary", async () => {
    const claude = { identifier: "com.anthropic.claude-code", team: "Q6L2SF6YDW" };
    const home = tempDir("home-");
    const bundle = NodePath.join(home, "versions/2.1.352/claude.app");
    machO(NodePath.join(bundle, "Contents/MacOS/claude"), claude);
    const installed = link(
      NodePath.join(bundle, "Contents/MacOS/claude"),
      NodePath.join(home, "bin/claude"),
    );
    const stage = tempDir("stage-");
    const pkg = NodePath.join(stage, "node_modules/@anthropic-ai/claude-code");
    write(
      NodePath.join(pkg, "package.json"),
      JSON.stringify({ name: "@anthropic-ai/claude-code" }),
    );
    script(NodePath.join(pkg, "cli-wrapper.cjs"), "#!/usr/bin/env node\n");
    machO(
      NodePath.join(stage, "node_modules/@anthropic-ai/claude-code-darwin-arm64/claude"),
      claude,
    );
    const candidate = link(
      "../@anthropic-ai/claude-code/cli-wrapper.cjs",
      NodePath.join(stage, "node_modules/.bin/claude"),
    );

    await expect(verify("@anthropic-ai/claude-code", installed, candidate)).resolves.toBe("team");
    // The bundle is verified whole, so its sealed resources count too.
    expect(calls.some((args) => args.at(-1) === NodeFS.realpathSync(bundle))).toBe(true);
  });

  it("accepts the npm launcher once its setup links the binary over bin/claude.exe", async () => {
    const claude = { identifier: "com.anthropic.claude-code", team: "Q6L2SF6YDW" };
    const installed = machO(
      NodePath.join(tempDir("claude-"), "claude.app/Contents/MacOS/claude"),
      claude,
    );
    const stage = tempDir("stage-");
    const pkg = NodePath.join(stage, "node_modules/@anthropic-ai/claude-code");
    write(
      NodePath.join(pkg, "package.json"),
      JSON.stringify({ name: "@anthropic-ai/claude-code" }),
    );
    // As published: a text placeholder the package's setup replaces.
    write(
      NodePath.join(pkg, "bin/claude.exe"),
      'echo "Error: claude native binary not installed." >&2\n',
    );
    const candidate = link(
      "../@anthropic-ai/claude-code/bin/claude.exe",
      NodePath.join(stage, "node_modules/.bin/claude"),
    );
    await expect(verify("@anthropic-ai/claude-code", installed, candidate)).rejects.toThrow(
      /Unrecognized/,
    );

    machO(NodePath.join(pkg, "bin/claude.exe"), claude);
    await expect(verify("@anthropic-ai/claude-code", installed, candidate)).resolves.toBe("team");
    machO(NodePath.join(pkg, "bin/claude.exe"), codexSig);
    await expect(verify("@anthropic-ai/claude-code", installed, candidate)).rejects.toThrow(
      /not Q6L2SF6YDW/,
    );
  });

  it("pins Grok's versioned identifier and refuses a signed-to-ad-hoc downgrade", async () => {
    const team = "5Y6N3AJ54S";
    const installed = machO(NodePath.join(tempDir("grok-"), "agent-host-2.0.21-macos-aarch64"), {
      identifier: "agent-host-2.0.21-macos-aarch64",
      team,
    });
    const stage = tempDir("stage-");
    machO(NodePath.join(stage, "grok"), { identifier: "agent-host-2.0.22-macos-aarch64", team });
    await expect(verify("grokUnified", installed, NodePath.join(stage, "grok"))).resolves.toBe(
      "team",
    );

    machO(NodePath.join(stage, "grok"), {
      identifier: "agent-host-2.0.22-macos-aarch64",
      adhoc: true,
    });
    await expect(verify("grokUnified", installed, NodePath.join(stage, "grok"))).rejects.toThrow(
      /no team/,
    );
  });

  it("reads Muse's versioned binary beside its launcher script", async () => {
    const muse = { identifier: "muse-arm64", team: "V9WTTPBFK9" };
    const bin = tempDir("bin-");
    const installed = script(
      NodePath.join(bin, "muse"),
      '#!/bin/bash\nexec "$dir/muse-bin-$version"\n',
    );
    const stage = tempDir("stage-");
    machO(NodePath.join(stage, "muse"), muse);
    await expect(verify("muse", installed, NodePath.join(stage, "muse"))).rejects.toThrow(
      /no native binary/,
    );

    machO(NodePath.join(bin, "muse-bin-1.5.0-R11039.1"), muse);
    await expect(verify("muse", installed, NodePath.join(stage, "muse"))).resolves.toBe("team");
  });

  it("keeps Step Code ad hoc, and refuses any change of signer either way", async () => {
    const installed = machO(NodePath.join(tempDir("step-"), "package/step/step"), {
      identifier: "a.out",
      adhoc: true,
    });
    const candidate = machO(NodePath.join(tempDir("stage-"), "package/step/step"), {
      identifier: "a.out",
      adhoc: true,
    });
    await expect(verify("stepCode", installed, candidate)).resolves.toBe("adhoc");

    // A first Developer ID build is a new identity: never adopted by an update.
    machO(candidate, { identifier: "step", team: "STEP000001" });
    await expect(verify("stepCode", installed, candidate)).rejects.toThrow(/changed its signer/);

    machO(installed, { identifier: "step", team: "STEP000001" });
    machO(candidate, { identifier: "a.out", adhoc: true });
    await expect(verify("stepCode", installed, candidate)).rejects.toThrow(/no team/);
    machO(candidate, { identifier: "step", team: "OTHER00001" });
    await expect(verify("stepCode", installed, candidate)).rejects.toThrow(/not STEP000001/);
    machO(candidate, { identifier: "step", team: "STEP000001" });
    await expect(verify("stepCode", installed, candidate)).resolves.toBe("team");
  });

  it("accepts script harnesses only while both copies are scripts", async () => {
    const installed = script(NodePath.join(tempDir("kimi-"), "bin/kimi-steer"));
    const stage = tempDir("stage-");
    const candidate = script(NodePath.join(stage, "launch"));
    await expect(verify("kimiCode", installed, candidate)).resolves.toBe("script");
    expect(calls).toEqual([]);

    machO(candidate, { identifier: "kimi", team: "KIMI000001" });
    await expect(verify("kimiCode", installed, candidate)).rejects.toThrow(/ships native code/);
    script(candidate);
    machO(installed, { identifier: "kimi", team: "KIMI000001" });
    await expect(verify("kimiCode", installed, candidate)).rejects.toThrow(
      /cannot become a script/,
    );
  });

  it.each([
    ["an unrecognized payload", Buffer.from("\x7fELF\x02\x01\x01\0garbage")],
    ["an empty file", Buffer.alloc(0)],
    ["a Java class file", Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x41])],
  ])("refuses %s as the staged entry", async (_, bytes) => {
    const installed = machO(NodePath.join(tempDir("devin-"), "devin"), {
      identifier: "devin",
      team: "83Z2LHX6XW",
    });
    const candidate = write(NodePath.join(tempDir("stage-"), "package/bin/devin"), bytes);
    await expect(verify("devin", installed, candidate)).rejects.toThrow(/Unrecognized/);
  });

  it.each([
    [
      "two identifiers",
      "Identifier=devin\nIdentifier=other\nTeamIdentifier=83Z2LHX6XW\nCodeDirectory v=20500 flags=0x10000(runtime)",
    ],
    [
      "a malformed team",
      "Identifier=devin\nTeamIdentifier=83z2\nCodeDirectory v=20500 flags=0x10000(runtime)",
    ],
    ["no team line", "Identifier=devin\nCodeDirectory v=20500 flags=0x10000(runtime)"],
  ])("refuses codesign output with %s", async (_, display) => {
    const devin = { identifier: "devin", team: "83Z2LHX6XW" };
    const installed = machO(NodePath.join(tempDir("devin-"), "devin"), devin);
    const candidate = machO(NodePath.join(tempDir("stage-"), "package/bin/devin"), {
      ...devin,
      display,
    });
    await expect(verify("devin", installed, candidate)).rejects.toThrow(/unreadable/);
  });

  it("refuses a staged entry that links outside its stage or sits in another layout", async () => {
    const devin = { identifier: "devin", team: "83Z2LHX6XW" };
    const installed = machO(NodePath.join(tempDir("devin-"), "devin"), devin);
    const stage = tempDir("stage-");
    const escaped = link(installed, NodePath.join(stage, "package/bin/devin"));
    await expect(verify("devin", installed, escaped)).rejects.toThrow(/outside its stage/);

    const elsewhere = machO(NodePath.join(tempDir("stage-"), "bin/devin"), devin);
    await expect(verify("devin", installed, elsewhere)).rejects.toThrow(/layout/);
  });

  it("stops on an aborted signal and on a codesign that gives no verdict", async () => {
    const devin = { identifier: "devin", team: "83Z2LHX6XW" };
    const installed = machO(NodePath.join(tempDir("devin-"), "devin"), devin);
    const candidate = machO(NodePath.join(tempDir("stage-"), "package/bin/devin"), devin);
    await expect(
      verifyMacHarnessIdentity("devin", installed, candidate, AbortSignal.abort(), codesign),
    ).rejects.toThrow();
    const broken: Codesign = () => Promise.reject(new Error("spawn failed"));
    await expect(
      verifyMacHarnessIdentity("devin", installed, candidate, signal(), broken),
    ).rejects.toThrow(/spawn failed/);
  });
});

describe("verifyMacNativeIdentity", () => {
  const google = { identifier: "antigravity-acp", team: "EQHXZ8M8AV" };
  const native = (sig: Sig | null) => (dir: string) =>
    machO(NodePath.join(dir, "bin/any-name"), sig);
  const check = (installed: string, candidate: string) =>
    verifyMacNativeIdentity(installed, candidate, signal(), codesign);

  it("compares two binaries at any local paths by the installed copy's signer", async () => {
    const installed = native(google)(tempDir("acp-installed-"));
    // No stage layout: a bare path, or a link to one, anywhere.
    const candidate = machO(NodePath.join(tempDir("acp-new-"), "helper"), google);
    const linked = link(candidate, NodePath.join(tempDir("acp-link-"), "acp"));
    await expect(check(installed, candidate)).resolves.toBe("team");
    await expect(check(installed, linked)).resolves.toBe("team");

    const adhoc = { identifier: "a.out", adhoc: true };
    await expect(
      check(native(adhoc)(tempDir("adhoc-")), native(adhoc)(tempDir("adhoc-"))),
    ).resolves.toBe("adhoc");
  });

  it.each([
    ["another team", { ...google, team: "ABCDE12345" }, /not EQHXZ8M8AV/],
    ["another identifier", { ...google, identifier: "other-tool" }, /identifier/],
    ["an ad hoc downgrade", { identifier: "antigravity-acp", adhoc: true }, /no team/],
    ["a non-Developer ID cert", { ...google, developerId: false }, /not a Developer ID/],
    ["a dropped hardened runtime", { ...google, runtime: false }, /hardened runtime/],
    ["no signature", null, /altered/],
  ])("refuses %s", async (_, sig, error) => {
    const installed = native(google)(tempDir("acp-installed-"));
    await expect(check(installed, native(sig)(tempDir("acp-new-")))).rejects.toThrow(error);
  });

  it("tells a codesign that does not answer from one that refuses", async () => {
    const installed = native(google)(tempDir("acp-installed-"));
    const candidate = native({ ...google, team: "ABCDE12345" })(tempDir("acp-new-"));
    const silent: Codesign = () => Promise.reject(new Error("spawn EAGAIN"));
    await expect(
      verifyMacNativeIdentity(installed, candidate, signal(), silent),
    ).rejects.toBeInstanceOf(NoSignatureVerdictError);
    await expect(check(installed, candidate)).rejects.not.toBeInstanceOf(NoSignatureVerdictError);
  });

  it("checks Antigravity's two binaries as plain files side by side in one folder", async () => {
    const dir = tempDir("agy-acp-");
    const installed = machO(NodePath.join(dir, "agy-acp"), google);
    const candidate = machO(NodePath.join(dir, "agy-acp.next"), google);
    await expect(check(installed, candidate)).resolves.toBe("team");
    expect(calls.map((args) => args.at(-1))).toEqual(
      expect.arrayContaining([NodeFS.realpathSync(installed), NodeFS.realpathSync(candidate)]),
    );

    // Ad hoc ↔ signed, either way, is a change of identity.
    const adhoc = machO(NodePath.join(dir, "adhoc"), { identifier: "a.out", adhoc: true });
    await expect(check(adhoc, candidate)).rejects.toThrow(/changed its signer/);
    await expect(check(installed, adhoc)).rejects.toThrow(/no team/);
  });

  it("refuses an altered binary and a script in a binary's place", async () => {
    const installed = native(google)(tempDir("acp-installed-"));
    const candidate = native(google)(tempDir("acp-new-"));
    alter(candidate);
    await expect(check(installed, candidate)).rejects.toThrow(/altered/);
    const shim = script(NodePath.join(tempDir("acp-new-"), "acp"));
    await expect(check(installed, shim)).rejects.toThrow(/Not a native binary/);
  });
});
