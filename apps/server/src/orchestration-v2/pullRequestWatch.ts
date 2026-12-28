import type {
  OrchestrationV2Notification,
  PullRequestCheck,
  PullRequestComment,
  PullRequestDetail,
  ThreadPullRequestWatch,
} from "@t3tools/contracts";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";

/**
 * Wakes in a row that bring only comments. Check, conflict, or push news resets the count, so
 * this only stops a chatty bot looping an agent that is replying to it.
 */
export const PULL_REQUEST_WATCH_WAKE_LIMIT = 10;
const LISTED_ITEMS = 10;
const SNIPPET_LENGTH = 200;

export type PullRequestWatchChange =
  | { readonly kind: "checks-failed"; readonly failed: ReadonlyArray<PullRequestCheck> }
  | { readonly kind: "checks-passed"; readonly count: number; readonly required: boolean }
  | { readonly kind: "remarks"; readonly remarks: ReadonlyArray<PullRequestComment> }
  | { readonly kind: "conflicting" };

export interface PullRequestWatchReport {
  /** What the agent has not been told yet. Empty means no wake. */
  readonly changes: ReadonlyArray<PullRequestWatchChange>;
  /** The watch to record, whether or not anything is reported. */
  readonly next: ThreadPullRequestWatch;
  /** This report spends the last wake before the limit, so watching stops after it. */
  readonly exhausted: boolean;
}

// "action-required" is a finished check that needs someone, so the agent hears about it.
const isFailedCheck = (check: PullRequestCheck) =>
  check.status === "failure" || check.status === "cancelled" || check.status === "action-required";

const reviewImage = "https://agents-vade-review.vercel.sh/request-review-";
const reviewButton =
  "<picture>" +
  `<source media="(prefers-color-scheme: dark)" srcset="${reviewImage}dark.svg">` +
  `<source media="(prefers-color-scheme: light)" srcset="${reviewImage}light.svg">` +
  `<img src="${reviewImage}light.svg" alt="Request Review"></picture></a>`;

// Ignore only the standard table, including its optional review button.
// An error can share a comment with a long list of skipped projects.
function routineDeployment(comment: PullRequestComment): boolean {
  if (
    comment.kind !== "issue-comment" ||
    comment.author?.isBot === false ||
    !/^vercel(?:\[bot\])?$/i.test(comment.author?.login ?? "")
  )
    return false;
  const [tag, intro, ...lines] = comment.body.split(/\r?\n/);
  if (
    !/^\[vc\]: #\S+$/.test(tag ?? "") ||
    intro !==
      "The latest updates on your projects. Learn more about [Vercel for GitHub](https://vercel.link/github-learn-more)."
  )
    return false;
  let rows = 0;
  for (const line of lines) {
    if (
      !line ||
      line === "| Project | Deployment | Actions | Updated |" ||
      line === "| :--- | :----- | :------ | :------ |" ||
      /^<details><summary>\d+ Skipped Deployments?<\/summary>$/.test(line) ||
      line === "</details>" ||
      line.replace(
        /^<a href="https:\/\/vercel\.com\/vercel-agent\/request-review\?[^\s"<>]+" rel="noreferrer">/,
        "",
      ) === reviewButton
    )
      continue;
    if (!line.startsWith("| ") || !line.endsWith(" |")) return false;
    const cells = line.slice(2, -2).split(" | ");
    const [project, state, actions, time] = cells;
    if (
      cells.length !== 4 ||
      !/^(?:<a href="https:\/\/vercel\.com\/[^"]+"><sup><img [^<>]+><\/sup><\/a> )?\[[\w.-]+\]\(https:\/\/vercel\.com\/[^\s()]+\)$/.test(
        project!,
      ) ||
      !/^!\[(Ready|Building|Ignored|Skipped)\]\(https:\/\/[^\s()]+\) \[\1\]\(https:\/\/[^\s()]+\)$/.test(
        state!,
      ) ||
      (actions &&
        !actions
          .split(", ")
          .every((action) => /^\[(?:Preview|v0)\]\(https:\/\/[^\s()]+\)$/.test(action))) ||
      !/^<relative-time datetime="[\dT:.Z-]+">[A-Z][a-z]{2} \d{1,2}, \d{4} \d{1,2}:\d{2}[ap]m UTC<\/relative-time>$/.test(
        time!,
      )
    )
      return false;
    rows++;
  }
  return rows > 0;
}

