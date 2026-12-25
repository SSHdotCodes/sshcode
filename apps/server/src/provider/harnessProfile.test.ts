import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { configuredCompactLimit, homeInstructions } from "./harnessProfile.ts";

it("distinguishes inherited compaction from invalid native settings", () => {
  expect(configuredCompactLimit(512_000)).toBe(512_000);
  expect(configuredCompactLimit(null)).toBeNull();
  for (const v of [0, "600000", -4, {}, NaN, 0.5])
    expect(configuredCompactLimit(v)).toBeUndefined();
});

it.effect(
  "compares user instructions without exposing text or counting appended remote notes",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      expect(yield* homeInstructions(home, "codex")).toBeNull();
      const agents = path.join(home, "AGENTS.md");
      const user = "Private instruction";
      yield* fs.writeFileString(agents, user);
      const local = yield* homeInstructions(home, "codex");
      expect(local?.signature).toMatch(/^[0-9a-f]{64}$/);
      expect(Object.values(local ?? {}).join(" ")).not.toContain(user);
      const note =
        "\n\n## Running on a remote host\n\nYou are an SSHCode agent on a remote host.\n- Before GPU work, check in.";
      yield* fs.writeFileString(agents, user + note);
      expect(yield* homeInstructions(home, "codex")).toEqual({ ...local, machineNote: true });
      yield* fs.writeFileString(agents, user + note + "\n\n## More work\nUser change");
      expect((yield* homeInstructions(home, "codex"))?.signature).not.toEqual(local?.signature);
      yield* fs.writeFileString(path.join(home, "AGENTS.override.md"), "Override");
      expect((yield* homeInstructions(home, "codex"))?.name).toBe("AGENTS.override.md");
      expect(yield* homeInstructions(home, "claudeAgent")).toBeNull();
      yield* fs.writeFileString(path.join(home, "CLAUDE.md"), "x".repeat(300_000));
      expect(yield* homeInstructions(home, "claudeAgent")).toBeUndefined();
    }).pipe(Effect.provide(NodeServices.layer)),
);
