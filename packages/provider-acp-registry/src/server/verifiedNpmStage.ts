import { npmNativeAddonScript } from "@t3tools/provider-core/server/HarnessNativeAddon";
import { npmTrustScript } from "@t3tools/provider-core/server/HarnessNpmTrust";

/** These registry entries participate in unattended updates. Registry data
 * must never be able to change their package, publisher or executable. */
export const pairedNpmAgents = {
  "qwen-code": { name: "@qwen-code/qwen-code", bin: "qwen" },
  "minimax-code": { name: "@minimax-ai/code-acp", bin: "code-acp" },
} as const;

export function pairedNpmAgent(id: string) {
  return id === "qwen-code" || id === "minimax-code" ? pairedNpmAgents[id] : undefined;
}

/** A launcher that downloads its runtime when it starts. The stage installs
 * that runtime at the launcher's exact version, with the same publisher and
 * repository proof, and links the agent's command straight to it, so the
 * launcher's bootstrap and its caches never run. */
export const npmRuntimes: Readonly<
  Record<string, { readonly name: string; readonly bin: string }>
> = { "@minimax-ai/code-acp": { name: "@minimax-ai/code", bin: "mcode" } };

/** Build the prefix as a local, locked install. Only its verified bin, a Node
 * launcher (for a launcher with a runtime, the runtime's), is linked into the
 * managed prefix under the agent's command name. All npm lifecycle scripts stay
 * disabled. The executable isn't launched until the normal ACP handshake. A
 * populated destination is never replaced, so the caller removes the copy it
 * published when that handshake fails. */
/**
 * Whether a release starts with the arguments of the one before it, at most without some of them.
 * A maker retires flags (Qwen Code 0.31 dropped `--experimental-skills`), but an added or changed
 * one could make the checked package run something else.
 */
export function onlyDropsArguments(
  next: ReadonlyArray<string>,
  prior: ReadonlyArray<string>,
): boolean {
  let kept = 0;
  for (const argument of prior) if (argument === next[kept]) kept += 1;
  return kept === next.length;
}

/** What the stage throws when a release does not pass a check, as opposed to a failed download. */
export const UNVERIFIED_NPM_RELEASE = "Unverified ACP npm release";

export function verifiedNpmStage(verify = npmTrustScript) {
  return String.raw`
import fs from "node:fs/promises";
import child from "node:child_process";
import path from "node:path";
const [npm,name,bin,version,previous,priorRoot,destination]=process.argv.slice(1);
const runtime=${JSON.stringify(npmRuntimes)}[name];
function requireTrue(value) { if (!value) throw Error(${JSON.stringify(UNVERIFIED_NPM_RELEASE)}); }
const base = process.cwd(), root = path.join(base, "release"), dir = path.join(root, "lib");
const env={PATH:process.env.PATH,HOME:base,TMPDIR:base,npm_config_cache:path.join(base,"cache"),
  npm_config_userconfig:"/dev/null",npm_config_globalconfig:path.join(base,"empty.npmrc"),
  npm_config_registry:"https://registry.npmjs.org/",npm_config_strict_ssl:"true",
  npm_config_audit:"false",npm_config_fund:"false",npm_config_update_notifier:"false"};
const run=(program,args)=>child.execFileSync(program,args,{cwd:dir,encoding:"utf8",timeout:120000,stdio:["ignore","pipe","ignore"],env});
const read=async file=>JSON.parse(await fs.readFile(file,"utf8"));
const write=(file,data)=>fs.writeFile(file,JSON.stringify(data),{flag:"wx",mode:0o600});
const priorFile=path.join(priorRoot,"verified-npm.json");
const prior=await read(priorFile).catch(err=>{if(err.code!=="ENOENT") throw err;return null;});
await fs.mkdir(dir,{recursive:true,mode:0o700});
await fs.writeFile(env.npm_config_globalconfig,"",{flag:"wx",mode:0o600});
await write(path.join(dir,"package.json"),{private:true,dependencies:{[name]:version,...(runtime&&{[runtime.name]:version})}});
const flags=["--ignore-scripts","--omit=dev","--no-fund","--no-audit"];
run(npm,["install","--package-lock-only",...flags]);
const packages=(await read(path.join(dir,"package-lock.json"))).packages;
for(const [key,pkg] of Object.entries(packages)){
 if(!key) continue;
 requireTrue(key.startsWith("node_modules/")&&!pkg.link&&
   (pkg.inBundle===true||(/^https:\/\/registry\.npmjs\.org\//.test(pkg.resolved)&&/^sha512-[\w+/]{86}==$/.test(pkg.integrity))));
}
function approve(pkgName){
 const approved=JSON.parse(run(process.execPath,["--input-type=module","-e",${JSON.stringify(verify)},pkgName,version,previous,npm]));
 const entry=packages["node_modules/"+pkgName];
 requireTrue(entry&&entry.version===version&&entry.integrity===approved.integrity&&typeof approved.provenance==="boolean");
 const proof={publisher:approved.publisher,repo:approved.repo,provenance:approved.provenance,integrity:approved.integrity};
 requireTrue(proof.repo&&proof.publisher);
 return proof;
}
const proof=approve(name);
if(prior)requireTrue(prior.publisher===proof.publisher&&prior.repo===proof.repo&&(!prior.provenance||proof.provenance));
// Nothing is downloaded or installed unless the runtime passes the same checks.
if(runtime){const own=approve(runtime.name);requireTrue(own.publisher===proof.publisher&&own.repo===proof.repo);}
run(npm,["ci",...flags]);
for(const pkgName of runtime?[name,runtime.name]:[name]){
 const pkg=await read(path.join(dir,"node_modules",pkgName,"package.json"));
 requireTrue(pkg.name===pkgName&&pkg.version===version);
}
if(runtime)run(process.execPath,["--input-type=module","-e",${JSON.stringify(npmNativeAddonScript)},path.join(dir,"node_modules"),runtime.name]);
const pkgDir=path.join(dir,"node_modules",runtime?runtime.name:name);
const command=path.join(dir,"node_modules/.bin",runtime?runtime.bin:bin);
const selected=await fs.realpath(command);
requireTrue(selected.startsWith(pkgDir+"/"));
await fs.access(command,fs.constants.X_OK);
// Like the Mac script-only identity check: both packages ship a Node launcher, so
// native code (Mach-O, ELF) or another interpreter never reaches ACP startup.
requireTrue((await fs.stat(selected)).isFile());
const file=await fs.open(selected,"r");
const head=await file.read(Buffer.alloc(256),0,256,0).finally(()=>file.close());
requireTrue(/^#![ \t]*\/usr\/bin\/env(?:[ \t]+-S)?[ \t]+node(?:[ \t]+--?[\w.=-]+)*[ \t]*\n/.test(head.buffer.toString("latin1",0,head.bytesRead)));
await fs.mkdir(path.join(root,"bin"),{mode:0o700});
await fs.symlink(path.relative(path.join(root,"bin"),selected),path.join(root,"bin",bin));
await write(path.join(root,"verified-npm.json"),proof);
await fs.rename(root,destination);
process.stdout.write(proof.provenance?"provenance":"npm");
`;
}