/**
 * Compares a watched pull request with what its agent was last told. Each check is reported as
 * soon as it fails, so a check that never finishes (an advisory review bot) cannot hold the
 * news back. "Passed" is reported once the checks the base branch requires all passed, or all
 * checks where the host marks none required. Remarks count when someone other than the agent's
 * own account wrote them, so its own replies never wake it. `remarks` is null when the
 * conversation could not be read; remarks then wait for a later pass.
 */
export function evaluatePullRequestWatch(
  watch: ThreadPullRequestWatch,
  detail: Pick<PullRequestDetail, "headSha" | "checks" | "mergeability" | "viewer" | "author">,
  remarks: ReadonlyArray<PullRequestComment> | null,
): PullRequestWatchReport {
  const changes: Array<PullRequestWatchChange> = [];
  // A read without the head is no push.
  const headSha = detail.headSha ?? watch.headSha;
  const headMoved = headSha !== watch.headSha;

  // An empty list keeps the last state: a host can answer with one when its check read fails.
  let failedChecks = headMoved ? [] : watch.failedChecks;
  let passed = headMoved ? false : watch.passed;
  let passedChecks = headMoved ? [] : watch.passedChecks;
  if (detail.checks.length > 0) {
    const failed = detail.checks.filter(isFailedCheck);
    const newlyFailed = failed.filter((check) => !failedChecks.includes(check.name));
    if (newlyFailed.length > 0) changes.push({ kind: "checks-failed", failed: newlyFailed });
    // A check that runs again leaves the list, so a rerun that fails again is reported.
    failedChecks = failed.map((check) => check.name);

    const required = detail.checks.filter((check) => check.required === true);
    const gate = required.length > 0 ? required : detail.checks;
    const passedNow = gate.every((check) => check.status !== "pending" && !isFailedCheck(check));
    const gateNames = gate.map((check) => check.name);
    // A watch saved before passedChecks existed takes the current names, so it does not wake.
    const told = passed && passedChecks.length === 0 ? gateNames : passedChecks;
    // A required job created and finished between two passes is never seen pending. Without
    // required checks, any check counts, and advisory bots keep adding passed ones: no wake.
    const gateGrew = required.length > 0 && gateNames.some((name) => !told.includes(name));
    if (passedNow && (!passed || gateGrew)) {
      changes.push({ kind: "checks-passed", count: gate.length, required: required.length > 0 });
    }
    passed = passedNow;
    passedChecks = passedNow ? gateNames : [];
  }

  const own = (detail.viewer ?? detail.author?.login)?.toLowerCase();
  const through = Date.parse(watch.remarksThrough);
  // An edit counts as new activity, so bots that rewrite one summary comment still wake the agent.
  const activeAt = (remark: PullRequestComment) => remark.editedAt ?? remark.createdAt;
  // GitHub times are per second, so remarks at the boundary time are told apart by ID.
  const fresh = (remarks ?? []).filter((remark) => {
    const at = Date.parse(activeAt(remark));
    return (
      (at > through || (at === through && !watch.remarkIds.includes(remark.id))) &&
      remark.author?.login.toLowerCase() !== own
    );
  });
  const news = fresh.filter((comment) => !routineDeployment(comment));
  if (news.length > 0) changes.push({ kind: "remarks", remarks: news });
  const latest = Math.max(through, ...fresh.map((remark) => Date.parse(activeAt(remark))));
  const atLatest = fresh.filter((remark) => Date.parse(activeAt(remark)) === latest);
  const remarksThrough = latest === through ? watch.remarksThrough : activeAt(atLatest[0]!);
  const remarkIds = [
    ...(latest === through ? watch.remarkIds : []),
    ...atLatest.map((remark) => remark.id),
  ];

  // Like a failed check, a conflict that a push did not resolve is news again.
  const toldConflict = !headMoved && watch.conflicting;
  if (detail.mergeability === "conflicting" && !toldConflict) {
    changes.push({ kind: "conflicting" });
  }
  // "unknown" is GitHub still computing after a push; only a clean answer clears a conflict.
  const conflicting =
    detail.mergeability === "unknown" ? toldConflict : detail.mergeability === "conflicting";

  const commentsOnly = changes.length > 0 && changes.every((change) => change.kind === "remarks");
  const progress = headMoved || (changes.length > 0 && !commentsOnly);
  const wakes = (progress ? 0 : watch.wakes) + (commentsOnly ? 1 : 0);
  return {
    changes,
    next: {
      startedAt: watch.startedAt,
      headSha,
      failedChecks,
      passed,
      passedChecks,
      remarksThrough,
      remarkIds,
      conflicting,
      wakes,
    },
    exhausted: commentsOnly && wakes >= PULL_REQUEST_WATCH_WAKE_LIMIT,
  };
}

