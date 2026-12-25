/**
 * `command` for pasting into a terminal on the server's computer, run for the account whose
 * folder `variable` names. The program's default folder (`undefined`) gets the bare command.
 */
export function commandInFolder(
  variable: "CLAUDE_CONFIG_DIR" | "CODEX_HOME",
  folder: string | undefined,
  command: string,
  platform: NodeJS.Platform,
): string {
  if (folder === undefined) return command;
  if (platform === "win32") {
    return `$env:${variable} = '${folder.replaceAll("'", "''")}'; ${command}`;
  }
  const word = /^[\w@%+=:,./-]+$/u.test(folder) ? folder : `'${folder.replaceAll("'", `'\\''`)}'`;
  return `${variable}=${word} ${command}`;
}
