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
import {
  createProcessCommandSanitizer,
  sanitizeDiagnosticText,
  sanitizeProcessCommand,
} from "./commandRedaction.ts";

describe("commandRedaction", () => {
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
