/**
 * "qa:team:18": a lead's burst of subagents that look and behave like a real evening's work.
 * Each job's brief carries its own "qa:job" line, which the child fixture plays: how many
 * seconds it works, and whether it reports back, fails or asks the owner first.
 */
export type QaJobOutcome = "done" | "fail" | "ask";

interface QaTeamJob {
  readonly title: string;
  readonly role: "implementation" | "research" | "review" | "design" | "test" | "general";
  readonly goal: string;
  readonly report: string;
}

const JOBS: ReadonlyArray<QaTeamJob> = [
  {
    title: "Faster chat switching on the Mac",
    role: "implementation",
    goal: "Opening a chat still restyles the whole window. Find what repaints and cut it.",
    report:
      "Chat switching is down from 210 ms to 74 ms on the 130,000-item chat.\n\n- One restyle per theme change instead of three\n- Highlighting moved after first paint\n\n**Checks:** 212 tests passed, types clean. Commits `9f21c04`, `1b7ae90`.",
  },
  {
    title: "Phone: composer keeps its draft",
    role: "implementation",
    goal: "A draft typed on the phone disappears when the app is closed from the app switcher.",
    report:
      "Drafts now survive a force quit. The composer saved only on blur, so a killed app lost the last words; it saves half a second after typing stops.",
  },
  {
    title: "Review: key approval flow",
    role: "review",
    goal: "Read the key approval change with fresh eyes. Look for ways a key could go to the wrong computer.",
    report:
      "Two real problems, both small. An approval outlived the card that asked for it, and a repeated answer renewed it. No path sends a key to a computer you did not pick.",
  },
  {
    title: "Usage page: what used the points",
    role: "design",
    goal: "The Limits page shows points used but not what used them. Show chats and subagents by share.",
    report:
      "The Limits page now lists the ten chats that used the most points in each window, with their subagents folded inside.",
  },
  {
    title: "Remote: quicker first start for subagents",
    role: "implementation",
    goal: "A subagent on a remote computer waits about 40 s before its first word. Find the slow steps and remove what is not needed.",
    report:
      "First word now lands after 11 s, was 41 s. The copy already on that computer is reused, and packages install only when the lockfile changed.",
  },
  {
    title: "Upstream T3 Code: what changed this week",
    role: "research",
    goal: "List the upstream commits since Dec 16 that are worth taking, with the risk of each.",
    report:
      "Nine of 41 commits are worth taking. The two that matter most are the WebSocket backpressure fix and the smaller diff worker.",
  },
  {
    title: "Tests that fail once in a while",
    role: "test",
    goal: "Four tests failed at random this week. Make each one fail on demand, then fix the cause.",
    report:
      "Three of the four waited on a timer instead of the event. They passed 200 runs in a row after the fix. The fourth is a real race in the preview tab and is still open.",
  },
  {
    title: "Search in long chats",
    role: "implementation",
    goal: "Finding a word in a chat with 100,000 items takes seconds and jumps to the wrong place.",
    report: "Search answers in 90 ms and lands on the right line, also inside folded work.",
  },
  {
    title: "Settings: fewer words, same meaning",
    role: "design",
    goal: "Go through every settings page and shorten the text. Keep each fact that changes a decision.",
    report: "Cut 38% of the words over 14 pages. No setting lost its explanation.",
  },
  {
    title: "Notifications you can act on",
    role: "implementation",
    goal: "Answering a question from a notification should not open the app first.",
    report:
      "Allow, Deny and quick replies now work from the notification on the Mac and the phone.",
  },
  {
    title: "Review: scheduled tasks after sleep",
    role: "review",
    goal: "Check what happens to scheduled tasks when the Mac sleeps through their time.",
    report: "Missed tasks run once after wake, not once per missed time. No problem found.",
  },
  {
    title: "Better error when a plan runs out",
    role: "general",
    goal: "The message after a plan runs out does not say when it comes back.",
    report: "The message now names the plan and the time it resets, and offers the next account.",
  },
];

const PROVIDER_ERROR = "The model stopped answering twice in a row.";

