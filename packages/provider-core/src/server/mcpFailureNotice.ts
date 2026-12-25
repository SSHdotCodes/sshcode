/**
 * What a chat says when an MCP server gave its agent no tools.
 *
 * Programs report these failures in their own words: Codex prints its whole Rust transport type
 * twice, others print a stack. Those texts can also repeat a header with a key in it, so only a
 * plain reason this file knows is ever shown, never the text itself.
 */

const REASONS: ReadonlyArray<readonly [RegExp, (match: RegExpExecArray) => string]> = [
  [
    /\bENOENT\b|NotFound: ChildProcess|No such file or directory|not found in \$?PATH|command not found/i,
    () => "its command is not installed on this computer",
  ],
  [/\bEACCES\b|Permission denied/i, () => "this computer may not run its command"],
  [
    /\b(?:HTTP|status(?: code)?|response)[ :(]*(?:status[ :]*)?(401|403)\b/i,
    (match) => `it did not accept its key (HTTP ${match[1]})`,
  ],
  [
    /\b(?:HTTP|status(?: code)?|response)[ :(]*(?:status[ :]*)?404\b/i,
    () => "nothing is at its address (HTTP 404)",
  ],
  [
    /\b(?:HTTP|status(?: code)?|response)[ :(]*(?:status[ :]*)?([45]\d\d)\b/i,
    (match) => `it answered with an error (HTTP ${match[1]})`,
  ],
  // Vibe sends these without their numbers.
  [/authentication was rejected/i, () => "it did not accept its key"],
  [/\bmcp_http_error\b/, () => "it answered with an error"],
  [/tim(?:ed|e) ?out|deadline/i, () => "it took too long to answer"],
  [
    /ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|ECONNRESET|error sending request|fetch failed|unable to connect|connection refused|failed to connect|dns/i,
    () => "nothing answers at its address",
  ],
  [
    /connection closed|server closed|-32000|process exited|exited with|broken pipe|EOF/i,
    () => "its command stopped right away",
  ],
];

const NEEDS_SIGN_IN =
  /not logged in|needs[ _-]auth|auth(?:entication|orization)? required|requires? (?:re-?)?auth|reauthentication|OAuth/i;

/** The reason in plain words, or undefined for one this file does not know. */
export function mcpFailureReason(error: string | null | undefined): string | undefined {
  if (!error) return undefined;
  for (const [pattern, say] of REASONS) {
    const match = pattern.exec(error);
    if (match) return say(match);
  }
  return undefined;
}

export function mcpFailureNotice(server: {
  readonly name: string;
  /** The program's own words. Read for a known reason, never shown. */
  readonly error?: string | null | undefined;
  /** The server answered, and wants a person to sign in first. */
  readonly needsSignIn?: boolean | undefined;
  /** How to sign in to a server from the program's own settings. Absent for one SSHCode gave it. */
  readonly signInCommand?: string | undefined;
}): string {
  if (server.needsSignIn || (server.error && NEEDS_SIGN_IN.test(server.error)))
    return server.signInCommand === undefined
      ? `The MCP server “${server.name}” wants a sign-in, which SSHCode can’t open. Give it a key in Settings › Skills & tools.`
      : `The MCP server “${server.name}” needs you to sign in. Run ${server.signInCommand} in a terminal.`;
  const reason = mcpFailureReason(server.error);
  return `The MCP server “${server.name}” did not start${reason ? `: ${reason}` : ", so its tools are missing"}.`;
}
