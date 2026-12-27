// @effect-diagnostics nodeBuiltinImport:off -- Read the checked-in examples without running commands.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { Command } from "effect/cli";
import { expect, it, vi } from "vite-plus/test";
import { makeCli } from "../binCli.ts";

// Inspect the real command tree without loading the server and all its providers.
vi.mock("../server.ts", () => ({ runServer: vi.fn() }));

it("documents real sshcode commands, including optional Connect commands", () => {
  const root = makeCli({ cloudEnabled: true });
  const directory = NodePath.resolve(import.meta.dirname, "../../../../docs/user");
  const missing = [];
  for (const file of NodeFS.readdirSync(directory)) {
    if (!file.endsWith(".md")) continue;
    const text = NodeFS.readFileSync(NodePath.join(directory, file), "utf8");
    // Inline code and shell examples. Stop at the first flag or positional argument.
    for (const [, example] of text.matchAll(/(?:^\s*|`)(?:sudo )?sshcode[ \t]+([^\n`]+)/gm)) {
      let command: Command.Command.Any = root;
      for (const word of example!.split(/\s+/)) {
        if (command.subcommands.length === 0 || !/^[a-z][\w-]*$/i.test(word)) break;
        const next = command.subcommands
          .flatMap((group) => group.commands)
          .find((child) => !child.unlisted && child.name === word);
        if (!next) {
          missing.push(`${file}: sshcode ${example}`);
          break;
        }
        command = next;
      }
    }
  }
  expect(missing).toEqual([]);
});
