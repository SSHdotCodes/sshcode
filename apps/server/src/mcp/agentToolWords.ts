import type { AgentToolsState } from "@t3tools/contracts";

type AgentTool = AgentToolsState["tools"][number];

/**
 * What Settings says about each tool. The descriptions agents get are instructions for them,
 * short and full of argument names, so people read these words instead. Grouped by what a
 * person would want to switch off together.
 */
const WORDS: ReadonlyArray<
  readonly [group: string, tools: Readonly<Record<string, readonly [title: string, what: string]>>]
> = [
  [
    "subagents",
    {
      delegate_task: ["Start a subagent", "Gives part of the work to another agent."],
      task_status: ["Read a subagent's report", "Shows how far a subagent is and what it found."],
      task_cancel: ["Stop a subagent", "Ends a subagent the chat started."],
      merge_task: ["Merge a subagent's work", "Checks that finished work fits together first."],
      council: ["Ask several models", "Puts one question to two to four models at once."],
      team_board: ["Team board", "Lets agents on one task share notes and claim files."],
      workflow: ["Saved teams", "Runs a team of agents you or an agent saved."],
      t3_workflow_stop: ["Stop a Claude workflow", "Ends one running Claude workflow."],
      orchestrator_capabilities: [
        "Look up models",
        "Lists the models and accounts agents can use.",
      ],
      model_preferences: [
        "Read your model rankings",
        "Reads what you set in Model family rankings.",
      ],
      usage_limits: ["Check usage limits", "Reads how much of each plan is left."],
    },
  ],
  [
    "chats",
    {
      create_threads: ["Start new chats", "Opens chats of their own when you ask for them."],
      t3_thread_list: ["List chats", "Lists the chats of a project."],
      t3_thread_read: ["Read a chat", "Reads the messages and plans of another chat."],
      t3_thread_search: ["Search chats", "Finds what was said in any chat, archived ones too."],
      t3_thread_send: ["Message a chat", "Sends a message to another chat or a subagent."],
      t3_thread_wait: ["Wait for a chat", "Waits until another chat has finished its answer."],
      t3_thread_interrupt: ["Stop a chat", "Stops the answer another chat is working on."],
      t3_thread_update: ["Change a chat", "Renames, pins or settles a chat, or changes its model."],
      t3_link_files: [
        "Use a linked chat's folder",
        "Reads or edits files in the folder of a linked chat.",
      ],
    },
  ],
  [
    "questions and keys",
    {
      ask_user: ["Ask you a question", "Shows a card with up to four questions."],
      request_secret: [
        "Ask for a password",
        "Takes a password on a private card, never in the chat.",
      ],
      request_api_key: ["Ask for an API key", "Asks for a key, or for the use of one you saved."],
      prepare_api_key: ["Use a saved API key", "Uses a key you approved without showing it."],
      list_api_keys: ["List saved API keys", "Sees the names of your keys, not the keys."],
      t3_pending_request_list: ["List open questions", "Sees which chats wait for an answer."],
      t3_pending_request_read: ["Read an open question", "Reads the question and its choices."],
      t3_pending_request_respond: [
        "Answer a subagent's question",
        "Answers for you when the task already settles it. Never approves permissions.",
      ],
    },
  ],
  [
    "cards and progress",
    {
      show_card: ["Show a card", "Shows a list, numbers, a small chart or buttons in the chat."],
      report_progress: ["Show progress", "Keeps a progress card with stages up to date."],
      overview_offer_action: [
        "Offer an action in Overview",
        "Puts up a button; nothing runs until you press it.",
      ],
    },
  ],
  [
    "schedules and monitors",
    {
      schedule_task: ["Schedule a task", "Runs a prompt later, on a schedule or from a webhook."],
      list_scheduled_tasks: ["List scheduled tasks", "Reads the scheduled tasks of a project."],
      scheduled_task_runs: ["Read past runs", "Reads when scheduled tasks ran and how it went."],
      delete_scheduled_task: ["Delete a scheduled task", "Removes a scheduled task for good."],
      webhook_preview: [
        "Try a webhook",
        "Shows what a sample request would send, without sending.",
      ],
      monitor_start: ["Start a monitor", "Runs a command in the background and wakes the chat."],
      monitor_list: ["List monitors", "Reads the chat's monitors and what they printed."],
      monitor_stop: ["Stop a monitor", "Ends a monitor and what it started."],
    },
  ],
  [
    "browser",
    {
      preview_open: ["Open a tab", "Opens a page in the browser beside the chat."],
      preview_navigate: ["Go to a page", "Loads another address in a tab."],
      preview_snapshot: ["Look at a page", "Reads a page's text and takes a picture of it."],
      preview_act: ["Click and type", "Clicks, types, scrolls and uploads files on a page."],
      preview_dialog: ["Answer a page's dialog", "Accepts or closes a message the page shows."],
      preview_evaluate: ["Run JavaScript", "Runs code inside a page."],
      preview_wait_for: ["Wait for a page", "Waits for text, a button or an address."],
      preview_status: ["List tabs", "Sees which tabs are open and who uses them."],
      preview_resize: ["Resize a page", "Shows a page at another size, such as a phone's."],
      preview_set_appearance: ["Switch light and dark", "Shows a page in its light or dark look."],
      preview_recording_start: ["Start a recording", "Records a tab as a video."],
      preview_recording_stop: ["Save a recording", "Ends the recording and saves the video."],
      qa_sandbox: [
        "Try SSHCode itself",
        "Starts a separate copy with made-up models to test changes.",
      ],
    },
  ],
  [
    "Mac apps",
    {
      computer_status: ["Check access", "Sees whether apps may be used and which agent uses one."],
      computer_open: ["Open an app", "Opens an app and asks for its turn."],
      computer_snapshot: ["Read an app", "Reads the text and buttons of an app."],
      computer_screenshot: ["Take a screenshot of an app", "Takes a picture of the app it uses."],
      computer_action: [
        "Click and type in an app",
        "Clicks, types and scrolls in the app it uses.",
      ],
      computer_release: ["Let go of an app", "Ends its turn and leaves the app open."],
    },
  ],
  [
    "simulators",
    {
      device_list: ["List simulators", "Sees which phones and simulators there are."],
      device_open: ["Open a simulator", "Starts one and shows it beside the chat."],
      device_screenshot: ["Take a screenshot of a simulator", "Takes a picture of its screen."],
      device_close: ["Close a simulator", "Takes it off the screen, or turns it off too."],
    },
  ],
  [
    "X",
    {
      search_x: ["Search X", "Finds posts on X, formerly Twitter."],
      read_x_post: ["Read a post", "Reads a post and its replies from a link."],
    },
  ],
  [
    "projects and tool servers",
    {
      t3_project_list: ["List projects", "Sees the projects on this computer."],
      t3_mcp_servers_read: ["List MCP servers", "Sees which MCP servers are set up."],
      t3_mcp_server_update: ["Change MCP servers", "Adds, changes or removes an MCP server."],
      debug_log: ["Collect debug logs", "Takes log lines from an app for a while."],
    },
  ],
];

const BY_NAME = new Map(
  WORDS.flatMap(([group, tools], groupIndex) =>
    Object.entries(tools).map(
      ([name, [title, description]], index) =>
        [name, { group, title, description, rank: groupIndex * 100 + index }] as const,
    ),
  ),
);

/** Tools as Settings lists them. One missing above comes last, with the words agents get. */
export const agentToolsInPlainWords = (tools: ReadonlyArray<AgentTool>): ReadonlyArray<AgentTool> =>
  tools
    .map((tool) => ({ tool, words: BY_NAME.get(tool.name) }))
    .toSorted(
      (left, right) => (left.words?.rank ?? Infinity) - (right.words?.rank ?? Infinity) || 0,
    )
    .map(({ tool, words }) =>
      words
        ? { ...tool, group: words.group, title: words.title, description: words.description }
        : tool,
    );
