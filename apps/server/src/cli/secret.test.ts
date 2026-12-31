import { describe, expect, it } from "vite-plus/test";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Exercises the real CLI subprocess and its stdio/exit behavior.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Real loopback fixture tests the Promise CLI adapter without a SSHCode server.
import * as NodeHttp from "node:http";
import {
  createSecretRedactor,
  NO_KNOWN_PROVIDER,
  PROJECT_TICKET_REFUSED,
  runSecretCommand,
  TICKET_USED,
} from "./secret.ts";

const fake = "obviously-fake-κ-api-key";
describe("API key child output redaction", () => {
  it("redacts every byte boundary, Unicode, repeated and overlapping values on flush", () => {
    const bytes = Buffer.from(`prefix ${fake}${fake} suffix`);
    for (let split = 0; split <= bytes.length; split++) {
      const output: Buffer[] = [];
      const redact = createSecretRedactor([fake], (value) => output.push(value));
      redact.push(bytes.subarray(0, split));
      redact.push(bytes.subarray(split));
      redact.end();
      expect(Buffer.concat(output).toString()).toBe("prefix [REDACTED][REDACTED] suffix");
    }
    const output: Buffer[] = [];
    const redact = createSecretRedactor(["test", "test-long"], (value) => output.push(value));
    for (const byte of Buffer.from("test-long test test-lo")) redact.push(Buffer.from([byte]));
    redact.end();
    expect(Buffer.concat(output).toString()).toBe("[REDACTED] [REDACTED] [REDACTED]-lo");
  });
});

