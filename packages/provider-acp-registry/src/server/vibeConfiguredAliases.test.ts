import * as NodeServices from "@effect/platform-node/NodeServices";
import type { ServerProviderModel } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import {
  parseVibeConfiguredAliases,
  readVibeConfiguredAliases,
  withVibeConfiguredAliases,
} from "./vibeConfiguredAliases.ts";

const knownTargets = `
active_model = "glm-5-3"
models = [
  { alias = "mistral-large-4", name = "mistral-large-4-0-8", provider = "mistral" },
  { alias = "glm-5-3", name = "zai-glm-5-3", provider = "mistral" },
  { alias = "deepseek-v4-1-flash", name = "deepseek-v4-1-flash-1017", provider = "mistral" },
]
`;

const customAlias = `
[[providers]]
name = "mistral"
api_base = "https://api.example.test/v1"
api_key_env_var = "FAKE_KEY_ENV"

[[models]]
name = "devstral-2-0-1"
provider = "mistral"
alias = "work"
temperature = 0.2
`;

function model(slug: string): ServerProviderModel {
  return { slug, name: slug, isCustom: false, capabilities: null };
}

it("maps the known Vibe targets and a custom alias unrelated by name", () => {
  expect([...parseVibeConfiguredAliases(knownTargets)]).toEqual([
    ["mistral-large-4", "mistral-large-4-0-8"],
    ["glm-5-3", "zai-glm-5-3"],
    ["deepseek-v4-1-flash", "deepseek-v4-1-flash-1017"],
  ]);
  expect([...parseVibeConfiguredAliases(customAlias)]).toEqual([["work", "devstral-2-0-1"]]);
});

it("keeps only unambiguous aliases between plain model ids", () => {
  const aliases = parseVibeConfiguredAliases(`
models = [
  { alias = "same", name = "same" },
  { alias = "twice", name = "first-target" },
  { alias = "twice", name = "second-target" },
  { alias = "repeated", name = "one-target" },
  { alias = "repeated", name = "one-target" },
  { alias = "spaced alias", name = "target" },
  { alias = "multi", name = "line\\ntarget" },
  { alias = "numeric", name = 7 },
  { name = "no-alias" },
  "not-a-table",
]
[other]
models = [{ alias = "nested", name = "nested-target" }]
`);
  expect([...aliases]).toEqual([["repeated", "one-target"]]);
  expect(parseVibeConfiguredAliases('models = [{ alias = "broken"')).toEqual(new Map());
  expect(parseVibeConfiguredAliases('models = "not-a-list"')).toEqual(new Map());
});

it("marks configured aliases and clears marks the config no longer backs", () => {
  const aliases = parseVibeConfiguredAliases(knownTargets);
  const staleMark = { ...model("work"), aliasFor: "devstral-2-0-1" };
  const marked = withVibeConfiguredAliases(
    [
      model("glm-5-3"),
      { ...model("mistral-large-4"), isDefault: true },
      staleMark,
      model("zai-glm-5-3"),
    ],
    aliases,
  );
  expect(marked).toEqual([
    { ...model("glm-5-3"), aliasFor: "zai-glm-5-3" },
    { ...model("mistral-large-4"), isDefault: true, aliasFor: "mistral-large-4-0-8" },
    model("work"),
    model("zai-glm-5-3"),
  ]);
});

it.effect("reads VIBE_HOME, else ~/.vibe, and skips linked or oversized configs", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "vibe-aliases-" });
      const read = (environment: NodeJS.ProcessEnv) =>
        readVibeConfiguredAliases(environment).pipe(
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.map((aliases) => [...aliases]),
        );

      expect(yield* read({})).toEqual([]);
      yield* fs.makeDirectory(path.join(home, ".vibe"));
      yield* fs.writeFileString(path.join(home, ".vibe", "config.toml"), customAlias);
      expect(yield* read({})).toEqual([["work", "devstral-2-0-1"]]);

      const instanceHome = path.join(home, "instance-vibe");
      yield* fs.makeDirectory(instanceHome);
      yield* fs.writeFileString(path.join(instanceHome, "config.toml"), knownTargets);
      expect(yield* read({ VIBE_HOME: "~/instance-vibe" })).toHaveLength(3);
      expect(yield* read({ VIBE_HOME: instanceHome })).toHaveLength(3);

      const linkedHome = path.join(home, "linked-vibe");
      yield* fs.makeDirectory(linkedHome);
      yield* fs.symlink(
        path.join(instanceHome, "config.toml"),
        path.join(linkedHome, "config.toml"),
      );
      expect(yield* read({ VIBE_HOME: linkedHome })).toEqual([]);

      const directoryHome = path.join(home, "directory-vibe");
      yield* fs.makeDirectory(path.join(directoryHome, "config.toml"), { recursive: true });
      expect(yield* read({ VIBE_HOME: directoryHome })).toEqual([]);

      yield* fs.writeFileString(
        path.join(instanceHome, "config.toml"),
        `${knownTargets}\n# ${"x".repeat(64 * 1024)}\n`,
      );
      expect(yield* read({ VIBE_HOME: instanceHome })).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);
