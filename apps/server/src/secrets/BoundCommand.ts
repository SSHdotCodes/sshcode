import { publicConfigVariable } from "./ApiKeyLedger.ts";

// Public process settings are data, not ways to start an interpreter, pick a
// registry, configure a proxy, or load code. Use one grammar in both launchers.
export const publicMcpVariable =
  /^(?:(?!NODE_|NPM_|UV_|PIP_|BUN_|LD_|DYLD_|PYTHON|SSH_|GIT_|JAVA_|GO_|RUST_|CARGO_|RUBY|PERL|T3CODE_|SSHCODE_|ELECTRON_)(?:[A-Z][A-Z0-9]*_)*(?:REGION|LOCATION|LOCALE|LANGUAGE|WORKSPACE|ORGANIZATION|TENANT|PROJECT|ACCOUNT|TEAM|MODEL|VERSION|DATASET|DATABASE|SCHEMA|LIMIT|TIMEOUT|TIMEOUT_MS|READ_ONLY|ENABLED|DISABLED|FORMAT|MODE|TRANSPORT|TOOLS|FEATURES|LOG_LEVEL|API_VERSION)(?:_ID|_NAME)?)$/;

// Public options are identifiers or short lists of identifiers. Routing and
// credential fields have their own destination checks.
export const publicMcpValue = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(?:,[A-Za-z0-9_][A-Za-z0-9_.-]*)*$/;

/** The same small launcher is used for services and commands on both
 * computers. Input comes from the local credential store on a private pipe.
 * stdout and stderr from the tool pass through separate streaming filters. */
