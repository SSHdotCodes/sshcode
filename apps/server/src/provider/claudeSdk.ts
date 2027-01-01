/** Keep the SDK out of server startup and expose only the four operations the bundle needs. */
export async function loadClaudeSdk() {
  const { forkSession, getSessionMessages, getSubagentMessages, query } =
    await import("@anthropic-ai/claude-agent-sdk");
  return { forkSession, getSessionMessages, getSubagentMessages, query };
}
