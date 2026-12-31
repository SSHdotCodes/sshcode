import { describe, expect, it } from "@effect/vitest";

import {
  hideSecretsFromReaders,
  isSecretField,
  sanitizeDiagnosticText,
  sanitizeProcessCommand,
  titleFromText,
} from "./secretText.ts";
import { startCpuTimer } from "./testing/cpuTime.ts";

const secret = "madeUp0123456789abcdefABCDEF";

describe("titleFromText", () => {
  it("leaves out an emoji that the cut would go through", () => {
    const text = `${"a".repeat(79)}🎉 done`;
    expect(titleFromText(text, 80)).toBe("a".repeat(79));
    expect(titleFromText(text, 81)).toBe(`${"a".repeat(79)}🎉`);
  });
});

describe("hideSecretsFromReaders", () => {
  it("hides keys and passwords in prose, output and patches", () => {
    for (const text of [
      `Use ghp_${secret} for the release`,
      `HOME=/home/me\nOPENAI_API_KEY=${secret}\nDEBUG=1`,
      `The app connects to postgres://me:${secret}@db/app`,
      `docker login -u me -p ${secret} registry`,
      `curl -H "Authorization: Bearer ${secret}" https://a.b`,
      `+API_KEY=${secret}\n-API_KEY=old${secret}`,
      `+  password: ${secret}\n+  port: 5432`,
      `{"access_token":"${secret}","expires_in":3600}`,
    ]) {
      expect(hideSecretsFromReaders(text), text).not.toContain(secret);
    }
  });

  it("hides the password of a command written as code in a message, or right behind a mark", () => {
    for (const [before, after] of [
      ["Then run `", "`, please."],
      ["x=$(", " && true)"],
      ["cd a&&", " "],
      ["!", " "],
      ["C:\\>", " "],
      ['["ls", "', '", "pwd"]'],
    ]) {
      const shown = hideSecretsFromReaders(`${before}docker login -u me -p ${secret}${after}`);
      expect(shown).toBe(`${before}docker login -u me -p [REDACTED]${after}`);
      expect(hideSecretsFromReaders(shown)).toBe(shown);
    }
    for (const text of [
      "Use `docker login` and then `-p foo`, or `ssh -p 2222 host`.",
      "The `mysql` -p option asks; $(docker port web) and (docker -p flag) do not.",
    ]) {
      expect(hideSecretsFromReaders(text)).toBe(text);
    }
  });

  it("hides them in settings files and in what programs print", () => {
    for (const text of [
      `<server><username>me</username><password>${secret}</password></server>`,
      `<key>OPENAI_API_KEY</key>\n<string>${secret}</string>`,
      `<add key="ApiKey" value="${secret}" />`,
      `- name: DB_PASSWORD\n  value: ${secret}\n- name: PORT\n  value: 80`,
      `{"name":"DB_PASSWORD","value":"${secret}"}`,
      `{"value":"${secret}","name":"DB_PASSWORD"}`,
      `Server=h;Uid=sa;Pwd=${secret};`,
      `'password' => '${secret}',`,
      `define('DB_PASSWORD', '${secret}');`,
      `password := "${secret}"`,
      `let apiKey: String = "${secret}"`,
      `variable "db_password" { default = "${secret}" }`,
      `ENV API_KEY ${secret}`,
      `Key         Value\n---         -----\npassword    ${secret}\nusername    me`,
      `| DB_PASSWORD | ${secret} |`,
      `A=1\0API_KEY=${secret}\0B=2`,
      `The password is ${secret}.`,
      `ValueError: invalid api key '${secret}'`,
      `me:$6$saltsalt$${secret}:19000:0:99999:7:::`,
      `apiVersion: v1\ndata:\n  password: c2VjcmV0LW1hZGUtdXA=\nkind: Secret`,
    ]) {
      for (const hide of [hideSecretsFromReaders, sanitizeDiagnosticText]) {
        const shown = hide(text);
        expect(shown, text).toContain("[REDACTED]");
        expect(shown).not.toContain(secret);
        expect(shown).not.toContain("c2VjcmV0");
      }
    }
    for (const text of [
      `{"name":"react-token-list","value":"18.2.0abc"}`,
      `- name: NODE_ENV\n  value: production1`,
      `<key>CFBundleVersion</key><string>1.2.3beta45</string>`,
      `password    username    created`,
      `db-password   Opaque   1   3d`,
      `jsonwebtoken   9.0.2-beta1`,
      `| token | The token of the user |`,
      `The token is expired, and the password is at least 12 characters`,
      `Unexpected token 'const' at line 12`,
      `const token: Token = await x()`,
      `token => decode64(token)`,
      `setItem("token", "expired")`,
      `ENV NODE_VERSION 20.1.0abc`,
      `s/$1$2/abcdefghijklmnopqrstuvwxyz0123/`,
    ]) {
      expect(sanitizeDiagnosticText(text)).toBe(text);
      expect(hideSecretsFromReaders(text)).toBe(text);
    }
  });

  it("hides them in JSON, lists of words, quoted commands and joined lines", () => {
    const json = (value: unknown) => JSON.stringify(value);
    const command = `docker login -u me -p ${secret} registry`;
    const words = command.split(" ");
    const [program, ...args] = words;
    const shapes = [
      json({ command, description: "x" }),
      json({ a: json({ command, b: json({ command }) }) }),
      json({ stdout: `A=1\nAPI_KEY=${secret}\nB="2"\n` }),
      json(words),
      json({ command: program, args }),
      JSON.stringify(words, null, 2),
      `spawnargs: [ ${words.map((word) => `'${word}'`).join(", ")} ]`,
      `/bin/bash -lc "tool --password ${secret}"`,
      `/bin/bash -lc 'python -c "connect({'\\''password'\\'': '\\''${secret}'\\''})"'`,
      `bash -c "cat > c.toml <<EOF\napi_key = \\"${secret}\\"\nEOF\nexport API_KEY=\\"${secret}\\""`,
      `ssh me@host "cat > .env <<EOF\nAPI_KEY=\\"${secret}\\"\nEOF"`,
      `docker login \\\n  -u me \\\n  -p ${secret} registry`,
      `x:\n\t@${command}`,
      `<code>${command}</code>`,
      `+RUN ${command}\n-${command}`,
    ];
    for (const shape of shapes) {
      for (const hide of [hideSecretsFromReaders, sanitizeDiagnosticText, sanitizeProcessCommand]) {
        const shown = hide(shape);
        expect(shown, shape).not.toContain(secret);
        expect(shown).toContain("[REDACTED]");
        if (/^[[{]/.test(shape)) expect(() => JSON.parse(shown)).not.toThrow();
      }
      expect(hideSecretsFromReaders(shape).split("\n")).toHaveLength(shape.split("\n").length);
    }
    const harmless = json({
      a: json({ command: 'docker run -p 80:80 "web"', args: ["-rn", "password=", "src"] }),
    });
    expect(sanitizeDiagnosticText(harmless)).toBe(harmless);
  });

  it("reads any text to its end, however its quotes are nested or left open", () => {
    // Each of these once ran out of stack, or took seconds.
    for (const text of [
      `é"${`"'\\''docker login`.repeat(2_000)}`,
      `mysql ${'\\"'.repeat(30_000)}`,
      `mysql ${"'".repeat(30_000)}'\\''`,
    ]) {
      for (const hide of [hideSecretsFromReaders, sanitizeDiagnosticText, sanitizeProcessCommand]) {
        expect(hide(`${text} docker login -p ${secret}`).length).toBeGreaterThan(100);
      }
    }
  });

  it("stays linear on long repeated flags, settings, and assignments", () => {
    const cases: ReadonlyArray<
      readonly [part: string, count: number, end: string, hide: (text: string) => string]
    > = [
      ["--value a ", 10_000, "--secret-string", hideSecretsFromReaders],
      ["--value a ", 10_000, "--secret-string", sanitizeProcessCommand],
      ["password:", 25_000, " password:", hideSecretsFromReaders],
      ["token=", 10_000, " API_KEY=", hideSecretsFromReaders],
      ["secret=id=", 10_000, " API_KEY=", sanitizeDiagnosticText],
    ];
    for (const [part, count, end, hide] of cases) {
      const fastest = (size: number) => {
        const text = `aws ssm ${part.repeat(size)}${end}${end.endsWith("=") ? "" : " "}${secret}`;
        return Math.min(
          ...[1, 2, 3].map(() => {
            const elapsed = startCpuTimer();
            const shown = hide(text);
            const took = elapsed();
            expect(shown).not.toContain(secret);
            expect(shown).toContain("[REDACTED]");
            return took;
          }),
        );
      };
      // Four times the text may not take sixteen times as long, on a slow computer either.
      expect(fastest(count), part).toBeLessThan(10 * fastest(count / 4) + 50);
    }
  });

  it("keeps shell redirections after sensitive flags so here-string secrets are hidden", () => {
    for (const hide of [hideSecretsFromReaders, sanitizeDiagnosticText, sanitizeProcessCommand]) {
      const shown = hide(`gh auth login --with-token <<< ${secret}`);
      expect(shown).toBe("gh auth login --with-token <<< [REDACTED]");
      expect(shown).not.toContain(secret);
    }
    expect(sanitizeProcessCommand("gh auth login --with-token < token.txt")).toBe(
      "gh auth login --with-token < token.txt",
    );
  });

  it("keeps IPv6 URLs, Discord webhook IDs, and commands after prose words, and hides standalone hashes", () => {
    for (const text of [
      "http://[::1]:3000/@vite/client",
      "http://[2001:db8::1]:8080/packages/@scope/pkg",
      "Use https and run ls -a src/index.ts",
      "Fix http server then cp -a dist/ out/",
      "Start mongo and mkdir -p /data/db",
      "Connect to mongo via ssh -p 2222 box",
      "On the fly, run ssh -t host",
    ]) {
      expect(hideSecretsFromReaders(text), text).toBe(text);
      expect(sanitizeDiagnosticText(text), text).toBe(text);
    }
    expect(
      sanitizeDiagnosticText(`https://discord.com/api/webhooks/123456789012345678/${secret}`),
    ).toBe("https://discord.com/api/webhooks/123456789012345678/[REDACTED]");
    expect(sanitizeDiagnosticText(`$2b$10$abcdefghijklmnopqrstuu${secret}`)).toBe("[REDACTED]");
  });

  it("does not drop secret-argument context on URL paths or subcommands", () => {
    for (const command of [
      `curl https://api.example.com/ping -u admin:${secret}`,
      `curl https://api.example.com/diff -u admin:${secret}`,
      `curl https://api.example.com/mongo -u admin:${secret}`,
      `redis-cli ping -a ${secret}`,
      `fly ssh console -t ${secret}`,
      `mysql go -p${secret}`,
    ]) {
      for (const hide of [hideSecretsFromReaders, sanitizeDiagnosticText, sanitizeProcessCommand]) {
        const shown = hide(command);
        expect(shown, command).not.toContain(secret);
        expect(shown, command).toContain("[REDACTED]");
      }
    }
  });

  it("leaves source code as it is", () => {
    for (const text of [
      `<Input type="password" password={password} token={token} />`,
      `const token = await readToken(session.token);`,
      `headers: { authorization: authorization, cookie: cookie },`,
      `readonly authorization: string | undefined;`,
      `const kind = mode === "qr" ? "token" : "password-less";`,
      "`${origin}/ws?protocol=2&wsTicket=${ticket}`",
      `app.post("/api/hooks/:hookId/:token", handler);`,
      `import { token } from "./token.ts";`,
      `{ "password": "At least 12 characters" }`,
      `if (!password) throw new Error("password: required");`,
      `docker run -p 5432:5432 postgres`,
    ]) {
      expect(hideSecretsFromReaders(text)).toBe(text);
    }
  });

  it("keeps every line of a patch, also where a private key goes", () => {
    const patch = [
      "@@ -0,0 +1,5 @@",
      "+const key = `",
      "+-----BEGIN PRIVATE KEY-----",
      `+${secret}`,
      `+${secret}`,
      "+-----END PRIVATE KEY-----",
      "+`;",
      ' TOKEN="first',
      ' second"',
    ].join("\n");
    const shown = hideSecretsFromReaders(patch);
    expect(shown).not.toContain(secret);
    expect(shown.split("\n").map((line) => line[0])).toEqual(
      patch.split("\n").map((line) => line[0]),
    );
  });

  it("hides hyphenated --set assignments, restic --password-command, .pgpass lines, and ANSI-colored secrets", () => {
    for (const text of [
      `helm install app chart --set a.password=${secret},a.api-key=otherSecret456`,
      `helm install app chart --set a.user=alice,a.api-key=${secret}`,
      `restic --password-command "echo ${secret}" backup /data`,
      `restic --password-command="printf %s ${secret}" snapshots`,
      `RESTIC_PASSWORD_COMMAND="echo ${secret}" restic backup /data`,
      `BORG_PASSCOMMAND="echo ${secret}" borg create ::a /data`,
      `db.example.com:5432:prod:admin:${secret}`,
      `localhost:5432:*:postgres:${secret}`,
      `*:*:*:postgres:${secret}`,
      `echo "localhost:5432:*:postgres:${secret}" > ~/.pgpass`,
      `\u001b[31mOPENAI_API_KEY\u001b[0m=\u001b[32msk-proj-${secret}\u001b[0m`,
      `\u001b[1mpassword\u001b[0m: \u001b[33m${secret}\u001b[0m`,
      `\u001b[36mAuthorization:\u001b[0m Bearer \u001b[33m${secret}\u001b[0m`,
      `\u001b[32msk-proj-${secret}\u001b[0m`,
    ]) {
      for (const hide of [hideSecretsFromReaders, sanitizeDiagnosticText, sanitizeProcessCommand]) {
        const shown = hide(text);
        expect(shown, `${hide.name}: ${text}`).not.toContain(secret);
        expect(shown, `${hide.name}: ${text}`).not.toContain("otherSecret456");
        expect(shown, `${hide.name}: ${text}`).toContain("[REDACTED]");
      }
    }
    // Benign cases remain untouched.
    expect(hideSecretsFromReaders("app.ts:4000:10:error:something")).toBe(
      "app.ts:4000:10:error:something",
    );
    expect(hideSecretsFromReaders("restic --password-file /etc/restic.pw backup /data")).toBe(
      "restic --password-file /etc/restic.pw backup /data",
    );
    expect(hideSecretsFromReaders("\u001b[32mAll tests passed\u001b[0m")).toBe(
      "\u001b[32mAll tests passed\u001b[0m",
    );
    // Non-secret colored lines keep their colors while secret lines are redacted with exact line count.
    const mixed = `\u001b[32mOK\u001b[0m\n\u001b[31mDB_PASSWORD\u001b[0m=\u001b[33m${secret}\u001b[0m`;
    expect(hideSecretsFromReaders(mixed)).toBe("\u001b[32mOK\u001b[0m\nDB_PASSWORD=[REDACTED]");
  });

  it("hides the secret word for cargo, vault, wandb, bw, ngrok, and rabbitmqctl even with options, without hiding other subcommands", () => {
    for (const [command, expected] of [
      [`cargo login ${secret}`, "cargo login [REDACTED]"],
      [`cargo login --registry crates-io ${secret}`, "cargo login --registry crates-io [REDACTED]"],
      [`cargo login --registry=crates-io ${secret}`, "cargo login --registry=crates-io [REDACTED]"],
      [`cargo login -v ${secret}`, "cargo login -v [REDACTED]"],
      [`cargo -vv login ${secret}`, "cargo -vv login [REDACTED]"],
      [`cargo --color always login ${secret}`, "cargo --color always login [REDACTED]"],
      [`bw --raw unlock ${secret}`, "bw --raw unlock [REDACTED]"],
      [
        `cargo +nightly login --registry crates-io ${secret}`,
        "cargo +nightly login --registry crates-io [REDACTED]",
      ],
      [`cargo login -- -${secret}`, "cargo login -- [REDACTED]"],
      [`vault login ${secret}`, "vault login [REDACTED]"],
      [`vault login ${secret}==`, "vault login [REDACTED]"],
      [`vault login -no-print ${secret}`, "vault login -no-print [REDACTED]"],
      [
        `vault login -address=https://vault.example ${secret}`,
        "vault login -address=https://vault.example [REDACTED]",
      ],
      [
        `vault login -address https://vault.example ${secret}`,
        "vault login -address https://vault.example [REDACTED]",
      ],
      [
        `vault login -ns=prod -method=token ${secret}`,
        "vault login -ns=prod -method=token [REDACTED]",
      ],
      [`vault login -- -${secret}`, "vault login -- [REDACTED]"],
      [`wandb login --relogin ${secret}`, "wandb login --relogin [REDACTED]"],
      [
        `wandb login --host https://wandb.example ${secret}`,
        "wandb login --host https://wandb.example [REDACTED]",
      ],
      [
        `wandb login --host=https://wandb.example ${secret}`,
        "wandb login --host=https://wandb.example [REDACTED]",
      ],
      [
        `bw login --method 0 alice@example.com ${secret}`,
        "bw login --method 0 alice@example.com [REDACTED]",
      ],
      [
        `bw login --code 123456 --method 0 alice@example.com ${secret}`,
        "bw login --code 123456 --method 0 alice@example.com [REDACTED]",
      ],
      [`bw unlock --raw ${secret}`, "bw unlock --raw [REDACTED]"],
      [
        `ngrok authtoken --config ngrok.yml ${secret}`,
        "ngrok authtoken --config ngrok.yml [REDACTED]",
      ],
      [
        `ngrok config add-authtoken --config ngrok.yml ${secret}`,
        "ngrok config add-authtoken --config ngrok.yml [REDACTED]",
      ],
      [
        `rabbitmqctl add_user -p /vhost alice ${secret}`,
        "rabbitmqctl add_user -p /vhost alice [REDACTED]",
      ],
    ] as const) {
      for (const hide of [sanitizeProcessCommand, sanitizeDiagnosticText, hideSecretsFromReaders]) {
        expect(hide(command), `${hide.name}: ${command}`).toBe(expected);
      }
    }

    for (const benign of [
      "cargo login --registry crates-io",
      "cargo login --registry && echo hi",
      "cargo test login foo",
      "cargo -vv test login greeting",
      "cargo --offline run -- login greeting",
      "cargo +nightly --color=always test login greeting",
      "bw --raw get item login greeting",
      "rabbitmqctl --quiet list_users add_user alice greeting",
      "cargo build --bin login foo",
      "cargo run -- login foo",
      "vault login -method=oidc",
      "vault login -address https://vault.example",
      "vault login -method=userpass username=alice",
      "vault write login foo",
      "wandb login --host https://wandb.example",
      "wandb sync login foo",
      "bw login --method 0 alice@example.com",
      "bw get item login foo bar",
      "bw unlock --check",
    ]) {
      for (const hide of [sanitizeProcessCommand, sanitizeDiagnosticText, hideSecretsFromReaders]) {
        expect(hide(benign), `${hide.name}: ${benign}`).toBe(benign);
      }
    }
  });
});

it("knows a field that holds a secret by its name", () => {
  expect(isSecretField("password", "x1")).toBe(true);
  expect(isSecretField("GH_TOKEN", "x1")).toBe(true);
  expect(isSecretField("max_tokens", "4096")).toBe(false);
  expect(isSecretField("password", "true")).toBe(false);
  expect(isSecretField("path", "/a/token.ts")).toBe(false);
});
