import { expect, it } from "vite-plus/test";

import { classifyClaudeNativeTool } from "./claudeNativeTools.ts";

it.each(["Bash", "PowerShell"])("shows Claude's %s calls as commands", (toolName) => {
  expect(classifyClaudeNativeTool(toolName)).toMatchObject({
    known: true,
    itemType: "command_execution",
    requestKind: "command",
  });
});
