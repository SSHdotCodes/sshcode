import { toolTitleWithDetail } from "@t3tools/shared/toolActivity";

/**
 * What the own tools of Qwen Code, Hermes and MiniMax Code did, where the row would only name the
 * tool. Behind the label: the inputs worth showing, first one wins.
 */
const OWN_TOOL_TITLES: Readonly<Record<string, readonly [label: string, ...inputs: string[]]>> = {
  ask_user_question: ["Asked a question"],
  ask_user_question_async: ["Asked a question"],
  browser_back: ["Went back in the browser"],
  browser_click: ["Clicked in the browser"],
  browser_console: ["Read the browser's console"],
  browser_exec: ["Used the browser", "code"],
  browser_get_images: ["Listed the images on the page"],
  browser_navigate: ["Opened a page", "url"],
  browser_press: ["Pressed a key in the browser", "key"],
  browser_scroll: ["Scrolled in the browser"],
  browser_snapshot: ["Read the page"],
  browser_type: ["Typed in the browser", "text"],
  browser_vision: ["Looked at the page", "question"],
  clarify: ["Asked a question"],
  cron_create: ["Scheduled a prompt", "prompt"],
  cron_delete: ["Removed a scheduled prompt"],
  cron_list: ["Listed scheduled prompts"],
  cronjob: ["Used its schedules", "action"],
  cronjob_manage: ["Used its schedules", "action"],
  enter_plan_mode: ["Asked to plan first"],
  enter_worktree: ["Moved to a new worktree", "name"],
  execute_code: ["Ran a script"],
  exit_worktree: ["Left the worktree"],
  get_goal: ["Read the goal"],
  image_gen: ["Created an image", "prompt"],
  image_generate: ["Created an image", "prompt"],
  list_agents: ["Listed agents"],
  loop_wakeup: ["Set a wake-up", "reason", "prompt"],
  manage_connections: ["Managed connections", "action"],
  manage_memory: ["Updated its memory"],
  memory: ["Updated its memory"],
  monitor: ["Started watching", "description", "command"],
  process: ["Checked on a running command"],
  propose_goal: ["Suggested a goal", "objective"],
  record_artifact: ["Shared a result", "title"],
  save_memory: ["Added to memory", "fact"],
  save_run_code_script: ["Saved a script", "name"],
  search_memory: ["Searched its memory", "query"],
  send_message: ["Sent a message", "message"],
  session_search: ["Searched past chats", "query"],
  skill: ["Skill", "skill", "name"],
  skill_manage: ["Changed a skill", "name"],
  skill_view: ["Skill", "name"],
  skills_list: ["Listed skills"],
  task_append: ["Sent a message to a subagent", "content"],
  task_create: ["Added a task", "subject"],
  task_list: ["Read the task list"],
  task_output: ["Read background output"],
  task_query: ["Checked on background work"],
  task_stop: ["Stopped background work"],
  task_update: ["Updated a task"],
  text_to_speech: ["Created speech", "text"],
  tool_call: ["Called a tool"],
  tool_describe: ["Looked up tools", "names"],
  tool_search: ["Looked up tools", "query", "queries", "regex"],
  video_gen: ["Created a video", "prompt"],
  video_generate: ["Created a video", "prompt"],
  vision_analyze: ["Looked at an image", "question"],
};

const record = (value: unknown) =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/**
 * The row title for one of these tools, or undefined for any other. `preview` is the short text
 * the program itself puts behind the tool's name, for a call that comes without its input.
 */
export function ownToolTitle(name: string, rawInput: unknown, preview?: string) {
  const input = record(rawInput);
  if (name === "update_goal")
    return input?.status === "complete" || input?.status === "blocked"
      ? `Marked the goal ${input.status}`
      : "Updated the goal";
  if (!Object.hasOwn(OWN_TOOL_TITLES, name)) return undefined;
  const [label, ...keys] = OWN_TOOL_TITLES[name]!;
  const detail = keys
    .map((key) => input?.[key])
    .map((value) => (Array.isArray(value) ? value.join(", ") : value))
    .find((value) => typeof value === "string" && value.trim() !== "");
  return toolTitleWithDetail(label, detail ?? (keys.length === 0 ? undefined : preview));
}
