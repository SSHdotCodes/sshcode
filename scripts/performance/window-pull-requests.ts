// A local host's answers for ui-actions.ts. Exercise the built list and detail pages without
// credentials, network waits, or an account's real pull requests.
import type { Page } from "playwright-core";

const host = "forge.invalid";
const projectTitle = "Project sidebar";
const repository = "sample/ui";
const entries = Array.from({ length: 99 }, (_, index) => ({
  provider: "github",
  host,
  projectId: "project-0",
  projectTitle,
  repository,
  number: index + 1,
  title: `Adjust the window layout ${index + 1}`,
  url: `https://${host}/${repository}/pull/${index + 1}`,
  author: { login: "tester", name: null, avatarUrl: null },
  headBranch: `adjust-${index}`,
  baseBranch: "main",
  state: "open",
  isDraft: false,
  mergeability: "mergeable",
  additions: 42,
  deletions: 5,
  createdAt: "2026-07-01T00:00:00Z",
  updatedAt: "2026-07-02T00:00:00Z",
  viewerReviewRequested: false,
  labels: [{ name: "web", color: null }],
}));
const list = {
  viewers: { [host]: "tester" },
  providers: [
    { host, kind: "github", searchesOnHost: true, projectCount: 1, configured: true, detail: null },
  ],
  entries,
  errors: [],
  truncated: false,
  nextCursors: {},
};
export function detail(number: number, review: boolean) {
  return {
    ...entries[number - 1],
    body: `Check the new sidebar width for change ${number}.\n\n- Open a chat\n- Resize the window\n- Check the scroll position`,
    changedFiles: 1,
    mergedAt: null,
    closedAt: null,
    reviewers: [],
    checks: [],
    mergeCapabilities: { merge: false, squash: false, rebase: false },
    viewerPermissions: {
      actions: [],
      comment: review,
      resolve: false,
      verdicts: [],
      requestReviewers: false,
    },
    capabilities: {
      diff: review,
      comment: review,
      actions: [],
      mergeMethods: [],
      search: true,
      review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
      reviewers: { request: false, listCandidates: false },
    },
  };
}
export const reviewReplies: Record<string, unknown> = {
  "pullRequests.activity": {
    comments: [],
    commentCount: 0,
    commentsTruncated: false,
    reviewThreads: [],
    commits: [],
  },
  "pullRequests.filesViewed": { files: [], truncated: false },
  "pullRequests.checks": { state: "open", checks: [] },
  "pullRequests.listStats": { stats: [] },
  "pullRequests.linkedThreads": { threads: [] },
};

export async function servePullRequests(page: Page, review = false) {
  if (review) {
    await page.route("**/api/pull-requests/diff", (route) =>
      route.fulfill({
        json: {
          patch: [
            "diff --git a/src/chat.ts b/src/chat.ts",
            "--- a/src/chat.ts",
            "+++ b/src/chat.ts",
            "@@ -1 +1 @@",
            "-export const width = 3;",
            "+export const width = 4;",
            "",
          ].join("\n"),
          truncated: false,
          nextCursor: null,
        },
      }),
    );
  }
  // The preview stream also ends in /ws, but has its own frame source.
  const rpc = (url: URL) => url.pathname === "/ws";
  await page.routeWebSocket(rpc, (socket) => {
    const server = socket.connectToServer();
    socket.onMessage((message) => {
      if (typeof message === "string" && message.includes('"tag":"pullRequests.')) {
        const { tag, id, payload } = JSON.parse(message);
        const value =
          tag === "pullRequests.list"
            ? list
            : tag === "pullRequests.detail"
              ? detail(payload.number ?? payload.reference?.number, review)
              : review
                ? reviewReplies[tag]
                : undefined;
        if (value !== undefined) {
          socket.send(
            JSON.stringify({ _tag: "Exit", requestId: id, exit: { _tag: "Success", value } }),
          );
          return;
        }
      }
      server.send(message);
    });
  });
}
