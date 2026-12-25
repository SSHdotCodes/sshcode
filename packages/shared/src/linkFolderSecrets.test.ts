import { describe, expect, it } from "vite-plus/test";

import {
  foldLinkPathSegment,
  LINK_FOLDER_SECRET_PATTERNS,
  linkPathIsSecret,
  linkPathIsVersionControl,
} from "./linkFolderSecrets.ts";
import { startCpuTimer } from "./testing/cpuTime.ts";

const secret = (path: string, extra?: ReadonlyArray<string>) =>
  linkPathIsSecret(path.split("/"), extra);

describe("linkPathIsSecret", () => {
  it.each([
    ".env",
    ".ENV",
    ".env.local",
    ".Env.Production",
    "prod.env",
    "config/PROD.ENV",
    ".envrc",
    ".envrc.private",
    ".sshcode/userdata/sshcode-api-keys.json",
    ".t3/x",
    ".T3/userdata/statev2.sqlite",
    "custom-state/LINK-JOURNAL/demo/edit.json",
    "certs/server.pem",
    "server.KEY",
    "a.p12",
    "a.pfx",
    "a.jks",
    "release.keystore",
    "vault.kdbx",
    "x.age",
    "vpn.ovpn",
    "x.gpg",
    "x.asc",
    "ID_ED25519",
    "id_rsa",
    "id_rsa.pub",
    "id_dsa",
    "id_ecdsa",
    "deploy_rsa",
    "deploy_dsa",
    "deploy_ecdsa",
    "deploy_ed25519",
    "home/.ssh/config",
    ".gnupg/pubring.kbx",
    ".aws/config",
    ".azure/x",
    ".gcloud/x",
    ".config/gcloud/application_default_credentials.json",
    ".CONFIG/GH/hosts.yml",
    ".docker/config.json",
    ".dockercfg",
    ".kube/config",
    "kubeconfig",
    "kubeconfig-prod",
    "prod.kubeconfig",
    ".netrc",
    "_netrc",
    ".npmrc",
    ".yarnrc",
    ".yarnrc.yml",
    ".pypirc",
    ".pgpass",
    ".my.cnf",
    ".git-credentials",
    ".cargo/credentials",
    ".cargo/credentials.toml",
    "credentials.json",
    "Credentials",
    "my-secret-notes.md",
    "SECRETS/readme.md",
    "client_secret.txt",
    "github-token.json",
    "Token.json",
    "auth.json",
    "service-account.json",
    "service-account-prod.json",
    "terraform.tfstate",
    "terraform.tfstate.backup",
    ".terraform/providers/x",
    ".vault-token",
    ".claude/.credentials.json",
    ".codex/auth.json",
    "prod.env.local",
    ".env-local",
    ".dev.vars",
    "prod.tfvars",
    "AuthKey_ABC.p8",
    ".claude.json",
    ".mcp.json",
    ".cursor/mcp.json",
    "api.token",
    "github-token.yml",
    ".zsh_history",
    ".pgpa\u1e9e",
  ])("denies %s", (path) => {
    expect(secret(path)).toBe(true);
  });

  it.each([
    "src/index.ts",
    "README.md",
    "environment.ts",
    "docs/env.md",
    "keys.ts",
    "tokenizer.ts",
    "package.json",
    ".config/other/x",
    "docker/config.json",
  ])("admits %s", (path) => {
    expect(secret(path)).toBe(false);
  });

  it("matches a built-in name spelled in NFD the same as in NFC (per-link pattern with an accent)", () => {
    const nfd = "geheimnis-ärger.txt";
    expect(nfd).not.toBe(nfd.normalize("NFC"));
    expect(secret(nfd, ["geheimnis-ä*"])).toBe(true);
    expect(secret(nfd.normalize("NFC"), ["geheimnis-ä*"])).toBe(true);
  });

  it("per-link patterns add to the built-in list and cannot remove from it", () => {
    expect(secret("local.yaml", ["local.yaml"])).toBe(true);
    expect(secret(".env", ["!.env"])).toBe(true);
  });

  it("exports one list that holds every built-in pattern", () => {
    expect(LINK_FOLDER_SECRET_PATTERNS).toContain(".env");
    expect(LINK_FOLDER_SECRET_PATTERNS).toContain(".codex/auth.json");
  });
});

describe("linkPathIsVersionControl", () => {
  it.each([
    ".git/config",
    ".GIT/config",
    ".Git/HEAD",
    "sub/.git/HEAD",
    ".hg/store",
    ".SVN/x",
    ".jj/repo",
    ".git",
  ])("denies %s", (path) => {
    expect(linkPathIsVersionControl(path.split("/"))).toBe(true);
  });

  it.each([".github/workflows/ci.yml", ".gitignore", "git/x", "a.git"])("admits %s", (path) => {
    expect(linkPathIsVersionControl(path.split("/"))).toBe(false);
  });
});

describe("foldLinkPathSegment", () => {
  it.each(["\u1e9e", "Stra\u00dfe", "\u017fecret", "Cafe\u0301", "\u0130stanbul", "\u1f88"])(
    "reaches a fixed point for %s (fold(fold(x)) === fold(x))",
    (value) => {
      expect(foldLinkPathSegment(foldLinkPathSegment(value))).toBe(foldLinkPathSegment(value));
    },
  );
});

describe("linkPathIsSecret: matching cost (H1)", () => {
  it("stays linear on a long name that almost matches *token*.json", () => {
    // Bug this covers: the patterns compiled to backtracking expressions, 2 s for 110 KB.
    const name = `${"token".repeat(40_000)}x`;
    const spent = startCpuTimer();
    expect(secret(name)).toBe(false);
    expect(secret(`${name}.json`)).toBe(true);
    expect(spent()).toBeLessThan(100);
  });

  it("matches `*` pieces in order, anywhere in one segment", () => {
    expect(secret("a/my-token-file.json")).toBe(true);
    expect(secret("a/token.json")).toBe(true);
    expect(secret("a/token.jsonx")).toBe(false);
    expect(secret("x/abc", ["a*b*c"])).toBe(true);
    expect(secret("x/acb", ["a*b*c"])).toBe(false);
    expect(secret("x/aXbYc", ["a*b*c"])).toBe(true);
    expect(secret("x/ab", ["a*b*b"])).toBe(false);
    expect(secret("x/abb", ["a*b*b"])).toBe(true);
    expect(secret("x/a", ["a*a"])).toBe(false);
    expect(secret("x/anything", ["*"])).toBe(true);
  });
});