export const boundCommand = String.raw`
import os,sys,re,stat,json,subprocess,tempfile,signal,selectors,contextlib,hashlib,pwd,base64,urllib.parse

def secret_variants(value):
    raw=value.encode()
    out={raw}
    def add(text):
        if text: out.add(text.encode())
    j=json.dumps(value,ensure_ascii=False)[1:-1]
    add(j)
    if '/' in j: add(j.replace('/','\\/'))
    ja=json.dumps(value,ensure_ascii=True)[1:-1]
    if ja!=j:
        add(ja)
        add(re.sub(r'\\u[0-9a-f]{4}',lambda m:'\\u'+m.group(0)[2:].upper(),ja))
    for safe in ("-_.!~*'()",'-_.~'):
        q=urllib.parse.quote(value,safe=safe)
        if q!=value:
            ql=re.sub(r'%[0-9A-F]{2}',lambda m:m.group(0).lower(),q)
            add(q); add(ql)
            if ' ' in value:
                add(q.replace('%20','+')); add(ql.replace('%20','+'))
    if len(raw)>=6:
        for enc in (base64.b64encode,base64.urlsafe_b64encode):
            for blob in (raw,b':'+raw,raw+b':'):
                b=enc(blob)
                out.add(b)
                u=b.rstrip(b'=')
                if len(u)>=8: out.add(u)
            if len(raw)>=11:
                for off in (0,1,2):
                    end=off+((len(raw)-off)//3)*3
                    blk=enc(raw[off:end])
                    if len(blk)>=12: out.add(blk)
        h=raw.hex().encode()
        out.add(h); out.add(h.upper())
    return out

def verify_destination(command,item):
    if not command or item.get('kind') not in ('command','job','service','mcp') or item.get('device') not in ('Mac','Remote'): raise ValueError()
    if any('\0' in a for a in command) or not os.path.isabs(command[0]): raise ValueError()
    # An approved link runs under its own name while it leads where it did when it was approved.
    real,resolved=os.path.realpath(command[0]),item.get('resolved')
    if real!=(resolved or item['target']) or (resolved and command[0]!=item['target']): raise ValueError()
    if any(re.search(r'(?:^|[^\w-])(?:claude(?:agent|-code)?|codex)(?=$|[^\w-])',a,re.I) for a in [real,*command]): raise ValueError()
    if item.get('fileTemplate') is not None and item.get('delivery')!='file': raise ValueError()
    if item.get('optionsDigest') is not None and item['kind']!='mcp': raise ValueError()
    digest=hashlib.sha256()
    for arg in command[1:]:
        raw=arg.encode()
        digest.update(str(len(raw)).encode()+b':'+raw)
    if digest.hexdigest()!=item['argsDigest']: raise ValueError()
    if item['variable']!='MODAL_TOKEN_ID' and not re.fullmatch(r'(?:[A-Z][A-Z0-9]*_)*(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS|AUTH|AUTHORIZATION)(?:_FILE|_HELPER)?',item['variable']):
        if item['delivery']!='file' or not re.fullmatch(r'${publicConfigVariable.source}',item['variable']): raise ValueError()
    if re.match(r'(?:T3CODE|SSHCODE|ELECTRON|LD|DYLD|NODE|BASH|ZSH|PYTHON|PERL|RUBY|NPM_CONFIG|SSL_CERT|GIT|SSH)_',item['variable']): raise ValueError()

def private_exec(command,bindings):
    if not command or not bindings: raise ValueError()
    bound_vars=set()
    for item in bindings:
        verify_destination(command,item)
        if item['variable'] in bound_vars: raise ValueError()
        bound_vars.add(item['variable'])
    command=[next((b['target'] for b in bindings if b.get('resolved')),bindings[0]['target']),*command[1:]]
    # No caller-selected working directory, executable search path, package
    # registry, proxy, startup hook or interpreter configuration.
    home=pwd.getpwuid(os.getuid()).pw_dir
    path=[os.path.dirname(command[0]),'/opt/homebrew/bin','/usr/local/bin','/usr/bin','/bin','/usr/sbin','/sbin',home+'/.local/bin']
    env={'HOME':home,'LANG':'en_US.UTF-8' if sys.platform=='darwin' else 'C.UTF-8','TERM':'dumb','PATH':os.pathsep.join(dict.fromkeys(path))}
    if len(bindings)==1 and bindings[0]['kind']=='job' and bindings[0].get('usageFile'):
        filename=bindings[0]['usageFile']
        if not re.fullmatch(r'project-job-[0-9a-f]{64}[.]json',filename): raise ValueError()
        # The same folder as installedStateDir in @t3tools/shared/browserPeer.
        env['SSHCODE_JOB_USAGE_FILE']=os.path.join(home,'.sshcode','userdata',filename)
    for item in bindings:
        opts=sorted(item.get('publicOptions',[]),key=lambda o:o['name'])
        if not opts:
            if item.get('optionsDigest'): raise ValueError()
            continue
        if item['kind']!='mcp' or len(opts)>32: raise ValueError()
        digest=hashlib.sha256()
        seen_opts=set()
        for opt in opts:
            key=opt['name']
            norm=key.upper().replace('-','_')
            if norm in seen_opts or norm in bound_vars: raise ValueError()
            seen_opts.add(norm)
            if not re.fullmatch(r'${publicMcpVariable.source}',key):raise ValueError()
            if len(opt['value'])>128 or not re.fullmatch(r'${publicMcpValue.source}',opt['value']):raise ValueError()
            for value in (key,opt['value']):
                raw=value.encode()
                digest.update(str(len(raw)).encode()+b':'+raw)
        if digest.hexdigest()!=item.get('optionsDigest'):raise ValueError()
        env.update({o['name']:o['value'] for o in opts})
    secrets=set()
    data=None
    inherited=[]
    with contextlib.ExitStack() as cleanup:
        for item in bindings:
            key,variable,value,mode=item['name'],item['variable'],item['value'],item['delivery']
            if not value or '\0' in value or not re.fullmatch('[A-Z_][A-Z0-9_]{0,127}',variable): raise ValueError()
            raw=value.encode()
            secrets.update(secret_variants(value))
            if mode=='env':
                env[variable]=value
            elif mode=='stdin':
                if data is not None: raise ValueError()
                data=raw
            elif mode=='helper':
                # An inherited read descriptor, never a file or command-line value.
                read_end,write_end=os.pipe()
                cleanup.callback(os.close,read_end)
                inherited.append(read_end)
                env[variable]='/bin/cat <&'+str(read_end)
                import threading
                def feed(fd,content):
                    try:
                        with os.fdopen(fd,'wb') as out: out.write(content)
                    except OSError: pass
                threading.Thread(target=feed,args=(write_end,raw),daemon=True).start()
            elif mode=='file':
                # Only the owner's visible file-delivery option can request this.
                # No named file outlives the process, even after a hard kill.
                handle=cleanup.enter_context(tempfile.TemporaryFile())
                os.fchmod(handle.fileno(),0o600)
                template=item.get('fileTemplate')
                if template is not None:
                    if template.count('{{KEY}}')!=1 or len(template)>4096 or '\0' in template: raise ValueError()
                    if template.lstrip().startswith(('{','[')):
                        try: json.loads(template)
                        except ValueError: pass
                        else:
                            value=json.dumps(value,ensure_ascii=False)[1:-1]
                            secrets.update(secret_variants(value))
                    if '\r' in value or '\n' in value: raise ValueError()
                    raw=template.replace('{{KEY}}',value).encode()
                handle.write(raw)
                handle.flush()
                handle.seek(0)
                # Some tools close inherited descriptors before reading config.
                # On Linux the launcher holds the unnamed file until the child
                # exits. A child cannot leave that descriptor in a daemon.
                if sys.platform=='linux' and os.path.isdir('/proc/self/fd'):
                    env[variable]='/proc/'+str(os.getpid())+'/fd/'+str(handle.fileno())
                else:
                    inherited.append(handle.fileno())
                    env[variable]='/dev/fd/'+str(handle.fileno())
                # Only an exact, approved argument marker can receive a path.
                command=[command[0],*(env[variable] if arg=='{{'+variable+'}}' else arg for arg in command[1:])]
            else: raise ValueError()
        child=subprocess.Popen(command,cwd=home,env=env,stdin=subprocess.PIPE if data is not None else None,
            stdout=subprocess.PIPE,stderr=subprocess.PIPE,pass_fds=inherited)
        def signal_child(signum):
            if child.poll() is not None: return
            try: child.send_signal(signum)
            except ProcessLookupError: pass
        for signum in (signal.SIGTERM,signal.SIGINT,signal.SIGHUP):
            signal.signal(signum,lambda n,_: signal_child(n))
        # Read both pipes while writing stdin. A tool can print a banner
        # before it starts reading and credentials may exceed a pipe buffer.
        pattern=re.compile(b'|'.join(map(re.escape,sorted(secrets,key=len,reverse=True))))
        try:
            with selectors.DefaultSelector() as selector:
                pending={}
                for src,dest in ((child.stdout,sys.stdout.buffer),(child.stderr,sys.stderr.buffer)):
                    selector.register(src,selectors.EVENT_READ,dest)
                    pending[src]=b''
                if data is not None:
                    os.set_blocking(child.stdin.fileno(),False)
                    selector.register(child.stdin,selectors.EVENT_WRITE,None)
                while selector.get_map():
                    for event,_flags in selector.select():
                        f=event.fileobj
                        if f is child.stdin:
                            try: data=data[os.write(f.fileno(),data):]
                            except BlockingIOError: continue
                            except OSError: data=b''
                            if not data: selector.unregister(f); f.close()
                            continue
                        chunk=os.read(f.fileno(),65536)
                        buf=pending[f]+chunk
                        # Interactive protocols cannot wait for another message.
                        # Retain only a suffix that could start a split credential.
                        end=len(buf)
                        if chunk:
                            for secret in secrets:
                                cursor=max(0,len(buf)-len(secret)+1)
                                while cursor<end:
                                    index=buf.find(secret[:1],cursor,end)
                                    if index<0: break
                                    if secret.startswith(buf[index:]): end=index; break
                                    cursor=index+1
                        for match in pattern.finditer(buf):
                            if match.start()>=end: break
                            end=max(end,match.end())
                        event.data.write(pattern.sub(b'[REDACTED]',buf[:end]))
                        event.data.flush()
                        pending[f]=buf[end:]
                        if not chunk: selector.unregister(f); f.close()
        except BaseException:
            signal_child(signal.SIGKILL)
            raise
        status=child.wait()
        return status if status>=0 else 128-status
`;

/** A reader can't turn a missing credential, invalid tool or OS error into a
 * traceback with process state. The private fd is closed before tool launch. */
export const launchBoundCommand =
  boundCommand +
  String.raw`
try:
    with os.fdopen(3,'rb') as stream: bindings=json.load(stream)
    sys.exit(private_exec(sys.argv[1:],bindings))
except Exception:
    sys.exit('Could not start the connected tool.')
`;
