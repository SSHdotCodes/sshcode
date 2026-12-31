# SSHCode tools

Open **Settings → Skills & tools** on web or desktop. On mobile, find **Tools**
under **Agents & models**. Pick the computer running the chat. Tool switches
apply across projects. You can also set up MCP servers for a single project.

All SSHCode-provided tools, including browser tools, are enabled by default. Use search to find a tool by its name, description, or group.
Choose **All providers** to edit global defaults, or select a provider to customize just its tools.
Open a group such as **Browser** to switch individual tools on or off. The group switch controls all of them. When only some are on, press it to turn on the rest.

## Add a skill

On web and desktop, open **Skills & tools** and choose **Add skill**, then
**Add folder** for a folder containing `SKILL.md`, or **Add Git URL** to clone
it. SSHCode copies the folder into its library.

Each skill has one choice. **On** gives it to every agent. **When a chat turns it on**
lets Claude Code, Codex and OpenCode start without it until you switch it on in **Chat
tools**. **Off** takes it out of SSHCode's agents; an agent that reads the library folder
by itself, such as Cursor or Grok, still finds it.

## MCP servers

Open **Settings → Skills & tools → MCP servers** on web or desktop. Choose **Add server** or **Import** on the computer where the chat runs. Review an import before saving. SSHCode lists omitted fields, including literal headers, command arguments and private URL components. The agent's original configuration stays under its own management.

A command server takes `command`, `args` and `env`. An HTTP server takes `url`, `headers` and an optional `oauth` object for a registered client. For example:

```json
{
  "url": "https://example.org/mcp",
  "headers": { "Authorization": "Bearer ${DOCS_TOKEN}" },
  "oauth": { "clientId": "my-client", "clientSecret": "{{DOCS_CLIENT_SECRET}}" }
}
```

Name an environment variable with `${NAME}` or an all-chats SSHCode API key with `{{NAME}}`. The host resolves these when it prepares the agent session. Keep credentials out of URLs and command arguments. A missing reference leaves that server out of the session; the chat and the server's row in Settings say which one is missing. Use **Edit** to change or remove a server, or switch it off to keep its configuration.

**Check servers** tests enabled servers saved for the whole computer. It starts each command, counts its tools and stops it. Saving a new or edited server also checks it. Stay on **Skills & tools** until the checks finish. For a web server, use its direct URL because the check skips redirects. Try project-only servers and servers with a connected saved key in a chat.

SSHCode starts a command server when an agent first uses one of its tools. The agent sees all of the server's tools before that: SSHCode keeps the list from an earlier chat for four hours and reads it again each time the server starts. A server that sends messages by itself starts with every chat once SSHCode has seen it do so. Add `"eager": true` to one that must run from the start, for example because it watches files or opens a port. Servers with a connected saved key, servers in an agent's own configuration, agents without support for URL servers, and Claude or Codex under an administrator's MCP rules start their servers themselves, with the chat.

Settings changes and saved key rotations reach an open chat at the next turn after its background work finishes. SSHCode reads `${VAR}` exports from your login shell profile once per server run. Restart SSHCode after rotating a profile value, or wait for a missing variable to trigger a fresh read after ten minutes. Enabling a server or skill for one chat requires permission to write settings.

An unlinked chat in full-access and default interaction mode can add, replace or remove a server with `t3_mcp_server_update`. Give it a project ID for a project-only server or to switch an inherited server there. In the chat header, **Chat tools** lets an idle chat override individual servers and skills. Choose **Default** to follow the project again.

Claude Code, Codex, Cursor and Muse support command and URL servers. Both OpenCode versions support managed MCP servers when SSHCode launches OpenCode. OpenCode 2 registers them per chat. ACP agents accept both too. Pi and Step Code use the session registration API on versions that provide it. Registered OAuth clients work in Claude, Codex, Cursor, SSHCode-launched OpenCode and Pi-compatible versions with native MCP. The built-in `t3-code` server stays available independently of these choices.

Set named environment variables on the computer running the chat. Project-only
server definitions apply to that project's checkout on that computer.

## Global defaults and provider overrides

Global switches set the default for every provider. You can override a tool for one provider. The tool then shows both your choice and the global default.

- **Enable all** or **Disable all** under **All SSHCode tools** replaces the whole tool policy and clears every provider override.
- **Enable all** or **Disable all** for one provider replaces that provider's default and clears its individual tool choices.
- **Use the choices for all providers** removes a provider's default and individual choices, so it inherits the global settings again.

These controls only affect tools supplied by SSHCode. Provider-native CLI tools and external plugin tools keep their existing behavior. Native Claude RC Terminal sessions are unchanged and receive no MCP tooling from this feature.

An older environment shows an update prompt instead of tool controls. Read-only connections can inspect settings but cannot save changes.

## Finding what was said in another chat

Ask your agent to look up a past decision, such as a color you chose for a
site. **Search chats** (`t3_thread_search`) can find words across projects on
that computer, including archived chats, within the agent's access. To disable
it, find the tool under **Skills & tools**.

## X posts and X search

Every agent can read an X post from its link (`read_x_post`) and search X (`search_x`). Agents are told to search X on their own, the way they use web search, for news, launches, reactions and anything recent; you do not have to ask for it. Reading needs no account or key.

**Grok Build searches first.** Switch on Grok and sign in under **Settings → Providers**. With account balancing on, SSHCode alternates between enabled accounts and tries another account if one fails. Searches cover the last seven days by default. Use `deep: true` for older posts. A history search can return partial results if one time range fails.

**The paid X API is optional.** To enable it as a backup, save an X API bearer token for **All chats** as `X_API_BEARER_TOKEN` in [API keys](api-keys.md). SSHCode uses it only when no Grok searcher is enabled or all attempts fail. An empty or partial Grok answer never triggers a paid search. The backup requests one page of up to ten posts. Reading linked posts still uses X's free embed endpoints.

If neither Grok nor the X API can answer, SSHCode can send the query to an enabled Codex account to find posts on the web. The result says when it came from a web search. It may omit posts or include older ones.

A Grok search runs in Grok's strict sandbox from an empty folder with web fetch off. It cannot read your files, and SSHCode refuses any command or file request it makes.

## Model family rankings

Open **Settings → Model family rankings** on web, desktop, or mobile and choose a task category. Available families appear automatically with a current model. Place families in tiers from **S** to **F**. Drag them between tiers and left or right on web, or use a family's menu on any client. On mobile, tap a family to open its menu. Agents prefer higher tiers, then earlier families within a tier; **Unranked** families are never recommendations. New releases inherit their family's rank.

Changes save automatically to the selected environment and appear on its other connected clients. **Reset** clears the selected category's preferences. Use **Add category** for a custom task. **Show all families** reveals unavailable and internal families; their saved preferences are kept, and unavailable choices are skipped during lookup. A saved family's menu also lets you edit an optional note of up to 500 characters. Agents receive a short excerpt with each recommendation.

**Grade subagents** lets leads flag weak work with a grade and a reason.
Agents can read a few relevant preferences through the Models tool group. They cannot edit your tiers or thumbs, but may grade their own finished subagent tasks. An explicit model request takes priority, and agents still check current availability, quota, and replacement models before delegating. Rankings start empty and never trigger paid evaluations.

**From your runs** shows each model's subagent results from the last 60 days, with **few runs** below three. Hover on web or tap on mobile for the breakdown by task kind. Rate a finished subagent with a thumb; choose the same thumb again to clear it. Your thumbs carry more weight than parent-agent grades. This evidence never changes your tiers or removes a model.

Only run metadata and ratings are recorded, never prompts or results.