/**
 * What programs act on wherever it stands in a prompt: Codex loads a named skill, Claude attaches
 * a file and Antigravity runs a command. Anybody can write a comment, so none of it may count.
 */
function quoteMentions(text: string): string {
  return (
    text
      .replace(/(?<!\/)(?:\$(?=[^\s\d])|@(?=\S))|(?<=^|\s)\/(?=[^\s/]+(?:\s|$))/gu, "$&\u2060")
      // The composer also accepts names starting with a digit and other currency symbols.
      .replace(SKILL_MENTION_PATTERN, (match) => match.replace(/\p{Sc}/u, "$&\u2060"))
  );
}

function snippet(body: string): string {
  const text = body
    .replaceAll(/<!--[\s\S]*?-->/g, " ")
    .replaceAll(/\s+/g, " ")
    .trim();
  return text.length <= SNIPPET_LENGTH ? text : `${text.slice(0, SNIPPET_LENGTH - 3)}...`;
}

function listed<T>(items: ReadonlyArray<T>, line: (item: T) => string): Array<string> {
  const lines = items.slice(0, LISTED_ITEMS).map(line);
  if (items.length > LISTED_ITEMS) lines.push(`  - and ${items.length - LISTED_ITEMS} more`);
  return lines;
}

function changeLines(
  change: PullRequestWatchChange,
  context: { readonly baseBranch: string; readonly commit: string },
): Array<string> {
  switch (change.kind) {
    case "checks-failed":
      return [
        `- Checks failed${context.commit}:`,
        ...listed(
          change.failed,
          (check) =>
            `  - ${quoteMentions(check.name)}${check.status === "failure" ? "" : ` (${check.status})`}${check.url ? ` ${check.url}` : ""}`,
        ),
      ];
    case "checks-passed":
      return [
        `- All ${change.count} ${change.required ? "required " : ""}${change.count === 1 ? "check" : "checks"} passed${context.commit}.`,
      ];
    case "remarks":
      return [
        `- ${change.remarks.length} new ${change.remarks.length === 1 ? "comment" : "comments"}:`,
        ...listed(change.remarks, (remark) => {
          const where = remark.path === null ? "" : ` on ${quoteMentions(remark.path)}`;
          const body = snippet(remark.body);
          const said =
            body.length === 0 ? (remark.reviewState ?? "reviewed") : `"${quoteMentions(body)}"`;
          return `  - ${remark.author?.login ?? "someone"}${where}: ${said}${remark.url ? ` ${remark.url}` : ""}`;
        }),
      ];
    case "conflicting":
      return [`- The branch now conflicts with ${context.baseBranch}.`];
  }
}

const SUMMARY: Record<PullRequestWatchChange["kind"], string> = {
  "checks-failed": "checks failed",
  "checks-passed": "checks passed",
  remarks: "new comments",
  conflicting: "merge conflict",
};

/** The wake the agent reads and the timeline notification the user sees. */
export function pullRequestWatchMessage(input: {
  readonly number: number;
  readonly url: string;
  readonly baseBranch: string;
  readonly headSha: string | null;
  readonly report: PullRequestWatchReport;
}): { readonly text: string; readonly notification: OrchestrationV2Notification } {
  const { changes, exhausted } = input.report;
  const context = {
    baseBranch: input.baseBranch,
    commit: input.headSha === null ? "" : ` on ${input.headSha.slice(0, 7)}`,
  };
  const text = [
    `Update on pull request #${input.number} (${input.url}), which SSHCode is watching for you:`,
    ...changes.flatMap((change) => changeLines(change, context)),
    "",
    exhausted
      ? `SSHCode stopped watching after ${PULL_REQUEST_WATCH_WAKE_LIMIT} comment-only updates in a row. Call watch_pull_request to watch it again.`
      : "Look into each item and act on it as your task requires. SSHCode keeps watching and wakes you on the next change, so end your turn when you are done. When you hand the work back to the user, call unwatch_pull_request first so the thread returns to their inbox.",
  ].join("\n");
  const failed = changes.some(
    (change) => change.kind === "checks-failed" || change.kind === "conflicting",
  );
  const summary = changes.map((change) => SUMMARY[change.kind]);
  if (exhausted) summary.push("stopped watching");
  return {
    text,
    notification: {
      source: { kind: "monitor" },
      outcome: failed
        ? "failed"
        : changes.every((change) => change.kind === "checks-passed")
          ? "completed"
          : "updated",
      summary: `#${input.number}: ${summary.join(", ")}`,
    },
  };
}
