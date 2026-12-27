# SSHCode tools

Open **Settings > Skills & tools** on web or desktop. On mobile, open **Settings** and find **Tools** under **Agents & models**. Choose the environment whose tools you want to manage; these are environment settings, not project overrides.

All SSHCode-provided tools, including browser tools, are enabled by default. Use search to find a tool by its name, description, or group.
Choose **All providers** to edit global defaults, or select a provider to customize just its tools.
The **Tool groups** controls switch related tools, such as Browser, together in the selected scope.

## MCP servers

Open **Settings › Skills & tools › MCP servers** on web or desktop. Choose **Add server** or **Import from agents** on the environment where the chat runs. Review an import before saving. SSHCode lists omitted fields, including literal headers, command arguments and private URL components. The agent's original configuration stays under its own management.

A command server takes `command`, `args` and `env`. An HTTP server takes `url`, `headers` and an optional `oauth` object for a registered client. For example:

```json
{
  "url": "https://example.org/mcp",
  "headers": { "Authorization": "Bearer ${DOCS_TOKEN}" },
  "oauth": { "clientId": "my-client", "clientSecret": "${DOCS_CLIENT_SECRET}" }
}
```

Name an environment variable with `${NAME}`. Keys saved in SSHCode do not reach MCP servers. The host resolves these names when it prepares the agent session. Keep credentials out of URLs and command arguments. A missing reference leaves that server out of the session; the chat and the server's row in Settings say which one is missing. Use **Edit** to change or remove a server, or switch it off to keep its configuration.

SSHCode starts a command server when an agent first uses one of its tools. The agent sees all of the server's tools before that: SSHCode keeps the list from an earlier chat for four hours and reads it again each time the server starts. A server that sends messages by itself starts with every chat once SSHCode has seen it do so. Add `"eager": true` to one that must run from the start, for example because it watches files or opens a port. Servers in an agent's own configuration, agents without support for URL servers, and Claude or Codex under an administrator's MCP rules start their servers themselves, with the chat.

Settings changes reach an open chat at the next turn after its background work finishes. SSHCode reads `${VAR}` exports from your login shell profile once per server run. Restart SSHCode after rotating a profile value, or wait for a missing variable to trigger a fresh read after ten minutes. Enabling a server or skill for one chat requires permission to write settings.

An unlinked chat in full-access and default interaction mode can add, replace or remove a server with `t3_mcp_server_update`. Give it a project ID for a project-only server or to switch an inherited server there. In the chat header, **Chat tools** lets an idle chat override individual servers and skills. Choose **Default** to follow the project again. **Skill defaults** under MCP servers sets the environment defaults. Claude, Codex and OpenCode apply skill switches.

Claude Code, Codex, Cursor and Muse support command and URL servers. Both OpenCode versions support managed MCP servers when SSHCode launches OpenCode. OpenCode 2 registers them per chat. ACP agents accept both too. Pi and Step Code use the session registration API on versions that provide it. Registered OAuth clients work in Claude, Codex, Cursor, SSHCode-launched OpenCode and Pi-compatible versions with native MCP. The built-in `t3-code` server stays available independently of these choices.

Set named environment variables on the machine running the chat. A subagent working in another project inherits explicit off switches. Enabled overrides apply only within the same project.

## Global defaults and provider overrides

Global switches set the default for every provider. A provider can then override a tool without changing the other providers. Each provider row explains whether its value is custom or inherited.

- **Enable all** or **Disable all** under Global defaults replaces the whole tool policy and clears every provider override.
- **Enable all** or **Disable all** for one provider replaces that provider's default and clears its individual tool choices.
- **Reset to global** removes a provider's default and individual choices, so it inherits the global settings again.

These controls only affect tools supplied by SSHCode. Provider-native CLI tools and external plugin tools keep their existing behavior. Native Claude RC Terminal sessions are unchanged and receive no MCP tooling from this feature.

An older environment shows an update prompt instead of tool controls. Read-only connections can inspect settings but cannot save changes.

## Finding what was said in another chat

Ask an agent about something from another chat, such as "which accent color did I pick for all my sites?", and it can look it up (`t3_thread_search`). It finds words in any chat on its computer, in every project and archived too. A linked chat finds only the chats it can already read. To keep agents from searching, switch the tool off here.

## X posts and X search

Every agent can read an X post from its link (`read_x_post`) and search X (`search_x`). Agents are told to search X on their own, the way they use web search, for news, launches, reactions and anything recent; you do not have to ask for it. Reading needs no account or key.

**Grok Build searches first.** Switch on Grok and sign in under **Settings > Providers**. SSHCode alternates between enabled accounts and tries another account if one fails. Searches cover the last seven days by default. Use `deep: true` for older posts. A history search can return partial results if one time range fails.

**The paid X API is optional.** To enable it as a backup, save an X API bearer token for **All sessions** as `X_API_BEARER_TOKEN` in [API keys](api-keys.md). SSHCode uses it only when no Grok searcher is enabled or all attempts fail. An empty or partial Grok answer never triggers a paid search. The backup requests one page of up to ten posts. Reading linked posts still uses X's free embed endpoints.

A Grok search runs in Grok's strict sandbox from an empty folder with web fetch off. It cannot read your files, and SSHCode refuses any command or file request it makes.

## Model family rankings

Open **Settings > Model family rankings** on web, desktop, or mobile and choose a task category. Available families appear automatically with a current model. Place families in tiers from **S** to **F**. Drag them between tiers and left or right on web, or use a family's menu on any client. On mobile, tap a family to open its menu. Agents prefer higher tiers, then earlier families within a tier; **Unranked** families are never recommendations. New releases inherit their family's rank.

Changes save automatically to the selected environment and appear on its other connected clients. **Reset** clears the selected category's preferences. Use **Add category** for a custom task. **Show all families** reveals unavailable and internal families; their saved preferences are kept, and unavailable choices are skipped during lookup. A saved family's menu also lets you edit an optional note of up to 500 characters. Agents receive a short excerpt with each recommendation. Existing tiers and notes still load. Previously ordered rankings appear in S in their saved order (after F choices if the category already had tiers).

Agents can read a few relevant preferences through the Models tool group. They cannot edit your tiers or thumbs, but may grade their own finished subagent tasks. An explicit model request takes priority, and agents still check current availability, quota, and replacement models before delegating. Rankings start empty and never trigger paid evaluations.

**From your runs** shows each model's subagent results from the last 60 days, with **few runs** below three. Hover on web or tap on mobile for the breakdown by task kind. Rate a finished subagent with a thumb; choose the same thumb again to clear it. Your thumbs carry more weight than parent-agent grades. This evidence never changes your tiers or removes a model.

Only run metadata and ratings are recorded, never prompts or results.
