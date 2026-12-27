# Activity log

On web and desktop, consecutive tool calls appear as an expandable summary. Open it to inspect
commands, tool inputs, status, and exit codes. Expand a tool call to see its output. A running
command's output updates live, and long output shows only its most recent part. Use **Open diff** on
a file change to review its contents. A week after a tool call finishes, SSHCode keeps the start and end of its output
and removes its screenshots. Generated images stay.

Repeated messages to the same chats show both counts, for example **Sent 5 messages to
2 chats**. When an agent starts several chats at once, the summary counts the chats
actually created.

Groups with many kinds of activity show up to two specific action categories and a count of the
remaining actions. Commands, file changes, and orchestration changes take priority over reads and
status checks. Expand the group for the full list.

Failed calls do not count as successful messages or creations. Waiting on a chat does not mean
it finished, and an interrupt or cancellation request does not mean the chat stopped. When tool
details are unavailable, summaries use a broader description instead of guessing how many chats
were affected.
