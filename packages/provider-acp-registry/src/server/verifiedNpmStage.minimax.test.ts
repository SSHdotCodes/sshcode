// @effect-diagnostics nodeBuiltinImport:off -- Offline child process with an isolated fake npm and registry.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import {
  makeNpmTrustScript,
  NPM_TRUST_POLICY,
} from "@t3tools/provider-core/server/HarnessNpmTrust";
import { expect, it } from "vite-plus/test";
import { verifiedNpmStage } from "./verifiedNpmStage.ts";

// The real verifier and policy, with a test registry key and a fixture registry in place
// of the network. The runtime mirrors public @minimax-ai/code@0.8.9: the launcher's
// publisher, a valid registry signature, no repository or homepage, no provenance.
const REGISTRY = "https://registry.npmjs.org/";
const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
const launcherName = "@minimax-ai/code-acp";
const runtimeName = "@minimax-ai/code";
const repository = { type: "git", url: "git+https://github.com/MiniMax-AI/minimax-code.git" };

const integrityOf = (name: string, version: string) =>
  `sha512-${NodeCrypto.createHash("sha512").update(`${name}@${version}`).digest("base64")}`;
const tarball = (name: string, version: string) =>
  `${REGISTRY}${name}/-/${name.slice(name.lastIndexOf("/") + 1)}-${version}.tgz`;

function manifest(name: string, version: string, extra: Record<string, unknown> = {}) {
  const integrity = integrityOf(name, version);
  const sig = NodeCrypto.sign("sha256", Buffer.from(`${name}@${version}:${integrity}`), privateKey);
  return {
    name,
    version,
    _npmUser: { name: "zhangyxy" },
    dist: {
      integrity,
      tarball: tarball(name, version),
      signatures: [{ keyid: "SHA256:test-registry-key", sig: sig.toString("base64") }],
    },
    ...extra,
  };
}

function verifier(runtime: Record<string, unknown>) {
  const fixtures: Record<string, unknown> = {};
  for (const item of [
    manifest(launcherName, "0.8.9", { repository }),
    manifest(launcherName, "0.8.10", { repository }),
    manifest(runtimeName, "0.8.9"),
    { ...manifest(runtimeName, "0.8.10"), ...runtime },
  ])
    fixtures[`${REGISTRY}${item.name.replace("/", "%2f")}/${item.version}`] = item;
  const mock = `const FIXTURES=${JSON.stringify(fixtures)};
globalThis.fetch=async(url,init)=>{
  if(init?.redirect!=="error") throw new Error("redirects must be refused");
  const body=FIXTURES[String(url)];
  return body===undefined?new Response("{}",{status:404}):new Response(JSON.stringify(body));
};
`;
  return (
    mock +
    makeNpmTrustScript({
      policy: NPM_TRUST_POLICY,
      registryKeys: [
        {
          keyid: "SHA256:test-registry-key",
          key: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
        },
      ],
    })
  );
}

