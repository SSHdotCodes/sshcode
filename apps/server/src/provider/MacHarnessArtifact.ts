import { npmTrustScript } from "@t3tools/provider-core/server/HarnessNpmTrust";

// The same single-provider stage is used by Settings and unattended updates.
// The Mac's system Python has HTTPS and streaming tar support. Never extract
// links, paths supplied by an archive, or run a downloaded install script.
export const macArtifact = String.raw`
import hashlib, json, os, pathlib, re, ssl, sys, tarfile, urllib.parse, urllib.request
from pathlib import Path
kind, version, cpu = sys.argv[1:]
def require(condition):
    if not condition: raise ValueError('release mismatch')
require(cpu in ('arm64','x64') and re.fullmatch(r'[0-9]{1,10}\.[0-9]{1,10}\.[0-9]{1,10}(?:-R[0-9]{1,10}(?:\.[0-9]{1,10})?)?',version))
class SecureRedirect(urllib.request.HTTPRedirectHandler):
    max_redirections=5
    def redirect_request(self,req,fp,code,msg,headers,newurl):
        require(newurl.startswith('https://'))
        return super().redirect_request(req,fp,code,msg,headers,newurl)
client=urllib.request.build_opener(urllib.request.ProxyHandler({}),SecureRedirect(),urllib.request.HTTPSHandler(context=ssl.create_default_context(cafile='/etc/ssl/cert.pem')))
def response(url):
    require(url.startswith('https://'))
    return client.open(urllib.request.Request(url,headers={'User-Agent':'SSHCode'}),timeout=30)
def small(url):
    with response(url) as handle:
        raw=handle.read(2**21+1)
        require(len(raw)<=2**21)
        return raw
def manifest(url):
    data=json.loads(small(url))
    require(data['version']==version)
    return data
def file(url,digest,dest,size=None,algorithm="sha256"):
    h=hashlib.new(algorithm)
    require(isinstance(digest,str) and re.fullmatch('[0-9a-f]{'+str(h.digest_size*2)+'}',digest))
    with response(url) as handle:
        out=dest.open('xb')
        try:
            with out:
                while True:
                    data=handle.read(1024**2)
                    if not data: break
                    require(out.tell()+len(data)<=1024**3)
                    h.update(data)
                    out.write(data)
                require(h.hexdigest()==digest and (size is None or out.tell()==size))
        except BaseException:
            # Bytes that fail the publisher's hash never stay where a later step could run them.
            dest.unlink()
            raise
    dest.chmod(0o700)
def extract(url,digest,prefix,expected,algorithm="sha256"):
    archive=Path('archive.tgz')
    file(url,digest,archive,algorithm=algorithm)
    total=0
    with tarfile.open(archive,mode='r|gz') as tar:
        for count,member in enumerate(tar):
            require(count<40000)
            name=pathlib.PurePosixPath(member.name)
            require(not name.is_absolute() and '..' not in name.parts)
            total+=member.size
            require(0<=member.size and total<=2*1024**3)
            if not member.isfile() or not name.parts:continue
            if prefix:
                if name.parts[0]!=prefix or len(name.parts)<2 or name.parts[1]=='examples':continue
            elif kind=='agy' and name.parts not in (('antigravity',),('agy',)):continue
            dest=Path('package','agy' if kind=='agy' else name)
            dest.parent.mkdir(parents=True,exist_ok=True,mode=0o700)
            with tar.extractfile(member) as src, dest.open('xb') as out:
                while True:
                    chunk=src.read(1024**2)
                    if not chunk: break
                    out.write(chunk)
                require(out.tell()==member.size)
            dest.chmod(0o700 if member.mode&0o111 else 0o600)
    archive.unlink()
    Path('package',expected).chmod(0o700)
arch='aarch64' if cpu=='arm64' else 'x86_64'
if kind=='grokUnified':
    url='https://storage.googleapis.com/grok-build-public-artifacts/cli/unified/agent-host-'+version+'-macos-'+arch
    file(url,small(url+'.sha256').decode().split()[0],Path('grok'))
elif kind=='muse':
    base='https://lookaside.facebook.com/lookaside/muse/download/'
    asset=manifest(base+'?channel=muse&version='+version+'&file=manifest.json')['artifacts']['aarch64_macos' if cpu=='arm64' else 'x86_macos']
    require(asset['url'].startswith(base))
    file(asset['url'],asset['checksum'],Path('muse'),asset['size'])
elif kind=='agy':
    platform='darwin_'+('arm64' if cpu=='arm64' else 'amd64')
    asset=manifest('https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/'+platform+'.json')
    suffix='darwin-arm/cli_mac_arm64.tar.gz' if cpu=='arm64' else 'darwin-x64/cli_mac_x64.tar.gz'
    require(re.fullmatch(r'https://storage\.googleapis\.com/antigravity-public/antigravity-cli/'+re.escape(version)+r'-[0-9]+/'+re.escape(suffix),asset['url']))
    extract(asset['url'],asset['sha512'],None,'agy','sha512')
elif kind=='devin':
    platform=arch+'-apple-darwin'
    base='https://static.devin.ai/cli/'+version
    asset=manifest(base+'/manifest.json')['platforms'][platform]
    require(asset['url']==base+'/devin-'+version+'-'+platform+'.tar.gz')
    extract(asset['url'],asset['sha256'],None,'bin/devin')
elif kind=='stepCode':
    platform='darwin-'+cpu
    base='https://static-openapi.stepfun.com/stepcode/'+version
    meta=manifest(base+'/manifest.json')
    url=base+'/step-'+version+'-'+platform+'.tar.gz'
    require(meta['packages'][platform]==url)
    extract(url,meta['checksums'][platform],'step','step/step')
    require(all(Path('package/step',name).exists() for name in ('theme','export-html','photon_rs_bg.wasm')))
else:raise ValueError('tool')
`;

