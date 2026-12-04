import { assert, it } from "@effect/vitest";
import {
  DEFAULT_AGENT_BEHAVIOR,
  AGENT_TOKEN_LEVELS,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";

import * as AgentToolCatalog from "./AgentToolCatalog.ts";
import type { McpInvocationScope, McpThreadInvocationScope } from "./McpInvocationContext.ts";
import { refreshesLinkFilesCatalog } from "./LinkFilesCatalog.ts";

it.each([
  ["claudeAgent", true],
  ["codex", true],
  ["antigravity", false],
  ["grok", false],
  ["opencode", true],
  ["pi", false],
  ["stepCode", false],
  ["muse", false],
  ["acpRegistry", false],
] as const)("classifies tool catalog refresh for a %s instance", (driver, refreshes) => {
  assert.equal(refreshesLinkFilesCatalog({}, driver), refreshes);
  assert.equal(refreshesLinkFilesCatalog({ custom: { driver } }, "custom"), refreshes);
});

it.each([
  ["claudeAgent", "claudeAgent", true],
  ["codex", "codex", true],
  ["pi", "pi", true],
  ["antigravity", "antigravity", false],
  ["antigravity_pro", "antigravity", false],
  ["custom-google", "antigravity", false],
] as const)(
  "lists linked folders only for eligible %s chats at every token level",
  (id, driver, supported) => {
    const instanceId = ProviderInstanceId.make(id);
    const linked = ThreadId.make("thread-linked");
    const scope: McpThreadInvocationScope = {
      environmentId: EnvironmentId.make("env-link-files"),
      capabilities: new Set(["orchestration"]),
      issuedAt: 0,
      requestNamespace: "link-files",
      client: undefined,
      thread: {
        threadId: linked,
        providerSessionId: "session",
        providerInstanceId: instanceId,
      },
    };
    for (const tokens of AGENT_TOKEN_LEVELS) {
      const list = (caller: McpInvocationScope, enabled = true) =>
        AgentToolCatalog.agentToolListForScope(
          {
            policy: { enabled: true, tools: { t3_link_files: enabled }, providers: {} },
            agentBehavior: { ...DEFAULT_AGENT_BEHAVIOR, tokens },
            providerInstances: { [instanceId]: { driver } },
          },
          caller,
          { subagentsEnabled: () => true },
          undefined,
          (threadId) => threadId === linked,
        );
      assert.equal(list(scope).visible("t3_link_files"), supported, `linked at ${tokens}`);
      assert.isFalse(
        list({
          ...scope,
          thread: { ...scope.thread, threadId: ThreadId.make("unlinked") },
        }).visible("t3_link_files"),
        `unlinked at ${tokens}`,
      );
      assert.isFalse(list({ ...scope, thread: undefined }).visible("t3_link_files"));
      assert.isFalse(list({ ...scope, capabilities: new Set() }).visible("t3_link_files"));
      assert.isFalse(list(scope, false).visible("t3_link_files"));
    }
  },
);