// A fake npm: the lock pins what package.json asks for (or a planted runtime version);
// ci installs both packages, each bin printing which program ran.
const fakeNpm = `#!/usr/bin/env node
const fs=require("node:fs"),crypto=require("node:crypto");
fs.appendFileSync(process.env.HOME+"/npm-calls",process.argv[2]+"\\n");
if(!process.argv.includes("--ignore-scripts")) process.exit(5);
const integrity=(n,v)=>"sha512-"+crypto.createHash("sha512").update(n+"@"+v).digest("base64");
const tarball=(n,v)=>"https://registry.npmjs.org/"+n+"/-/"+n.slice(n.lastIndexOf("/")+1)+"-"+v+".tgz";
const wanted=JSON.parse(fs.readFileSync("package.json","utf8")).dependencies;
const planted=fs.existsSync(process.env.HOME+"/runtime-version")?fs.readFileSync(process.env.HOME+"/runtime-version","utf8"):null;
const pinned=Object.fromEntries(Object.entries(wanted).map(([n,v])=>[n,n==="${runtimeName}"&&planted?planted:v]));
if(process.argv[2]==="install"){
 const packages={"":{dependencies:wanted}};
 for(const [n,v] of Object.entries(pinned)) packages["node_modules/"+n]={version:v,resolved:tarball(n,v),integrity:integrity(n,v)};
 fs.writeFileSync("package-lock.json",JSON.stringify({lockfileVersion:3,packages}));
} else if(process.argv[2]==="ci"){
 const bins={"${launcherName}":["code-acp","acp.js","bootstrap"],"${runtimeName}":["mcode","cli.js","runtime"]};
 fs.mkdirSync("node_modules/.bin",{recursive:true});
 for(const [n,v] of Object.entries(pinned)){
  const [bin,file,label]=bins[n];
  fs.mkdirSync("node_modules/"+n,{recursive:true});
  fs.writeFileSync("node_modules/"+n+"/package.json",JSON.stringify({name:n,version:v}));
  fs.writeFileSync("node_modules/"+n+"/"+file,"#!/usr/bin/env node\\nprocess.stdout.write(JSON.stringify([\\""+label+"\\",...process.argv.slice(2)]))\\n",{mode:0o755});
  fs.symlinkSync("../"+n+"/"+file,"node_modules/.bin/"+bin);
 }
 // The runtime's database part, without the compiled file its install script would fetch.
 if(!process.argv.includes("--omit=optional")){
  const put=(f,text)=>{fs.mkdirSync(require("node:path").dirname("node_modules/"+f),{recursive:true});fs.writeFileSync("node_modules/"+f,text);};
  const trusted=fs.existsSync(process.env.HOME+"/addon-untrusted")?"another":"ready-made";
  put("${runtimeName}/package.json",JSON.stringify({name:"${runtimeName}",version:pinned["${runtimeName}"],optionalDependencies:{"better-sqlite3":"1.0.0"}}));
  put("${runtimeName}/verify-native-install.mjs","export const TRUSTED_BETTER_SQLITE3_PREBUILD_SHA256={'1.0.0':['"+crypto.createHash("sha256").update(trusted).digest("hex")+"']};");
  put("better-sqlite3/package.json",JSON.stringify({name:"better-sqlite3",version:"1.0.0",main:"index.js"}));
  put("better-sqlite3/index.js","require('node:fs').readFileSync(__dirname+'/build/Release/better_sqlite3.node');module.exports=class{prepare(){return{get:()=>({value:1})}}close(){}};");
  put("prebuild-install/package.json",JSON.stringify({name:"prebuild-install",version:"1.0.0"}));
  put("prebuild-install/bin.js","const fs=require('node:fs');fs.mkdirSync('build/Release',{recursive:true});fs.writeFileSync('build/Release/better_sqlite3.node','ready-made');");
 }
} else process.exit(4);
`;
const priorProof = {
  publisher: "npm:zhangyxy",
  repo: "MiniMax-AI/minimax-code",
  provenance: false,
  integrity: integrityOf(launcherName, "0.8.9"),
};

/** Stages code-acp 0.8.10 over a verified 0.8.9 in a fresh directory, removed afterwards. */
function stage(
  runtime: Record<string, unknown>,
  check: (
    result: NodeChildProcess.SpawnSyncReturns<string>,
    paths: { readonly root: string; readonly dest: string; readonly calls: string[] },
  ) => void,
  plantedRuntimeVersion?: string,
  untrustedAddon = false,
) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "qa-minimax-stage-"));
  try {
    const npm = NodePath.join(root, "npm"),
      previous = NodePath.join(root, "old"),
      dest = NodePath.join(root, "new"),
      work = NodePath.join(root, "work");
    NodeFS.writeFileSync(npm, fakeNpm, { mode: 0o700 });
    NodeFS.mkdirSync(previous);
    NodeFS.mkdirSync(work);
    NodeFS.writeFileSync(NodePath.join(previous, "verified-npm.json"), JSON.stringify(priorProof));
    if (plantedRuntimeVersion)
      NodeFS.writeFileSync(NodePath.join(work, "runtime-version"), plantedRuntimeVersion);
    if (untrustedAddon) NodeFS.writeFileSync(NodePath.join(work, "addon-untrusted"), "");
    const result = NodeChildProcess.spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        verifiedNpmStage(verifier(runtime)),
        npm,
        launcherName,
        "code-acp",
        "0.8.10",
        "0.8.9",
        previous,
        dest,
      ],
      {
        cwd: work,
        env: { PATH: NodePath.dirname(process.execPath) + ":/usr/bin:/bin", HOME: work },
        timeout: 30_000,
        encoding: "utf8",
      },
    );
    const callsFile = NodePath.join(work, "npm-calls");
    const calls = NodeFS.existsSync(callsFile)
      ? NodeFS.readFileSync(callsFile, "utf8").trim().split("\n")
      : [];
    check(result, { root, dest, calls });
    // The previous release's record, and so its selection, stay as they were.
    expect(
      JSON.parse(NodeFS.readFileSync(NodePath.join(previous, "verified-npm.json"), "utf8")),
    ).toEqual(priorProof);
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
}

