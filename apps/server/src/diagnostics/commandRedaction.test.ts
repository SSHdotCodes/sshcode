import { describe, expect, it } from "@effect/vitest";
import {
  type ResourceTelemetrySnapshot,
  type ResourceTelemetryHistory,
  WS_METHODS,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { resourceTelemetryHandlers } from "./resourceTelemetryHandlers.ts";
import { sanitizeDiagnosticText, sanitizeProcessCommand } from "@t3tools/shared/secretText";
import { createProcessCommandSanitizer } from "./commandRedaction.ts";

describe("commandRedaction", () => {
  it("hides the secrets of commands that people and agents run", () => {
    const secret = "mAde-up.S3cret9";
    // `$` stands for the secret.
    for (const template of [
      "mongosh -u root -p $ mydb",
      "mongosh mongodb://h/db --username root -p$",
      "mongodump -u a -p $ --db x",
      "docker login -u me -p $ registry.example.com",
      "podman login -p $ quay.io",
      "helm registry login -u me -p $ ghcr.io",
      "zip -P $ out.zip a.txt",
      "zip -r -P$ out.zip dir",
      "unzip -P $ out.zip",
      "7z a -p$ out.7z dir",
      "7zz x -p$ out.7z",
      "rar a -hp$ out.rar dir",
      "openssl rsa -in key.pem -passin pass:$ -out o.pem",
      "openssl enc -aes-256-cbc -k $ -in a",
      "openssl dgst -sha256 -hmac $ file",
      "ngrok http 80 --authtoken $",
      "ngrok config add-authtoken $",
      "ngrok authtoken $",
      "aws configure set aws_secret_access_key $",
      "aws configure set aws_session_token $ --profile x",
      "tool --url-postgres://me:$@db.internal:5432/app",
      "pg_dump -dpostgres://me:$@db/app",
      "run x1postgres://me:$@db/app",
      "curl -ume:$ https://api.example.com",
      "curl -sSu me:$ https://api.example.com",
      "curl -x me:$@proxy:8080 https://a.b",
      "curl --cert client.pem:$ https://a.b",
      'curl -d {\\"password\\":\\"$\\"} https://a.b',
      'curl -d "{\\"password\\":\\"$\\"}" https://a.b',
      "curl --data-urlencode password=$ https://a.b",
      "curl https://hooks.slack.com/services/T000/B000/$",
      "curl https://discord.com/api/webhooks/123/$",
      "env DB_PASS=$ node app.js",
      "env SMTP_PASS=$ ADMIN_PW=$ node app.js",
      "tool --dbpassword $",
      "tool --dbpassword=$",
      "keytool -list -keystore a.jks -storepass $",
      "apksigner sign --ks a.jks --ks-pass pass:$ a.apk",
      "az login --service-principal -u app -p $ --tenant t",
      "twine upload -u __token__ -p $ dist/*",
      "poetry publish -u me -p $",
      "poetry config pypi-token.pypi $",
      "cargo login $",
      "vault login $",
      "vault kv put secret/app foo=$",
      "wandb login $",
      "gh secret set API_KEY --body $",
      "gh secret set API_KEY -b $",
      "fly secrets set FOO=$",
      "doppler secrets set FOO $",
      "kubectl create secret generic x --from-literal=foo=$",
      "kubectl create secret generic x --from-literal foo=$",
      "aws secretsmanager create-secret --name x --secret-string $",
      "aws ssm put-parameter --name x --value $ --type SecureString",
      "pulumi config set --secret foo $",
      "git config --global github.token $",
      "npm config set //registry.npmjs.org/:_authToken $",
      "setenv OPENAI_API_KEY $",
      "launchctl setenv OPENAI_API_KEY $",
      "bash -lc 'echo $ | docker login -u me --password-stdin'",
      "bash -lc \"echo '$' | sudo -S apt update\"",
      "echo $ | gh auth login --with-token",
      "docker login -u me --password-stdin <<< $",
      "echo -n me:$ | base64",
      "psql -c \"ALTER USER me PASSWORD '$'\"",
      "mysql -e \"CREATE USER me IDENTIFIED BY '$'\"",
      "mysqladmin -u root password $",
      "redis-cli AUTH $",
      "redis-cli CONFIG SET requirepass $",
      "redis-server --requirepass $",
      "security add-generic-password -a me -s svc -w $",
      "security unlock-keychain -p $ login.keychain",
      "ssh-keygen -t ed25519 -N $ -f key",
      "ldapsearch -D cn=me -w $ -b dc=x",
      "htpasswd -b .htpasswd me $",
      "htpasswd -nb me $",
      "sqlcmd -S db -U sa -P $ -Q x",
      "sqlplus me/$@db",
      "mosquitto_pub -u me -P $ -t x -m y",
      "rabbitmqctl add_user me $",
      "mc alias set s3 https://s3.example.com ACCESSID $",
      "lftp -u me,$ ftp.example.com",
      "smbclient //srv/x -U me%$",
      "mount -t cifs //srv/x /mnt -o username=me,password=$,uid=1000",
      "nmcli dev wifi connect Home password $",
      "http -a me:$ https://a.b",
      "xh -a me:$ https://a.b",
      "tool --server.password $",
      'python -c \'connect(host="h",password="$")\'',
      "python -c \"connect({'password': '$'})\"",
      "bash -c 'cat > .env <<EOF\nOPENAI_API_KEY=$\nDEBUG=1\nEOF'",
      "bash -c 'cat > c.toml <<EOF\napi_key = \"$\"\nEOF'",
      "bash -c 'cat > c.yml <<EOF\npassword: $\nport: 5432\nEOF'",
      "bash -c 'printf \"machine a.b login me password $\\n\" >> ~/.netrc'",
      "fish -c 'set -gx OPENAI_API_KEY $'",
      "git remote set-url origin https://me:$@github.com/me/x.git",
      "git clone https://$@github.com/me/x.git",
      'git -c http.extraheader="AUTHORIZATION: basic $" fetch',
      'tool ["--password","$"]',
      "xfreerdp /u:me /p:$ /v:host",
      "veracrypt -t -p $ a.hc",
      "influx -username me -password $",
      "sshpass -p $ ssh h",
      "redis-cli -a $ PING",
      "mysql -uroot -p$ db",
      "tool --auth-token=$",
      "postgres://me:$@db/app",
      "gcloud run deploy --set-env-vars=API_KEY=$,DEBUG=1",
      "docker run -e POSTGRES_PASSWORD=$ -p 5432:5432 postgres",
      "docker exec db mysql -uroot -p$ app",
      "az storage blob list --account-key $",
      "DefaultEndpointsProtocol=https;AccountName=x;AccountKey=$==;EndpointSuffix=a.b",
      'ssh h "mongosh -p $ mydb"',
      "docker login -u redis -p $ registry",
      "postgres://me:a/b$@db/app",
      "postgres://me:a@b$@db/app",
      "aws --profile p configure set x.aws_secret_access_key $",
      "openssl passwd -6 $",
      "bash -c 'mongosh -p $\ncp -p file dest'",
    ]) {
      const command = template.replaceAll("$", secret);
      expect(sanitizeProcessCommand(command), command).not.toContain(secret);
      expect(sanitizeDiagnosticText(`Command failed: ${command}`), command).not.toContain(secret);
    }
    for (const token of [
      `sk_${"live"}_madeUp0123456789abcdef`,
      `glpat-${"madeUp"}0123456789abcdef`,
      `tskey-auth-${"madeUp"}0123456789abcdef`,
      `123456789:AA${"madeUp".repeat(5)}abc`,
    ]) {
      expect(sanitizeDiagnosticText(`the server said ${token} is wrong`)).toBe(
        "the server said [REDACTED] is wrong",
      );
    }
  });

  it("keeps the rest of a command readable", () => {
    for (const [command, expected] of [
      ["mongosh -u root -p x1 mydb", "mongosh -u root -p [REDACTED] mydb"],
      ["curl -sSu me:x1 https://a.b", "curl -sSu me:[REDACTED] https://a.b"],
      ["curl --cert client.pem:x1 https://a.b", "curl --cert client.pem:[REDACTED] https://a.b"],
      ["sqlplus me/x1@db", "sqlplus me/[REDACTED]@db"],
      ["htpasswd -b .htpasswd me x1", "htpasswd -b .htpasswd me [REDACTED]"],
      [
        "openssl rsa -passin pass:x1 -in key.pem",
        "openssl rsa -passin pass:[REDACTED] -in key.pem",
      ],
      [
        "gcloud run deploy --set-env-vars=API_KEY=x1,DEBUG=1",
        "gcloud run deploy --set-env-vars=API_KEY=[REDACTED],DEBUG=1",
      ],
      ["mongosh -p x1 ; cp -p file dest", "mongosh -p [REDACTED] ; cp -p file dest"],
      ["bash -c 'mongosh -p x1\ncp -p a b'", "bash -c 'mongosh -p [REDACTED] cp -p a b'"],
      ["tool --server.password x1 --port 80", "tool --server.password [REDACTED] --port 80"],
    ] as const) {
      expect(sanitizeProcessCommand(command)).toBe(expected);
    }
  });

  it("never hides ports, paths, names, or the same letters of other tools", () => {
    for (const command of [
      "docker run -p 8080:80 web",
      "docker run -d --name mongo -p 27017:27017 mongo",
      "docker run --name mysql -p3306:3306 mysql:8",
      "docker run -d --name redis -p 6379:6379 redis",
      "docker run -e A=1 -l mysql -p3306:3306 mysql:8",
      "kubectl create configmap app --from-literal=color=blue",
      "aws s3api list-objects --bucket x --starting-token 5",
      "git config user.signingkey ABCD1234",
      "aws ssm put-parameter --name /app/port --value 8080 --type String",
      "vault login -method=oidc",
      "git checkout -b fix/token-refresh",
      "python train.py --max-tokens 4096 --tokenizer gpt2",
      "sudo -u postgres psql -p 5433",
      "podman run -p 127.0.0.1:5432:5432 postgres",
      "docker compose -p myproject up",
      "docker build --secret id=npm,src=.npmrc .",
      "ssh -p 2222 me@host",
      "scp -P 2222 a me@host:/b",
      "mkdir -p /srv/app/data",
      "cp -p a b",
      "ps -p 1234",
      "unzip -p a.zip file.txt",
      "zip -r out.zip dir",
      "7z l out.7z",
      "mysql -u root -p mydb",
      "mysql -P 3307 -h db app",
      "psql -p 5432 -h db app",
      "mongosh --port 27017 mydb",
      "openssl s_client -connect a.b:443",
      "openssl x509 -in c.pem -noout",
      "openssl rsa -passin file:/etc/pass.txt -in k",
      "openssl rsa -passin env:KEYPASS -in k",
      "ngrok http 3000",
      "aws configure get region",
      "aws configure set region us-east-1",
      "aws s3 cp a s3://b/c",
      "git push -u origin main",
      "git log --grep token -p src/a.ts",
      "git config --global user.name Me",
      'git commit -m "Fix token refresh: password field keeps focus"',
      "git clone git@github.com:me/x.git",
      "git show abc123:src/token.ts",
      "npm config set registry https://registry.npmjs.org/",
      "npm install react@18.2.0 typescript@5",
      "npx jsr:@std/x@1 npm:react@18",
      "docker pull nginx:1.25@sha256:0123456789abcdef",
      "curl -x proxy:8080 https://a.b",
      "curl -o out.json https://a.b/c?page=2",
      "curl -su https://a.b",
      "rsync -avz --password-file=/etc/r.txt a b",
      "node --max-old-space-size=4096 app.js",
      "gh secret list",
      'gh pr create --title "Password reset" --body "Resets the password by mail"',
      "cargo login",
      "cargo test --package token -- --nocapture",
      "vault status",
      "kubectl get secret app -o yaml",
      "kubectl port-forward svc/db 5432:5432",
      "ps aux",
      "claude --resume 11111111-2222-3333-4444-555555555555",
      "vp test run src/password.test.ts --testTimeout=60000",
      "python3 -m http.server 8000",
      "echo done | tee out.txt",
      "echo hello | base64",
      "grep -rn password= src",
      "rg -n 'token: string' src",
      "tar -czpf a.tgz dir",
      "sed -n 1,20p secret.ts",
      "ls ~/.ssh/id_ed25519",
      "ffmpeg -i a.mp4 -pass 1 -f null out",
      "ffmpeg -i a.mp4 -pass 2 b.mp4",
      "make test -j8 PASS=1",
      "htop -p 1234",
      "strace -p 1234 -o out",
      "lsof -i :5432 -p 123",
      "docker login registry.example.com",
      "docker login -u me",
      "helm install -n prod web ./chart -f values.yaml",
      "netstat -anp tcp",
      "case x in *--no-ask-password*) set -- --no-ask-password '\"$@\"' ;; esac",
      "fetch(`http://127.0.0.1:${port}/@vite/client`)",
      "mongosh -p --host db",
      "mysql -p x ; cp -p a b",
      "readonly token: Uint8Array | undefined;",
      "const credentials = R2BucketS3Credentials;",
    ]) {
      expect(sanitizeProcessCommand(command)).toBe(command);
      expect(sanitizeDiagnosticText(command)).toBe(command);
    }
  });

  it("redacts secret-looking CLI flags, headers, auth pairs, and inline env vars", () => {
    const markerA = "synthetic-tok-alpha-99887766";
    const markerB = "synthetic-pass-beta-55443322";
    const markerC = "synthetic-header-gamma-112233";
    const markerD = "synthetic-env-delta-445566";

    const command = [
      `env OPENAI_API_KEY=${markerD} AUTH_MODE=local MAX_TOKENS=4096`,
      `curl -H "Authorization: Bearer ${markerA}"`,
      `-H "X-Api-Key: ${markerC}"`,
      `-H "Content-Type: application/json"`,
      `-u alice:${markerB}`,
      `--webhook-secret=${markerB}`,
      `--api-key ${markerA}`,
      `--cookie "session=${markerC}"`,
      `--max-tokens 4096`,
      `--token-file /etc/t3/token`,
      `--no-auth`,
      `https://api.example.com/v1/run`,
    ].join(" ");

    const sanitized = sanitizeProcessCommand(command);

    expect(sanitized).not.toContain(markerA);
    expect(sanitized).not.toContain(markerB);
    expect(sanitized).not.toContain(markerC);
    expect(sanitized).not.toContain(markerD);
    expect(sanitized).toContain("OPENAI_API_KEY=[REDACTED]");
    expect(sanitized).toContain("AUTH_MODE=local");
    expect(sanitized).toContain("MAX_TOKENS=4096");
    expect(sanitized).toContain('-H "Authorization: Bearer [REDACTED]"');
    expect(sanitized).toContain('-H "X-Api-Key: [REDACTED]"');
    expect(sanitized).toContain('-H "Content-Type: application/json"');
    expect(sanitized).toContain("-u alice:[REDACTED]");
    expect(sanitized).toContain("--webhook-secret=[REDACTED]");
    expect(sanitized).toContain("--api-key [REDACTED]");
    expect(sanitized).toContain('--cookie "[REDACTED]"');
    expect(sanitized).toContain("--max-tokens 4096");
    expect(sanitized).toContain("--token-file /etc/t3/token");
    expect(sanitized).toContain("--no-auth");
  });

  it("redacts a sensitive name followed by a qualifier", () => {
    const hex = "9f2c4e6a8b0d1f3e5a7c9b1d3f5e7a9c";
    for (const [command, expected] of [
      [`env SECRET_KEY_BASE=${hex} rails server`, "env SECRET_KEY_BASE=[REDACTED] rails server"],
      [`MY_TOKEN_VALUE=${hex} node app.js`, "MY_TOKEN_VALUE=[REDACTED] node app.js"],
      [`tool --api-key-v2 ${hex} run`, "tool --api-key-v2 [REDACTED] run"],
      [`tool --api-key-v2=${hex} run`, "tool --api-key-v2=[REDACTED] run"],
    ] as const) {
      expect(sanitizeProcessCommand(command)).toBe(expected);
    }
    expect(sanitizeProcessCommand("tool --token-count 5 --base-url x")).toBe(
      "tool --token-count 5 --base-url x",
    );
  });

  it("redacts a secret name after another = or inside a dotted setting", () => {
    const secret = "synthetic-tok-alpha-99887766";
    for (const [command, expected] of [
      ["docker run --env=OPENAI_API_KEY=$ web", "docker run --env=OPENAI_API_KEY=[REDACTED] web"],
      ["codex -c model_providers.x.api_key=$", "codex -c model_providers.x.api_key=[REDACTED]"],
      ['codex -c model.api_key="$"', 'codex -c model.api_key="[REDACTED]"'],
      ["helm install --set auth.password=$ web", "helm install --set auth.password=[REDACTED] web"],
      ["java -Ddb.password=$ -jar web.jar", "java -Ddb.password=[REDACTED] -jar web.jar"],
      ["npm config set //host/:_authToken=$", "npm config set //host/:_authToken=[REDACTED]"],
    ] as const) {
      expect(sanitizeProcessCommand(command.replace("$", secret))).toBe(expected);
    }
    const harmless =
      "docker run --env=NODE_ENV=test --label=app.name=web -c model.id=gpt --set a.max_tokens=9";
    expect(sanitizeProcessCommand(harmless)).toBe(harmless);
  });

  it("redacts realistic unquoted native sampler argv headers without dropping benign headers", () => {
    const apiKey = "synthetic-unquoted-key-7711";
    const privTok = "synthetic-private-tok-8822";
    const authTok = "synthetic-auth-tok-9933";
    const cookieVal = "synthetic-cookie-val-4455";

    const cmd = [
      `curl -H X-Api-Key: ${apiKey}`,
      `-H Private-Token: ${privTok}`,
      `-H X-Auth-Token: ${authTok}`,
      `-H Authorization: token ${authTok}`,
      `-H Cookie: sid=${cookieVal}; theme=dark`,
      `-H Content-Type: application/json`,
      `--header=X-Api-Key: ${apiKey}`,
      `https://api.example.com/v1/items`,
    ].join(" ");

    const sanitized = sanitizeProcessCommand(cmd);

    for (const secret of [apiKey, privTok, authTok, cookieVal]) {
      expect(sanitized).not.toContain(secret);
    }
    expect(sanitized).toContain("-H X-Api-Key: [REDACTED]");
    expect(sanitized).toContain("-H Private-Token: [REDACTED]");
    expect(sanitized).toContain("-H X-Auth-Token: [REDACTED]");
    expect(sanitized).toContain("-H Authorization: token [REDACTED]");
    expect(sanitized).toContain("-H Content-Type: application/json");
    expect(sanitized).toContain("--header=X-Api-Key: [REDACTED]");
    expect(sanitized).toContain("https://api.example.com/v1/items");
  });

  it("avoids over-redacting prose, Claude session IDs, and Vite URLs while catching DB/key secrets", () => {
    const sessionUuid = "11111111-2222-3333-4444-555555555555";
    const pgPass = "synthetic-pg-pass-1122";
    const mysqlPass = "synthetic-mysql-pass-3344";
    const redisPass = "synthetic-redis-pass-5566";
    const stripeKey = "synthetic-stripe-val-7788";

    expect(sanitizeDiagnosticText("basic validation failed for input")).toBe(
      "basic validation failed for input",
    );
    expect(sanitizeDiagnosticText("Basic auth required on endpoint")).toBe(
      "Basic auth required on endpoint",
    );
    expect(sanitizeDiagnosticText("bearer validation error")).toBe("bearer validation error");
    expect(sanitizeDiagnosticText("http://localhost:5173/@vite/client")).toBe(
      "http://localhost:5173/@vite/client",
    );
    expect(sanitizeProcessCommand(`claude --session-id ${sessionUuid} --print`)).toBe(
      `claude --session-id ${sessionUuid} --print`,
    );
    expect(sanitizeDiagnosticText(`{"sessionId":"${sessionUuid}","ok":true}`)).toBe(
      `{"sessionId":"${sessionUuid}","ok":true}`,
    );

    const dbCmd = sanitizeProcessCommand(
      `env PGPASSWORD=${pgPass} MYSQL_PWD=${mysqlPass} STRIPE_KEY=${stripeKey} PUBLIC_KEY=keep-pub CACHE_KEY=v1 psql -h localhost`,
    );
    expect(dbCmd).not.toContain(pgPass);
    expect(dbCmd).not.toContain(mysqlPass);
    expect(dbCmd).not.toContain(stripeKey);
    expect(dbCmd).toContain("PGPASSWORD=[REDACTED]");
    expect(dbCmd).toContain("MYSQL_PWD=[REDACTED]");
    expect(dbCmd).toContain("STRIPE_KEY=[REDACTED]");
    expect(dbCmd).toContain("PUBLIC_KEY=keep-pub");
    expect(dbCmd).toContain("CACHE_KEY=v1");

    expect(sanitizeProcessCommand(`mysql -u root -p${mysqlPass} mydb`)).toBe(
      "mysql -u root -p[REDACTED] mydb",
    );
    expect(sanitizeProcessCommand("mysql -u root -p mydb")).toBe("mysql -u root -p mydb");
    expect(sanitizeProcessCommand(`redis-cli -a ${redisPass} PING`)).toBe(
      "redis-cli -a [REDACTED] PING",
    );
    expect(sanitizeProcessCommand(`redis-cli -a${redisPass} PING`)).toBe(
      "redis-cli -a[REDACTED] PING",
    );
  });

  it("redacts URL credentials, query/hash tokens, signed routes, nested shells, JSON secrets, and known token shapes", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzeW50aGV0aWMifQ.c2lnbmF0dXJlLW1hcmtlcg";
    const gh = "ghp_synthetic1234567890abcdef";
    const sk = "sk-proj-synthetic1234567890abcdef";
    const dbPass = "syntheticDbPass99";
    const hookTok = "synthetic-hook-token";

    const command = [
      `sh -c "GH_TOKEN=${gh} curl --data '{\\"api_key\\":\\"${sk}\\",\\"max_tokens\\":\\"4096\\"}'`,
      `https://user:${dbPass}@example.com/pair?token=${hookTok}&next=/home#access_token=${hookTok}`,
      `postgres://admin:${dbPass}@db.internal:5432/app`,
      `http://localhost:3773/api/hooks/task1/${hookTok}`,
      `cloudflared tunnel run --token ${jwt}"`,
    ].join(" ");

    const sanitized = sanitizeProcessCommand(command);

    for (const secret of [jwt, gh, sk, dbPass, hookTok]) {
      expect(sanitized).not.toContain(secret);
    }
    expect(sanitized).toContain(
      "https://[REDACTED]@example.com/pair?token=[REDACTED]&next=/home#access_token=[REDACTED]",
    );
    expect(sanitized).toContain("postgres://admin:[REDACTED]@db.internal:5432/app");
    expect(sanitized).toContain("http://localhost:3773/api/hooks/task1/[REDACTED]");
    expect(sanitized).toContain("cloudflared tunnel run --token [REDACTED]");
    expect(sanitized).toContain('\\"max_tokens\\":\\"4096\\"');
  });

  it("handles sshpass passwords, PEM blocks, and control characters without harming benign commands", () => {
    const pass = "synthetic-ssh-pass";
    expect(sanitizeProcessCommand(`sshpass -p ${pass} ssh host`)).toBe(
      "sshpass -p [REDACTED] ssh host",
    );
    expect(sanitizeProcessCommand(`sshpass -p${pass} ssh host`)).toBe(
      "sshpass -p[REDACTED] ssh host",
    );
    expect(sanitizeProcessCommand("git push -u origin main")).toBe("git push -u origin main");
    expect(sanitizeProcessCommand("git clone ssh://git@github.com/org/repo.git")).toBe(
      "git clone ssh://git@github.com/org/repo.git",
    );
    expect(sanitizeProcessCommand("codex\0app-server\n--port\r3773")).toBe(
      "codex app-server --port 3773",
    );

    const pem = "-----BEGIN PRIVATE KEY-----\nSYNTHETICKEYDATA\n-----END PRIVATE KEY-----";
    const cause = `spawn failed\nwith key ${pem}\nand Bearer synthetic-bearer-token-1234`;
    const redactedCause = sanitizeDiagnosticText(cause);
    expect(redactedCause).toBe("spawn failed\nwith key [REDACTED]\nand Bearer [REDACTED]");
  });

  it("handles wrapped native commands and a quote inside a word", () => {
    const marker = "temporary-diagnostic-marker";
    for (const line of [
      `bash -c sshpass -p ${marker} ssh host`,
      `/bin/bash -lc "timeout 10 /usr/bin/mysql -p${marker}"`,
      `sudo -u test redis-cli -a ${marker} --help`,
      `timeout 20 curl -b ${marker} https://example.org`,
      `curl -m don't -HX-Api-Key: ${marker} https://example.org`,
      `curl -m don't -u user:${marker} https://example.org`,
      `bash -c 'curl -b ${marker} https://example.org'`,
    ]) {
      expect(sanitizeProcessCommand(line)).not.toContain(marker);
    }
    expect(sanitizeProcessCommand("docker run -u 1000:1000 web")).toBe(
      "docker run -u 1000:1000 web",
    );
    const long = "f".repeat(128 * 1024);
    expect(sanitizeDiagnosticText(long)).toBe(long);
    expect(
      sanitizeDiagnosticText("postgres://owner:temporary-diagnostic-marker@localhost"),
    ).not.toContain(marker);
  });

  it("sanitizes a new argv once, including changes and evictions", () => {
    let calls = 0;
    const cache = createProcessCommandSanitizer(1, (raw) => {
      calls++;
      return sanitizeProcessCommand(raw);
    });
    const id = { pid: 1, startTimeMs: 42 };
    cache(id, "curl --user me:fake");
    cache(id, "curl --user me:fake");
    expect(calls).toBe(1);
    cache(id, "curl --user me:another");
    expect(calls).toBe(2);
    cache({ ...id, pid: 2 }, "curl --user me:another");
    cache(id, "curl --user me:another");
    expect(calls).toBe(4);
  });

  it.effect(
    "sanitizes resource telemetry snapshots and history across RPC boundaries with memoization",
    () =>
      Effect.gen(function* () {
        const marker = "synthetic-telemetry-rpc-secret-6611";
        const readAt = DateTime.makeUnsafe("2026-05-05T10:00:00.000Z");
        const cache = createProcessCommandSanitizer(2);
        const id = { pid: 9_100, startTimeMs: 42_000 };
        const first = cache(id, `curl -H X-Api-Key: ${marker} https://example.com`);
        const second = cache(id, `curl -H X-Api-Key: ${marker} https://example.com`);
        expect(first).toBe("curl -H X-Api-Key: [REDACTED] https://example.com");
        expect(second).toBe(first);

        const totals = {
          processCount: 1,
          currentCpuPercent: 1,
          cpuTimeMs: 100,
          currentRssBytes: 1024,
          peakRssBytes: 2048,
          ioReadBytes: 0,
          ioWriteBytes: 0,
          ioReadBytesPerSecond: 0,
          ioWriteBytesPerSecond: 0,
          processStarts: 1,
          processExits: 0,
        };
        const rawSnapshot: ResourceTelemetrySnapshot = {
          readAt,
          sampleIntervalMs: 1_000,
          processes: [
            {
              identity: id,
              ppid: process.pid,
              childPids: [],
              depth: 1,
              name: "curl",
              command: `curl -H X-Api-Key: ${marker} https://api.example.com/v1`,
              status: "Running",
              category: "server-child",
              cpuPercent: 1,
              cpuTimeMs: 100,
              residentBytes: 1_024,
              peakResidentBytes: 2_048,
              virtualBytes: 4_096,
              ioReadBytes: 0,
              ioWriteBytes: 0,
              ioReadBytesPerSecond: 0,
              ioWriteBytesPerSecond: 0,
              ioSemantics: "storage",
              runTimeMs: 1_000,
              firstSeenAt: readAt,
              lastSeenAt: readAt,
            },
          ],
          groups: { backend: totals, electron: totals, monitor: totals, allT3: totals },
          power: {
            source: "unknown",
            idle: "unknown",
            idleSeconds: null,
            locked: "unknown",
            suspended: false,
            onBattery: "unknown",
            lowPowerMode: "unknown",
            thermalState: "unknown",
            stale: true,
            updatedAt: readAt,
          },
          speedLimitPercent: Option.none(),
          attribution: { readAt, entries: [] },
          health: {
            native: {
              status: "degraded",
              lastSampleAt: Option.some(readAt),
              lastError: Option.some(`Authorization: Bearer ${marker}`),
            },
            desktop: {
              status: "healthy",
              lastSampleAt: Option.some(readAt),
              lastError: Option.none(),
            },
            sidecarVersion: Option.some("0.1.0"),
            sidecarPid: Option.some(8_000),
            restartCount: 0,
            collectionDurationMicros: 50,
            scannedProcessCount: 1,
            retainedProcessCount: 1,
            inaccessibleProcessCount: 0,
          },
        };

        const rawHistory: ResourceTelemetryHistory = {
          readAt,
          windowMs: 60_000,
          bucketMs: 10_000,
          sampleIntervalMs: 1_000,
          retainedSampleCount: 1,
          buckets: [],
          topProcesses: [
            {
              identity: id,
              ppid: process.pid,
              depth: 1,
              name: "curl",
              command: `curl -H Authorization: token ${marker} https://api.example.com`,
              category: "server-child",
              firstSeenAt: readAt,
              lastSeenAt: readAt,
              currentCpuPercent: 1,
              avgCpuPercent: 1,
              maxCpuPercent: 1,
              cpuTimeMs: 100,
              currentRssBytes: 1_024,
              peakRssBytes: 2_048,
              ioReadBytes: 0,
              ioWriteBytes: 0,
              ioSemantics: "storage",
              sampleCount: 1,
            },
          ],
          health: rawSnapshot.health,
        };

        const client = resourceTelemetryHandlers({
          readHistory: () => Effect.succeed(rawHistory),
          retry: Effect.succeed({ accepted: true, snapshot: rawSnapshot }),
          subscribe: Effect.succeed({ latest: rawSnapshot, changes: Stream.make(rawSnapshot) }),
        });

        const history = yield* client[WS_METHODS.serverGetResourceTelemetryHistory]({
          windowMs: 60_000,
          bucketMs: 10_000,
        });
        expect(history.topProcesses[0]?.command).toBe(
          "curl -H Authorization: token [REDACTED] https://api.example.com",
        );
        expect(Option.getOrUndefined(history.health.native.lastError)).toBe(
          "Authorization: Bearer [REDACTED]",
        );

        const retried = yield* client[WS_METHODS.serverRetryResourceTelemetry]();
        expect(retried.snapshot.processes[0]?.command).toBe(
          "curl -H X-Api-Key: [REDACTED] https://api.example.com/v1",
        );

        const streamed = yield* Stream.runCollect(client[WS_METHODS.subscribeResourceTelemetry]());
        expect(Array.from(streamed)).toHaveLength(2);
        expect(Array.from(streamed)[1]?.processes[0]?.command).not.toContain(marker);
        expect(rawSnapshot.processes[0]?.command).toContain(marker);
        expect(Array.from(streamed)[0]?.processes[0]?.command).toBe(
          "curl -H X-Api-Key: [REDACTED] https://api.example.com/v1",
        );
      }).pipe(Effect.scoped),
  );
});