async function withEndpoint(
  body: (endpoint: string, seen: Array<string | undefined>) => Promise<void>,
  status = 200,
  grant = { base: "http://127.0.0.1:9988", token: "a".repeat(64) } as Record<string, string>,
) {
  const seen: Array<string | undefined> = [];
  const server = NodeHttp.createServer((request, response) => {
    seen.push(request.headers.authorization);
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify({ name: "FAKE_API_KEY", ...grant }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("no test listener");
  try {
    await body(`http://127.0.0.1:${address.port}/mcp/api-key`, seen);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}

it("rejects a legacy server returning a raw value or a nonlocal endpoint", async () => {
  for (const grant of [
    { value: fake },
    { base: "https://example.invalid", token: "a".repeat(64) },
  ]) {
    await withEndpoint(
      async (endpoint) => {
        await expect(
          runSecretCommand({
            endpoint,
            ticket: "fixture",
            name: "FAKE_API_KEY",
            command: ["false"],
          }),
        ).rejects.toThrow("Could not run");
      },
      200,
      grant,
    );
  }
});

it("passes only a loopback handle and redacts it while preserving child exit status", () =>
  withEndpoint(async (endpoint, seen) => {
    const stdout: Buffer[] = [],
      stderr: Buffer[] = [];
    const code = await runSecretCommand({
      endpoint,
      ticket: "fake-ticket",
      name: "FAKE_API_KEY",
      command: [
        process.execPath,
        "-e",
        "const k = process.env.FAKE_API_KEY; if (process.env.SSHCODE_API_BASE !== 'http://127.0.0.1:9988' || k !== 'a'.repeat(64)) throw Error();process.stdout.write('out:' + k); process.stderr.write('err:' + k); process.exitCode = 7;",
      ],
      stdout: (bytes) => stdout.push(bytes),
      stderr: (bytes) => stderr.push(bytes),
    });
    expect(code).toBe(7);
    expect(seen).toEqual(["Bearer fake-ticket"]);
    expect(Buffer.concat(stdout).toString()).toBe("out:[REDACTED]");
    expect(Buffer.concat(stderr).toString()).toBe("err:[REDACTED]");
    expect(process.env.FAKE_API_KEY).toBeUndefined();
  }));

it("does not spawn on denied tickets or expose server response bodies", () =>
  withEndpoint(async (endpoint) => {
    await expect(
      runSecretCommand({
        endpoint,
        ticket: "fake-expired",
        name: "FAKE_API_KEY",
        command: [process.execPath, "-e", "throw new Error('must not run')"],
      }),
    ).rejects.toThrow("Call prepare_api_key again");
  }, 403));

it("a ticket used twice says so plainly and how to get a new one", () =>
  withEndpoint(async (endpoint) => {
    await expect(
      runSecretCommand({
        endpoint,
        ticket: "fake-used",
        name: "FAKE_API_KEY",
        command: [process.execPath, "-e", "throw new Error('must not run')"],
      }),
    ).rejects.toThrow(TICKET_USED);
  }, 410));

it("names a way out for a key without a known address", () =>
  withEndpoint(async (endpoint) => {
    await expect(
      runSecretCommand({
        endpoint,
        ticket: "fake-unknown",
        name: "FAKE_API_KEY",
        command: [process.execPath, "-e", "throw new Error('must not run')"],
      }),
    ).rejects.toThrow(NO_KNOWN_PROVIDER);
    // `connect` is refused on every server that hands out this ticket.
    expect(NO_KNOWN_PROVIDER).not.toContain("connect");
  }, 409));

it("refuses remote endpoints, credentials in URLs, and mismatched names", async () => {
  await expect(
    runSecretCommand({
      endpoint: "http://example.invalid/mcp/api-key",
      ticket: "fake",
      name: "FAKE_API_KEY",
      command: ["echo"],
    }),
  ).rejects.toThrow("Could not run");
  await withEndpoint(async (endpoint, seen) => {
    await expect(
      runSecretCommand({ endpoint, ticket: "fake", name: "OTHER_KEY", command: ["echo"] }),
    ).rejects.toThrow("Could not run");
    await expect(
      runSecretCommand({
        endpoint: endpoint.replace("127.0.0.1", "user@127.0.0.1"),
        ticket: "fake",
        name: "FAKE_API_KEY",
        command: ["echo"],
      }),
    ).rejects.toThrow("Could not run");
    expect(seen).toHaveLength(1);
  });
});

it("the sshcode CLI parses command arguments after -- and preserves child exit status", () =>
  withEndpoint(async (endpoint) => {
    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
      (resolve, reject) => {
        const child = NodeChildProcess.spawn(
          process.execPath,
          [
            "src/bin.ts",
            "secret",
            "run",
            "--endpoint",
            endpoint,
            "--ticket",
            "fake-ticket",
            "--env",
            "FAKE_API_KEY",
            "--",
            process.execPath,
            "-e",
            "process.stdout.write(process.env.FAKE_API_KEY); process.exitCode = 6;",
          ],
          { cwd: import.meta.dirname + "/../..", stdio: ["ignore", "pipe", "pipe"] },
        );
        let stdout = "",
          stderr = "";
        child.stdout.on("data", (bytes: Buffer) => {
          stdout += bytes.toString();
        });
        child.stderr.on("data", (bytes: Buffer) => {
          stderr += bytes.toString();
        });
        child.on("error", reject);
        child.on("close", (code) => resolve({ code, stdout, stderr }));
      },
    );
    expect(result.code).toBe(6);
    expect(result.stdout).toBe("[REDACTED]");
    expect(result.stderr).not.toContain(fake);
  }));

it("a refused project ticket prints one retry line and never the ticket, command or a stack", async () => {
  // Refused before the CLI reads any vault entry or connects, so this never
  // touches the developer's real OS vault. The gate refusals are covered with
  // a synthetic vault in ProjectCommands.test.ts.
  const secret = "c".repeat(64);
  const cli = (command: ReadonlyArray<string>, ticket = `70000:${secret}`) =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = NodeChildProcess.spawn(
        process.execPath,
        ["src/bin.ts", "secret", "project", "--ticket", ticket, "--", ...command],
        { cwd: import.meta.dirname + "/../..", stdio: ["ignore", "pipe", "pipe"] },
      );
      let stdout = "",
        stderr = "";
      child.stdout.on("data", (bytes: Buffer) => {
        stdout += bytes.toString();
      });
      child.stderr.on("data", (bytes: Buffer) => {
        stderr += bytes.toString();
      });
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });
  expect(await cli([process.execPath, "-e", "process.stdout.write('must not run')"])).toEqual({
    code: 1,
    stdout: "",
    stderr: `${PROJECT_TICKET_REFUSED}\n`,
  });
  // A plan sign-in is refused before the ticket is spent, so it keeps its own hint.
  expect(await cli(["codex", "--version"], `1:${secret}`)).toEqual({
    code: 1,
    stdout: "",
    stderr: "Use the existing provider plan sign-in.\n",
  });
});

it("immediately forwards short complete protocol lines and still catches a split credential", () => {
  const output: Buffer[] = [];
  const redact = createSecretRedactor(["private-value-that-is-long"], (part) => output.push(part));
  redact.push(Buffer.from("ready\n"));
  expect(Buffer.concat(output).toString()).toBe("ready\n");
  redact.push(Buffer.from("private-val"));
  expect(Buffer.concat(output).toString()).toBe("ready\n");
  redact.push(Buffer.from("ue-that-is-long\n"));
  expect(Buffer.concat(output).toString()).toBe("ready\n[REDACTED]\n");
});

it("redacts common encodings (base64, base64url, Basic auth, URL, JSON, hex) across split buffers", () => {
  const marker = 'synth+key/κ="val 123"';
  const raw = Buffer.from(marker, "utf8");
  const encodedForms = [
    marker,
    JSON.stringify(marker).slice(1, -1),
    JSON.stringify(marker).slice(1, -1).replaceAll("/", "\\/"),
    'synth+key/\\u03ba=\\"val 123\\"',
    'synth+key/\\u03BA=\\"val 123\\"',
    encodeURIComponent(marker),
    encodeURIComponent(marker).replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()),
    encodeURIComponent(marker).replaceAll("%20", "+"),
    raw.toString("base64"),
    raw.toString("base64").replace(/=+$/, ""),
    raw.toString("base64url"),
    Buffer.concat([Buffer.from(":"), raw]).toString("base64"),
    Buffer.concat([raw, Buffer.from(":")]).toString("base64"),
    raw.toString("hex"),
    raw.toString("hex").toUpperCase(),
  ];
  for (const form of encodedForms) {
    const payload = Buffer.from(`before ${form} after`);
    for (const step of [1, 3, 7]) {
      const output: Buffer[] = [];
      const redact = createSecretRedactor([marker], (part) => output.push(part));
      for (let i = 0; i < payload.length; i += step) {
        redact.push(payload.subarray(i, i + step));
      }
      redact.end();
      const text = Buffer.concat(output).toString("utf8");
      expect(text).toBe("before [REDACTED] after");
    }
  }
  // Shifted Basic auth with an arbitrary username still redacts the aligned key body.
  const basicWithUser = Buffer.from(`user:${marker}`, "utf8").toString("base64");
  const out: Buffer[] = [];
  const redact = createSecretRedactor([marker], (part) => out.push(part));
  for (const byte of Buffer.from(`Authorization: Basic ${basicWithUser}`)) {
    redact.push(Buffer.from([byte]));
  }
  redact.end();
  const rendered = Buffer.concat(out).toString("utf8");
  expect(rendered).toContain("[REDACTED]");
  expect(rendered).not.toContain(basicWithUser);
});