it.runIf(NodePath.sep === "/").each([
  ["another repository", { repository: "git+https://github.com/someone/minimax-code.git" }],
  ["non-GitHub repository", { repository: "https://example.test/minimax-code.git" }],
  ["another publisher", { repository, _npmUser: { name: "someone" } }],
  ["another publisher with omitted repository", { _npmUser: { name: "someone" } }],
] as const)(
  "refuses a MiniMax update before any download when its runtime is unverified: %s",
  (_, runtime) =>
    stage(runtime, (result, { dest, calls }) => {
      expect(result.status).not.toBe(0);
      // Only the metadata-only lock resolution ran: no tarball, script or bootstrap.
      expect(calls).toEqual(["install"]);
      expect(NodeFS.existsSync(dest)).toBe(false);
    }),
);

it.runIf(NodePath.sep === "/")("refuses a runtime the lock pins at another version", () =>
  stage(
    { repository },
    (result, { dest, calls }) => {
      expect(result.status).not.toBe(0);
      expect(calls).toEqual(["install"]);
      expect(NodeFS.existsSync(dest)).toBe(false);
    },
    "0.8.9",
  ),
);

it.runIf(NodePath.sep === "/")(
  "refuses a compiled database part the verified release does not list",
  () =>
    stage(
      { repository },
      (result, { dest }) => {
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain("Unverified SQLite addon");
        expect(NodeFS.existsSync(dest)).toBe(false);
      },
      undefined,
      true,
    ),
);

it.runIf(NodePath.sep === "/").each([
  ["omitted repository (like public 0.9.1) paired with verified code-acp", {}],
  ["matching repository", { repository }],
] as const)(
  "runs a verified runtime directly with the ACP arguments, never the bootstrap: %s",
  (_, runtime) =>
    stage(runtime, (result, { dest, calls }) => {
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(result.stdout).toBe("npm");
      expect(calls).toEqual(["install", "ci"]);
      // Discovery still finds the launcher package at the registry's version.
      expect(
        JSON.parse(
          NodeFS.readFileSync(
            NodePath.join(dest, "lib/node_modules", launcherName, "package.json"),
            "utf8",
          ),
        ),
      ).toEqual({ name: launcherName, version: "0.8.10" });
      // Without its compiled database part every chat fails with "Internal error".
      expect(
        NodeFS.readFileSync(
          NodePath.join(dest, "lib/node_modules/better-sqlite3/build/Release/better_sqlite3.node"),
          "utf8",
        ),
      ).toBe("ready-made");
      const command = NodePath.join(dest, "bin/code-acp");
      expect(NodeFS.realpathSync(command)).toBe(
        NodePath.join(NodeFS.realpathSync(dest), "lib/node_modules", runtimeName, "cli.js"),
      );
      const ran = NodeChildProcess.execFileSync(command, ["acp", "--flag"], {
        env: { PATH: NodePath.dirname(process.execPath) + ":/usr/bin:/bin" },
        encoding: "utf8",
      });
      expect(JSON.parse(ran)).toEqual(["runtime", "acp", "--flag"]);
    }),
);
