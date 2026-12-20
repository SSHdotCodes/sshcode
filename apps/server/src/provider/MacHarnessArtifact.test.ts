import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ProcessRunner from "../processRunner.ts";
import { macArtifact } from "./MacHarnessArtifact.ts";

// Offline: the Mac stage script runs as generated, with its one HTTPS opener answered from
// the publisher records below. Any other address fails the run.
const harness = String.raw`
import hashlib,io,json,os,pathlib,ssl,sys,tarfile,urllib.request
root=pathlib.Path(sys.argv[1]).resolve()
script=(root/'mac-artifact.py').read_text()
routes={}; requested=[]
class Body(io.BytesIO):
    def __enter__(self): return self
    def __exit__(self,*args): return False
class Publisher:
    def open(self,request,timeout=None):
        requested.append(request.full_url)
        if request.full_url not in routes: raise AssertionError('network: '+request.full_url)
        return Body(routes[request.full_url])
ssl.create_default_context=lambda *args,**kwargs: None
urllib.request.build_opener=lambda *handlers: Publisher()
def tgz(members):
    data=io.BytesIO()
    with tarfile.open(fileobj=data,mode='w:gz') as archive:
        for name,body in members.items():
            info=tarfile.TarInfo(name); info.size=len(body); info.mode=0o755
            archive.addfile(info,io.BytesIO(body))
    return data.getvalue()
sha=lambda data,kind='sha256': hashlib.new(kind,data).hexdigest()
def stage(name,kind,version,cpu='arm64'):
    # One run of the real script in a fresh stage folder, as InstalledHarness does.
    folder=root/name; folder.mkdir(); os.chdir(folder); del requested[:]
    sys.argv=['-c',kind,version,cpu]
    try: exec(script,{'__name__':'__main__'}); error=None
    except Exception as failure: error=failure
    left=sorted(str(path.relative_to(folder)) for path in folder.rglob('*') if path.is_file())
    os.chdir(root)
    return error,left

# Grok: the binary and the SHA-256 xAI publishes beside it.
grok='https://storage.googleapis.com/grok-build-public-artifacts/cli/unified/agent-host-2.0.21-macos-aarch64'
routes[grok]=b'grok binary'; routes[grok+'.sha256']=(sha(b'grok binary')+'  agent-host\n').encode()
error,left=stage('grok-ok','grokUnified','2.0.21')
assert error is None and left==['grok'] and (root/'grok-ok/grok').read_bytes()==b'grok binary', (error,left)
assert (root/'grok-ok/grok').stat().st_mode&0o777==0o700
routes[grok]=b'grok binary, altered in transit'
error,left=stage('grok-altered','grokUnified','2.0.21')
assert str(error)=='release mismatch' and left==[], (error,left)
routes[grok+'.sha256']=b''
error,left=stage('grok-unsigned','grokUnified','2.0.21')
assert error is not None and left==[] and requested==[grok+'.sha256'], (error,left,requested)

# Muse: Meta's manifest names the artifact, its SHA-256 and size, under Meta's download path.
muse_base='https://lookaside.facebook.com/lookaside/muse/download/'
muse_manifest=muse_base+'?channel=muse&version=1.4.0-R2&file=manifest.json'
muse_url=muse_base+'?channel=muse&file=muse-macos-arm64'
def muse(asset,version='1.4.0-R2'):
    routes[muse_manifest]=json.dumps({'version':version,'artifacts':{'aarch64_macos':asset}}).encode()
routes[muse_url]=b'muse binary'
muse({'url':muse_url,'checksum':sha(b'muse binary'),'size':11})
error,left=stage('muse-ok','muse','1.4.0-R2')
assert error is None and left==['muse'], (error,left)
for name,asset,version in (
    ('muse-elsewhere',{'url':'https://cdn.example.test/muse','checksum':sha(b'muse binary'),'size':11},'1.4.0-R2'),
    ('muse-size',{'url':muse_url,'checksum':sha(b'muse binary'),'size':12},'1.4.0-R2'),
    ('muse-no-checksum',{'url':muse_url,'size':11},'1.4.0-R2'),
    ('muse-other-release',{'url':muse_url,'checksum':sha(b'muse binary'),'size':11},'1.4.1-R1'),
):
    muse(asset,version)
    error,left=stage(name,'muse','1.4.0-R2')
    assert error is not None and left==[], (name,error,left)
    if name in ('muse-elsewhere','muse-other-release'): assert requested==[muse_manifest], (name,requested)

# agy: Google's updater manifest, its exact bucket path and SHA-512.
agy_manifest='https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/darwin_arm64.json'
agy_url='https://storage.googleapis.com/antigravity-public/antigravity-cli/1.2.3-77/darwin-arm/cli_mac_arm64.tar.gz'
agy_archive=tgz({'antigravity':b'agy binary','README':b'not staged'})
routes[agy_url]=agy_archive
routes[agy_manifest]=json.dumps({'version':'1.2.3','url':agy_url,'sha512':sha(agy_archive,'sha512')}).encode()
error,left=stage('agy-ok','agy','1.2.3')
assert error is None and left==['package/agy'] and (root/'agy-ok/package/agy').read_bytes()==b'agy binary', (error,left)
moved='https://storage.googleapis.com/someone-else/antigravity-cli/1.2.3-77/darwin-arm/cli_mac_arm64.tar.gz'
routes[moved]=agy_archive
routes[agy_manifest]=json.dumps({'version':'1.2.3','url':moved,'sha512':sha(agy_archive,'sha512')}).encode()
error,left=stage('agy-elsewhere','agy','1.2.3')
assert error is not None and left==[] and requested==[agy_manifest], (error,left,requested)
routes[agy_manifest]=json.dumps({'version':'1.2.3','url':agy_url,'sha512':sha(agy_archive)}).encode()
error,left=stage('agy-weak-hash','agy','1.2.3')
assert error is not None and left==[] and agy_url not in requested, (error,left,requested)

# Devin: Cognition's per-version manifest with the exact archive name.
devin_base='https://static.devin.ai/cli/2026.12.1'
devin_url=devin_base+'/devin-2026.12.1-aarch64-apple-darwin.tar.gz'
devin_archive=tgz({'bin/devin':b'devin binary','lib/support':b'support'})
routes[devin_url]=devin_archive
def devin(url,digest): routes[devin_base+'/manifest.json']=json.dumps({'version':'2026.12.1','platforms':{'aarch64-apple-darwin':{'url':url,'sha256':digest}}}).encode()
devin(devin_url,sha(devin_archive))
error,left=stage('devin-ok','devin','2026.12.1')
assert error is None and left==['package/bin/devin','package/lib/support'], (error,left)
devin(devin_url,sha(b'another archive'))
error,left=stage('devin-altered','devin','2026.12.1')
assert str(error)=='release mismatch' and left==[], (error,left)

# Step Code: StepFun's manifest pins the archive and its checksum.
step_base='https://static-openapi.stepfun.com/stepcode/0.2.4'
step_url=step_base+'/step-0.2.4-darwin-arm64.tar.gz'
step_archive=tgz({'step/step':b'step binary','step/theme/dark.json':b'{}','step/export-html/index.html':b'<p>','step/photon_rs_bg.wasm':b'wasm','step/examples/x':b'skip'})
routes[step_url]=step_archive
def step(digest,url=step_url): routes[step_base+'/manifest.json']=json.dumps({'version':'0.2.4','packages':{'darwin-arm64':url},'checksums':{'darwin-arm64':digest}}).encode()
step(sha(step_archive))
error,left=stage('step-ok','stepCode','0.2.4')
assert error is None and 'package/step/step' in left and not any('examples' in item for item in left), (error,left)
step(sha(b'another archive'))
error,left=stage('step-altered','stepCode','0.2.4')
assert str(error)=='release mismatch' and left==[], (error,left)
step(sha(step_archive),'https://mirror.example.test/step-0.2.4-darwin-arm64.tar.gz')
error,left=stage('step-elsewhere','stepCode','0.2.4')
assert error is not None and left==[] and step_url not in requested, (error,left,requested)
print('passed')
`;

it.effect(
  "stages Mac native harnesses only from their publishers' records and leaves nothing on refusal",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(`${root}/mac-artifact.py`, macArtifact);
      const runner = yield* ProcessRunner.ProcessRunner;
      const result = yield* runner.run({
        command: "python3",
        args: ["-I", "-c", harness, root],
        timeout: "60 seconds",
      });
      expect(result.stderr).toBe("");
      expect(result.stdout.trim()).toBe("passed");
    }).pipe(
      Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer))),
      Effect.scoped,
    ),
);
