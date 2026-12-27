# Terminal history

On web and desktop, press `Cmd/Ctrl+J` to show or hide the terminal. Closing
a terminal stops its running process and clears its history. Hide the panel
to keep both.

Each terminal keeps up to 5,000 lines and 8 MiB of scrollback on its computer. SSHCode removes the oldest output when either limit is reached. A long
line can be shortened at the start. New terminal output is not truncated.

These limits apply when you reconnect and when SSHCode restores saved terminal
history. A client can show less scrollback than the server keeps.

On web and desktop, use Shift+PageUp and Shift+PageDown to read scrollback
without leaving terminal input. Ctrl+Shift+Home and Ctrl+Shift+End jump to the
start and latest output; use Cmd instead of Ctrl on macOS. Full-screen terminal
programs keep these navigation keys.

To copy all retained output, choose Select all in the terminal's context menu,
then copy. Cmd+A on macOS and Ctrl+Shift+A elsewhere select the same output.
Ctrl+A still moves to the beginning of shell input on Windows and Linux.
Jump to latest in the context menu returns to the current output.

Right-click a command or error and choose **Add line to chat** to put that line
in your draft, including any wrapped text. To include several lines, select
them and choose **Add to chat**.

Right-click a terminal and choose **Save history as text** to download `terminal-history.txt`
when your connection allows saving files, or **Attach history to chat** to put it in the draft. Both include all scrollback still held
in that terminal window, even if only a few lines are visible. In a full-screen program,
they capture its current screen. Review the text for private information before sending it.

## fish

SSHCode starts fish with `no-query-term`, avoiding startup waits for terminal
replies. This disables optional fish features that depend on those replies.
SSHCode's exported `fish_features` also hides any universal flags you set with
`set -U fish_features`.

To preserve those flags or enable queries with `query-term`, include them in
`fish_features` in the environment that launches SSHCode. A shell export applies
when you launch SSHCode from that shell; it does not configure a desktop app
launched from the Dock or Finder. Enabling queries can restore the startup wait.
