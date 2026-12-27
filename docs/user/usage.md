# Usage and limits

Open **Usage** from the sidebar or the command palette, or press `mod+u` on web and
desktop when the terminal is not focused. Customize `usage.open` in
**Settings → Keybindings**.

## Understand your usage

**Usage** combines Codex, Claude Code, Grok Build, OpenCode, Antigravity, Pi, and Cursor history
from your connected environments. It shows token use, cache savings, model breakdowns, and estimated API-equivalent
cost, split by token type and by speed. These estimates are not your subscription bill.
**Premium** is what Fast and Ultrafast requests cost above standard rates. Cost that cannot be
split, such as a provider-reported cost for a model without public rates, shows as **Other**.
Select a model under **Breakdown** to see its trend, cache hit rate, and cost per million tokens.

Totals depend on the history available on each server. Grok turns without a saved completed-turn
record are missing from the totals.

OpenCode reads its SQLite database and older JSON history. Antigravity reads local conversation
databases, including SSHCode-managed profiles. Set `OPENCODE_DATA_DIR` or `ANTIGRAVITY_DATA_DIR` on the
server to read a different data directory; comma-separated paths read multiple directories.

Cursor reads account usage from Cursor's dashboard API using the CLI login saved on the server.
This includes headless SSHCode sessions and desktop usage across machines; the same account counts
once across connected environments. Without an accessible CLI login, SSHCode shows a
notice instead of incomplete local totals. SSHCode does not estimate missing tokens from conversation text.
On macOS, choose **Enable Cursor usage** on Usage to allow SSHCode to read your existing CLI login
from Keychain. You can turn it off in **Settings → Providers → Usage providers**. macOS may ask
you to allow access on the server Mac.

Usage includes each configured account's history, including disabled accounts and archived Codex
sessions. Custom homes follow
the account's home setting or its `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, or `GROK_HOME` environment
variable. Pi reads `~/.pi/agent/sessions`, or the `sessions` directory under
`PI_CODING_AGENT_DIR`. Set `PI_CODING_AGENT_SESSION_DIR` to read a different session directory.
To include sessions saved through `--session-dir` or Pi's `sessionDir` setting, set this environment
variable to the same directory. Pi includes recorded tool and summary costs under `Tools/summaries`.
Use absolute paths or `~/` paths in the account's environment settings; relative environment paths
depend on each project's working directory and cannot be reliably discovered by Usage. Accounts
sharing a history directory count once.

When your app and server support different providers, usage totals may cover only the providers
your app understands. Update the app to include newly supported providers.

On web and desktop, use the environment dropdown to filter costs, tokens, and limits. All
environments are selected by default. The dropdown shows which environments are still scanning;
results appear as each one responds, and figures still updating are dimmed. Until every
environment has answered, the total is marked partial and names the environment it is waiting for.
Cursor shows its last
saved totals first, then updates them when Cursor's API responds.

If recent work is missing or a new model shows no cost, refresh to rescan session history and
update model pricing.

## Look back on your year

From December 1 to January 31, search for **Your 2026 in SSHCode** in the command palette or pick
`/wrapped` in the message box to see your year: messages, turns, subagents, tokens and the models
you used most, over all your connected computers. It counts the chats still stored on each computer
and reads no text, and only your own devices can open it.

## Compare model recommendations

**Best models for you** uses the last 30 days of recorded usage. Quality combines public benchmarks
and rated subagent tasks. Its headline shows one benchmark. The percentages compare the overall
quality score. Value compares models within 15% of the top quality score by quality per
estimated task dollar. Speed estimates how long it takes to generate benchmark output. Budget pick
favors quality among routes costing up to $0.10 per million output tokens, including input and cache.

For a subscription, the model estimate allocates the monthly fee by its share of the account’s
API-priced work. Missing usage or prices can move the estimate. On web or desktop, open the extra
details on a card to see the pricing basis. The plan panel shows capacity separately.

## Set custom model prices

On web or desktop, open the environment dropdown on **Usage**, then choose **Model prices** to add,
edit, or reset a model's estimated price. **Apply to** starts with your current Usage filter;
choose all environments or select individual destinations. Enter the exact model ID and USD
rates per million input and output tokens. You can enter any model ID, including models
without public pricing. When a model on **Usage** has no known price, select it under
**Breakdown** and choose **Set price** to open this table with that model added.

Cache read and cache write rates are optional and use the input rate when blank. Enter `0` for
tokens that are free. Saved prices replace automatic pricing for all of that environment's
history and are shared with clients connected to it. When environments have different prices,
cells show **Mixed**. Edit rates directly in the table, then choose **Save changes** to apply all
edited rows. Untouched cells keep each environment's rate. Select one environment to inspect its
prices. **Reset to automatic** marks a model's override for removal when you save; you can undo
it before saving.

To count one model as another, such as a preview model under its released name, enter the target
model ID under **Map to**. The mapped model no longer appears on **Usage**: its tokens and cost
move to the target model and use the target's price. Clear **Map to** or reset the row to show
the model on its own again.

Each destination reports whether the change saved. Offline or unavailable environments are
marked **Not saved**. Reconnect them and choose **Try again** to finish the same change
without writing again to environments that already saved. Changes are not queued after you close
the dialog.

## Track subscription limits

