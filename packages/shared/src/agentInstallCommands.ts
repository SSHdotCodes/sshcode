/**
 * Official installers. Except OpenCode's on Windows none needs Node or npm, and all land in
 * the paths the server's provider maintenance recognizes as native, so the
 * one-click updater in Settings keeps working after install.
 */
const NATIVE_INSTALL_COMMANDS = {
  claudeAgent: {
    windows: "irm https://claude.ai/install.ps1 | iex",
    posix: "curl -fsSL https://claude.ai/install.sh | bash",
  },
  codex: {
    windows: "irm https://chatgpt.com/codex/install.ps1 | iex",
    posix: "curl -fsSL https://chatgpt.com/codex/install.sh | sh",
  },
  grok: {
    windows: "irm https://x.ai/cli/install.ps1 | iex",
    posix: "curl -fsSL https://x.ai/cli/install.sh | bash",
  },
  opencode: {
    // Its script runs in a POSIX shell only.
    windows: "npm install -g opencode-ai",
    posix: "curl -fsSL https://opencode.ai/install | bash",
  },
} as const;

/**
 * The command that installs an agent on the computer it will run on: PowerShell's on Windows, a
 * shell script anywhere else, since the terminal of an unknown system is a POSIX shell in practice.
 */
export function agentInstallCommand(
  driver: keyof typeof NATIVE_INSTALL_COMMANDS,
  windows: boolean,
): string {
  return NATIVE_INSTALL_COMMANDS[driver][windows ? "windows" : "posix"];
}