// Build in a new prefix. Resolve the exact registry version, reject lock entries
// without an integrity hash or from another registry, then run only the package's
// platform selector. No writes to the global npm prefix.
export const macNpmStage = String.raw`
import fs from 'node:fs/promises';
import child from 'node:child_process';
import path from 'node:path';
const [name,version,bin,previous,saved]=process.argv.slice(1);
function requireTrue(ok){if(!ok)throw Error("release mismatch")}
requireTrue(["@openai/codex","@anthropic-ai/claude-code","@earendil-works/pi-coding-agent","@opencode/cli"].includes(name));
requireTrue(/^\d+\.\d+\.\d+$/.test(version));
const config={...process.env,npm_config_userconfig:'/dev/null',npm_config_globalconfig:path.join(process.cwd(),'.npmrc.empty'),npm_config_cache:path.join(process.cwd(),'.npm-cache'),npm_config_registry:'https://registry.npmjs.org/'};
await fs.writeFile('.npmrc.empty','',{flag:'wx'});
// What failed says so in one short line: npm's error code, or the last thing it printed.
const call=(program,args,options)=>{
 try{return child.execFileSync(program,args,{stdio:['ignore','pipe','pipe'],encoding:'utf8',env:config,maxBuffer:16*1024**2,...options})}
 catch(error){
  const said=String(error.stderr??'').trim();
  const code=error.code==='ETIMEDOUT'?error.code:/^npm error code (\w+)/m.exec(said)?.[1];
  throw Error(code?'npm error '+code:said.split('\n').at(-1)||path.basename(program)+' stopped early');
 }
};
const npm=(args)=>call('/opt/homebrew/bin/npm',args,{timeout:600000});
const options=['--ignore-scripts','--no-fund','--no-audit','--omit=dev'];
const published=JSON.parse(npm(['view',name+'@'+version,'name','version','dist.integrity','--json']));
requireTrue(published.name===name&&published.version===version);
await fs.writeFile('package.json',JSON.stringify({private:true,dependencies:{[name]:version}}),{flag:'wx'});
npm(['install','--package-lock-only',...options]);
const tree=JSON.parse(await fs.readFile('package-lock.json','utf8')).packages;
const item=tree['node_modules/'+name];
requireTrue(item.version===version&&item.integrity===published['dist.integrity']);
for (const [location,dependency] of Object.entries(tree)){
 if(!location)continue;
 requireTrue(/^https:\/\/registry\.npmjs\.org\//.test(dependency.resolved)&&/^sha512-[\w+/]{86}==$/.test(dependency.integrity));
}
const approved=JSON.parse(call(process.execPath,[
  '--input-type=module','-e',${JSON.stringify(npmTrustScript)},name,version,previous,'/opt/homebrew/bin/npm'
],{timeout:120000,maxBuffer:4096}));
requireTrue(approved.integrity===item.integrity && typeof approved.provenance==='boolean');
const prior=JSON.parse(saved);
if(prior)requireTrue(prior.repo===approved.repo&&prior.publisher===approved.publisher&&(!prior.provenance||approved.provenance));
npm(['ci',...options]);
const cwd=path.resolve("node_modules",name);
const pkg=JSON.parse(await fs.readFile(path.join(cwd,"package.json"),'utf8'));
requireTrue(pkg.name===name&&pkg.version===version);
const setup=name==="@anthropic-ai/claude-code"?"install.cjs":name==="@opencode/cli"?"postinstall.mjs":null;
if(setup){
 const native=tree["node_modules/"+name+"-darwin-"+process.arch];
 requireTrue(native?.version===version);
 call(process.execPath,[setup],{cwd,timeout:60000});
}
await fs.access(path.resolve("node_modules/.bin",bin),fs.constants.X_OK);
await fs.rm('.npm-cache',{recursive:true,force:true});
process.stdout.write(JSON.stringify(approved));
`;
