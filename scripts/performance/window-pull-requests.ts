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
function detail(number: number) {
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
      comment: false,
      resolve: false,
      verdicts: [],
      requestReviewers: false,
    },
    capabilities: {
      diff: false,
      comment: false,
      actions: [],
      mergeMethods: [],
      search: true,
      review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
      reviewers: { request: false, listCandidates: false },
    },
  };
}
export async function servePullRequests(page: Page) {
  await page.routeWebSocket(/\/ws\?/, (socket) => {
    const server = socket.connectToServer();
    socket.onMessage((message) => {
      if (typeof message === "string" && message.includes('"tag":"pullRequests.')) {
        const { tag, id, payload } = JSON.parse(message);
        const value =
          tag === "pullRequests.list"
            ? list
            : tag === "pullRequests.detail"
              ? detail(payload.number ?? payload.reference?.number)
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