it("keeps streaming redaction linear and exact on large multi-echo payloads", () => {
  const marker = "synth-perf-key+abc/def=987654";
  const b64 = Buffer.from(marker, "utf8").toString("base64");
  const filler = "normal response text without secrets ".repeat(120);
  const block = Buffer.from(`${filler}${marker} ${b64}\n`);
  const chunks: Buffer[] = [];
  const redact = createSecretRedactor([marker], (part) => chunks.push(part));
  // ~1 MiB streamed in 4 KiB chunks with 220 raw + encoded echoes.
  for (let i = 0; i < 220; i++) {
    for (let off = 0; off < block.length; off += 4096) {
      redact.push(block.subarray(off, off + 4096));
    }
  }
  redact.end();
  const output = Buffer.concat(chunks).toString("utf8");
  expect(output).not.toContain(marker);
  expect(output).not.toContain(b64);
  expect(output.split("[REDACTED]").length - 1).toBe(440);
});

it("rejects plan commands and invalid tickets before contacting the loopback endpoint", () =>
  withEndpoint(async (endpoint, seen) => {
    await expect(
      runSecretCommand({
        endpoint,
        ticket: "fake-ticket",
        name: "FAKE_API_KEY",
        command: ["claude", "--version"],
      }),
    ).rejects.toThrow("plan sign-in");
    await expect(
      runSecretCommand({
        endpoint,
        ticket: "bad ticket",
        name: "FAKE_API_KEY",
        command: ["echo", "ok"],
      }),
    ).rejects.toThrow("Could not run");
    expect(seen).toHaveLength(0);
  }));

it("preserves user proxy env for the child while keeping loopback ticket exchange direct", () =>
  withEndpoint(async (endpoint, seen) => {
    const prevProxy = process.env.HTTP_PROXY;
    const prevUseEnvProxy = process.env.NODE_USE_ENV_PROXY;
    process.env.HTTP_PROXY = "http://127.0.0.1:1";
    process.env.NODE_USE_ENV_PROXY = "1";
    try {
      const stdout: Buffer[] = [];
      const code = await runSecretCommand({
        endpoint,
        ticket: "fake-ticket",
        name: "FAKE_API_KEY",
        command: [
          process.execPath,
          "-e",
          "process.stdout.write(process.env.HTTP_PROXY + ' ' + Buffer.from(process.env.FAKE_API_KEY).toString('base64'));",
        ],
        stdout: (bytes) => stdout.push(bytes),
      });
      expect(code).toBe(0);
      expect(seen).toEqual(["Bearer fake-ticket"]);
      expect(Buffer.concat(stdout).toString()).toBe("http://127.0.0.1:1 [REDACTED]");
    } finally {
      if (prevProxy === undefined) delete process.env.HTTP_PROXY;
      else process.env.HTTP_PROXY = prevProxy;
      if (prevUseEnvProxy === undefined) delete process.env.NODE_USE_ENV_PROXY;
      else process.env.NODE_USE_ENV_PROXY = prevUseEnvProxy;
    }
  }));