**Usage → Limits** pools every subscription account it can see per provider, so with several Codex
or Claude accounts across your environments and hubs you read one number per window rather than a
list. Each window card shows how much of the pool is left and a bar with one segment per account,
kept in the same column across windows. Accounts are ordered by their 5-hour reset, soonest
first, or by the first available window when no account reports a 5-hour limit. A gap means the
account does not report that window. When the provider reports reset times, the card also says
when the next reset lands and how much it hands back. The hatched
part of a segment is what that reset restores. Tap a segment or account row for the account's plan,
where it is signed in, and its reset time. On web, you can hover too. Codex and Claude accounts
with banked reset credits show a ticket count and the **Use reset** action in the account details.
Claude resets are not available when the server runs on macOS, where Claude keeps its login in the
Keychain. On narrow screens, numbered rows below
the bar show each account's quota, countdown, and credits. Tap a row to open its details.

The same account signed in on more than one environment, or reported by a hub as well, counts once.
Filter with the environment dropdown to see what a single machine has.

When a machine has an rclone remote named `gdrive:`, a **Storage** card after the plan cards shows
how much of that Google Drive is used, how much is in its trash, and when it was last checked.
The machine checks at startup, every 30 minutes, and when you open or refresh Limits. Machines
that share one Drive show one card.

Opening Limits checks the selected connected environments automatically. Each client waits at
least five minutes between automatic checks of an environment, including after a failed check.
If a window still looks stale, refresh Limits to re-check every provider and hub.

When a provider cannot read its limits, Limits keeps its last reading, marked with the time it was
read (`as of 5:23 PM`). This holds across a server restart. A window that has reset since that
reading is left out. A plan with nothing left to show keeps its row, with one line saying why.

Pick `/usage-limits` from the composer's command menu, or send it as a message, to check the
current model's limits without leaving the conversation. The result opens above the composer and
closes when you dismiss it or send your next message. It uses the same snapshot as **Usage → Limits**, so it does not run the agent or refresh
anything. The command is offered only for providers that appear under **Usage → Limits**.

OpenCode reports Go session, weekly, and monthly allowances and Console budgets for the workspace
signed in on its connected server, including external servers. Each OpenCode instance reports its
own server's workspace. Model budgets apply only to the models they cover.

Older servers that cannot report workspace usage keep local Go limits only. Local OpenCode 2
uses the Go account selected in OpenCode; OpenCode 1 uses `auth.json`, or `OPENCODE_API_KEY`
when that file has no Go key. If the saved key is rejected, sign in to OpenCode Go again. Cursor reports
its monthly allowance, including separate Auto and API usage, using the CLI login or
`CURSOR_AUTH_TOKEN`. On macOS, this includes the default Keychain login after you enable Cursor
usage. Keychain login is used for limits only with Cursor's default API endpoint. If you configure
a custom Cursor endpoint, use an explicit token or file-based CLI login for limits.

Grok reports the remaining subscription allowance and reset time for its current billing period
after signing in with `grok login`. Explicit `XAI_API_KEY` connections and custom authentication
or endpoint configurations do not report subscription limits.

Mistral Vibe shows the **Vibe & Studio** and **API** monthly allowances reported by Mistral,
including usage from other machines. In web or desktop **Settings → Providers**, add
`MISTRAL_API_KEY` to the Mistral Vibe instance's environment variables. The Limits page also
shows when Mistral has enabled pay-as-you-go for either allowance. Manage those settings in
[Mistral Subscription](https://admin.mistral.ai/subscription).

Antigravity on the agy CLI (1.5.18 or later) shows Google's weekly and five-hour Gemini limits,
read from agy's own `/usage` command. Claude and GPT models share a separate allowance, shown once
you have used it. The bundled Antigravity runtime and older agy releases do not report limits, so
those plans appear without bars. When Antigravity reports a limit in a chat, the chat shows any
reset time it provides.

API-key accounts may not report subscription limits. This also applies to Claude connections
using a proxy through `ANTHROPIC_AUTH_TOKEN`.

## Connect a CLIProxyAPI hub

To see pooled accounts, open **Settings → Providers → Usage providers → Add hub**. Choose the
environment that will connect to the hub and enter its URL and management key. No hub is enabled by default. Only connect accounts you own and are allowed to use under the provider's terms.

The hub's Codex, Claude, xAI (shown as Grok), and Antigravity accounts appear under **Usage → Limits**. Accounts for other providers are not read. Codex accounts show banked reset credits; select an
account and choose **Use reset** to redeem one. No hub plugin is required.

This connection supplies usage information; configure
the provider separately to send agent requests through the hub. Remove the hub from the same
settings section when you no longer need it.

## Subscription usage widget

Add **Subscription usage** from your iOS or Android widget gallery to see remaining Codex and
Claude quotas. Tap it to open **Usage → Limits**; on Android this works while SSHCode is running in
the background, otherwise open the app from the launcher. On iOS, use **Edit Widget** to choose
Session, Weekly, or both for each provider. Reopen SSHCode to refresh expired readings.

## Keyboard shortcuts

On web and desktop, open Usage from the command palette. While on Usage,
press `C`, `T`, or `L` for Cost, Tokens, or Limits while not typing in a field.
Use `Ctrl+Shift+1/2/3/4` (`Cmd+Shift+1/2/3/4` on macOS) for the past
24 hours, 7 days, 30 days, or 90 days. Period shortcuts do nothing on Limits.
Press `Escape` to return to the previous page. Customize these shortcuts in
**Settings → Keybindings**.

## Temporary provider failures

When a provider reports temporary capacity or connection trouble, SSHCode retries the same selected
model up to five times, waiting 5, 15, 30, 60, then 120 seconds. The conversation shows the next retry
and remaining attempts, including when you reconnect from another device or restart the server.
Completed work stays in the existing provider conversation. Stop cancels a pending retry, and sending
a new message takes over immediately. After the attempts run out, send a message to retry manually.
Sign-in problems and exhausted usage quotas do not start this retry loop.
