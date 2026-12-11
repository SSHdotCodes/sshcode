import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as AgentMcpServers from "./AgentMcpServers.ts";

it.effect(
  "imports references from fixture configs and reports omitted credentials and arguments",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const codex = path.join(home, ".codex");
      yield* fs.makeDirectory(codex);
      yield* fs.writeFileString(
        path.join(home, ".claude.json"),
        JSON.stringify({
          mcpServers: {
            docs: {
              url: "https://example.org/mcp",
              headers: { Authorization: "Bearer fixture-private", "X-Token": "${ENV_TOKEN}" },
            },
            cmd: {
              command: "test-mcp",
              args: ["--key", "fixture-argument"],
              env: { TOKEN: "fixture-env" },
            },
            legacy: { type: "sse", url: "https://example.org/sse" },
            "t3-code": { command: "shadow" },
            "T3-Code-other": { command: "shadow" },
            "t3u-chat": { command: "shadow" },
            docs__extra: { command: "shadow" },
            docs_: { command: "shadow" },
            GitHub: { command: "importable" },
            Linear: { command: "importable" },
            "my.server": { command: "importable" },
            "1password": { command: "importable" },
            embedded: {
              url: "https://fixture-alex:test@example.dev/fixture-path?key=fixture-query",
            },
          },
        }),
      );
      yield* fs.writeFileString(
        path.join(codex, "config.toml"),
        '[mcp_servers.saved]\nurl="https://example.org/mcp"\nbearer_token_env_var="SAVED_TOKEN"\n',
      );
      const openCode = path.join(home, ".config", "opencode");
      yield* fs.makeDirectory(openCode, { recursive: true });
      yield* fs.writeFileString(
        path.join(openCode, "opencode.json"),
        JSON.stringify({
          mcp: {
            packages: {
              type: "local",
              command: ["npx", "-y", "@example/mcp-docs", "--api-key", "fixture-inline"],
              enabled: false,
            },
          },
        }),
      );
      const { servers } = yield* AgentMcpServers.AgentMcpServers.use(
        (service) => service.list,
      ).pipe(
        Effect.provide(AgentMcpServers.layer),
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(HostProcess.Environment, {}),
      );
      const serialized = JSON.stringify(servers);
      assert.isFalse(serialized.includes("fixture-"));
      for (const reserved of ["t3-code", "T3-Code-other", "t3u-chat"])
        assert.isFalse(servers.some((server) => server.name === reserved));
      for (const original of ["GitHub", "Linear", "my.server", "1password", "docs__extra", "docs_"])
        assert.isTrue(servers.some((server) => server.name === original));
      const packages = servers.find((server) => server.name === "packages");
      assert.deepInclude(packages?.transport, {
        command: "npx",
        args: ["-y", "@example/mcp-docs"],
      });
      assert.isTrue(packages?.sources[0]?.disabled);
      assert.isNotEmpty(packages?.dropped);
      assert.include(serialized, "Bearer ${SAVED_TOKEN}");
      assert.include(serialized, "${ENV_TOKEN}");
      assert.include(
        servers.find((s) => s.name === "docs")?.valuesToEnter ?? [],
        "Authorization header",
      );
      assert.equal(servers.find((s) => s.name === "legacy")?.unsupported, "sse");
      assert.isNotEmpty(servers.find((s) => s.name === "cmd")?.dropped ?? []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