/** Which of a burst's members ask, fail or finish early, by position: one each in every dozen. */
function outcomeFor(index: number): { seconds: number; outcome: QaJobOutcome } {
  const slot = index % 12;
  if (slot === 2) return { seconds: 25, outcome: "done" };
  if (slot === 5) return { seconds: 40, outcome: "done" };
  if (slot === 6) return { seconds: 20, outcome: "ask" };
  if (slot === 8) return { seconds: 35, outcome: "fail" };
  if (slot === 10) return { seconds: 75, outcome: "done" };
  return { seconds: 1800, outcome: "done" };
}

/** "qa:team:18" starts 18; "qa:team:18:quick" has every one of them finish at once. */
export function qaTeamRequest(text: string): { count: number; quick: boolean } | null {
  const match = /qa:team:(\d{1,3})(:quick)?/u.exec(text);
  return match ? { count: Number(match[1]), quick: match[2] !== undefined } : null;
}

export function qaTeamTasks(input: {
  count: number;
  quick: boolean;
  models: ReadonlyArray<string>;
}) {
  return Array.from({ length: input.count }, (_, index) => {
    const job = JOBS[index % JOBS.length]!;
    const round = Math.floor(index / JOBS.length);
    const { seconds, outcome } = input.quick
      ? { seconds: 0, outcome: index % 9 === 8 ? ("fail" as const) : ("done" as const) }
      : outcomeFor(index);
    return {
      title: round === 0 ? job.title : `${job.title} (part ${round + 1})`,
      role: job.role,
      model: input.models[index % input.models.length],
      task: [
        "You are improving SSHCode, a private fork of T3 Code (Mac app, Node server and phone app that run coding agents).",
        "",
        `**Goal.** ${job.goal}`,
        "",
        "**How to work**",
        "- Start from your workspace's current commit and commit in small steps, one subject each.",
        "- Never read or write live data. Use the test app only.",
        "- Run only the tests for what you touch.",
        "- Other agents share this computer: at most 4 test workers.",
        "",
        "**What to check before you report**",
        "- It works in light and dark, and with motion turned off.",
        "- Nothing jumps while a reply streams in.",
        "- The phone and the Mac agree on the words.",
        "",
        "**Final report** (at most 30 lines): the result first, then what you changed, the exact checks you ran, and what is still open.",
        "",
        `qa:job ${JOBS.indexOf(job)} ${seconds} ${outcome}`,
      ].join("\n"),
    };
  });
}

const STEPS = [
  {
    title: "Read src/components/ChatView.tsx",
    kind: "read",
    input: { path: "src/components/ChatView.tsx" },
  },
  { title: "Search for useThreadShells", kind: "search", input: { pattern: "useThreadShells" } },
  { title: "Read src/state/entities.ts", kind: "read", input: { path: "src/state/entities.ts" } },
  {
    title: "vp test run src/state/entities.test.ts",
    kind: "execute",
    input: { command: "vp test run src/state/entities.test.ts" },
  },
  { title: "Edit src/state/entities.ts", kind: "edit", input: { path: "src/state/entities.ts" } },
  { title: "git diff --stat", kind: "execute", input: { command: "git diff --stat" } },
] as const;

const SAYINGS = [
  "Reading how the state reaches the screen first.",
  "The list is rebuilt on every update. Checking who asks for it.",
  "Found the cause. Writing a test that fails before I change it.",
  "The test fails as expected, so now the fix.",
  "Checks pass. Looking at it in light and dark.",
];

/** The child's part of the scenario, from the "qa:job" line in its brief. */
export function qaJobRequest(text: string) {
  const match = /qa:job (\d+) (\d+) (done|fail|ask)/u.exec(text);
  const job = match ? JOBS[Number(match[1])] : undefined;
  if (!match || !job) return null;
  return {
    seconds: Number(match[2]),
    outcome: match[3] as QaJobOutcome,
    report: job.report,
    error: PROVIDER_ERROR,
    step: (index: number) => STEPS[index % STEPS.length]!,
    saying: (index: number) => SAYINGS[index % SAYINGS.length]!,
  };
}
