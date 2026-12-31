// @effect-diagnostics preferSchemaOverJson:off - Playwright's local RPC fixtures.
import type { OrchestrationV2ShellSnapshotJson } from "../../packages/contracts/src/index.ts";
import { DateTime } from "effect";
import type { Page } from "playwright-core";
import { detail, reviewReplies } from "./window-pull-requests.ts";

// All of this lives in the test browser. No saved key, outgoing webhook or real account is needed.
const host = "zuqsite.invalid";
const repository = "zuqowner/zuqrepo";
const base = detail(1, true);
const pull = {
  ...base,
  projectTitle: "Zuqproject0",
  title: "Zuqpull",
  author: { login: "zuqperson", name: null, avatarUrl: null },
  host,
  repository,
  url: `https://${host}/${repository}/pull/1`,
  headBranch: "zuqhead",
  baseBranch: "zuqbase",
  labels: [{ name: "zuqtag", color: null }],
  viewerPermissions: { ...base.viewerPermissions, requestReviewers: true, labels: true },
  capabilities: {
    ...base.capabilities,
    review: { ...base.capabilities.review, inlineComment: true },
    reviewers: { request: true, listCandidates: true },
    labels: true,
  },
};
const tasks = ["interval", "bound", "webhook"].map((type) => ({
  id: type,
  title: type === "webhook" ? "Zuqhook" : type === "bound" ? "Zuqbound" : "Zuqschedule",
  prompt: "Ask for a report",
  enabled: false,
  schedule: type === "webhook" ? { type, signature: null } : { type: "interval", everyMs: 900000 },
  projectId: "project-0",
  threadId: type === "bound" ? "big-chat" : null,
  workspaceStrategy:
    type !== "interval"
      ? { type: "root" }
      : { type: "existing_worktree", worktreePath: "/work/zuqcheckout" },
  modelSelection: { instanceId: "acpRegistry_qa", model: "qa-balanced" },
  runtimeMode: "full-access",
  interactionMode: "default",
  createdBy: "user",
  creationSource: "web",
  createdAt: "2026-06-01T00:00:00Z",
  updatedAt: "2026-06-01T00:00:00Z",
  nextRunAt: null,
  lastRunAt: null,
  lastRunError: type === "bound" ? "Could not open /work/zuqfailure" : null,
  lastRunStatus: type === "bound" ? "failed" : "never",
  runCount: 0,
  ...(type === "webhook" && {
    webhook: {
      path: "/hooks/zuqtoken",
      url: "https://zuqhooksite.invalid/hooks/zuqtoken",
      hasSecret: false,
    },
  }),
}));
const replies: Record<string, unknown> = {
  ...reviewReplies,
  "pullRequests.list": {
    viewers: { [host]: "zuqperson" },
    providers: [
      {
        host,
        kind: "github",
        searchesOnHost: true,
        projectCount: 1,
        configured: true,
        detail: null,
      },
    ],
    entries: [pull],
    errors: [],
    truncated: false,
    nextCursors: {},
  },
  "pullRequests.detail": pull,
  "pullRequests.activity": {
    comments: ["review", "review-comment"].map((kind, index) => ({
      id: "review-" + index,
      kind,
      author: { login: index ? "zuqcommenter" : "zuqreviewer", name: null, avatarUrl: null },
      body: index ? "Please rename this" : "Looks good",
      reviewState: index ? null : "APPROVED",
      path: index ? "src/zuqcomment.ts" : "src/zuqreview.ts",
      createdAt: `2026-07-02T0${index + 1}:00:00Z`,
      updatedAt: "2026-07-02T03:00:00Z",
      url: null,
      reactions: [],
      canEdit: false,
    })),
    commentCount: 2,
    commentsTruncated: false,
    reviewThreads: [],
    commits: [],
  },
  "pullRequests.labelCandidates": {
    candidates: [
      { name: "zuqpickertag", color: "ff0000", description: "internal area", isApplied: false },
    ],
    truncated: false,
  },
  "pullRequests.reviewerCandidates": {
    candidates: [
      {
        id: "rev-1",
        kind: "user",
        login: "zuqcandidate",
        name: null,
        avatarUrl: null,
        isRequested: false,
      },
    ],
    truncated: false,
  },
  "pullRequests.requestReviewers": undefined,
  "pullRequests.setLabels": undefined,
  "apiKeys.manage": [
    {
      id: "k-custom-default",
      name: "ZUQDEFAULT_API_KEY",
      label: "Zuqdefault",
      scope: "all",
      threadId: null,
      createdAt: 1700000000000,
      expiresAt: null,
      projectKey: {
        provider: "ZUQCUSTOM_API_KEY",
        custom: {
          title: "Zuqcustomprovider",
          origin: "https://zuqcustomsite.invalid",
        },
      },
      connections: [
        {
          device: "Remote",
          kind: "api",
          tool: "api",
          variable: "ZUQDEFAULT_API_KEY",
          target: "https://zuqproxysite.invalid/v1",
          providerProxy: true,
          delivery: "env",
        },
      ],
    },
    {
      id: "k-other",
      name: "ZUQOTHER_API_KEY",
      label: "Zuqother",
      scope: "all",
      threadId: null,
      createdAt: 1700000000001,
      expiresAt: null,
      connections: [
        {
          device: "Remote",
          kind: "command",
          tool: "zuqtool",
          variable: "ZUQCLI_VAR",
          target: "/opt/zuqbin/run-helper",
          resolved: "/srv/zuqresolved/bin",
          delivery: "env",
        },
      ],
      proposals: [
        {
          connection: {
            device: "Remote",
            kind: "api",
            tool: "api",
            variable: "ZUQPROP_VAR",
            target: "https://zuqpropsite.invalid/v1",
            providerProxy: true,
            delivery: "env",
          },
          args: [],
        },
      ],
    },
    {
      id: "example",
      name: "ZUQKEY",
      label: "Zuqlabel",
      scope: "all",
      threadId: null,
      createdAt: 1700000000000,
      expiresAt: null,
    },
  ],
};

export async function namedHome(page: Page) {
  // The public web build downloads its sign-in widget. This browser is offline and signed out.
  await page.route("**/@clerk/clerk-js@*/dist/clerk.browser.js*", (route) =>
    route.fulfill({
      contentType: "application/javascript",
      headers: { "Access-Control-Allow-Origin": "*" },
      body: `window.Clerk = {
        loaded: true, status: "ready", load: async () => {},
        __internal_lastEmittedResources: { client: { sessions: [] }, session: null, user: null },
        addListener(listener) { listener(this.__internal_lastEmittedResources); return () => {}; },
        on(event, listener) { if (event === "status") listener(this.status); },
        off() {}
      };`,
    }),
  );
  await page.route("**/api/pull-requests/diff*", (route) =>
    route.fulfill({
      json: {
        patch: [
          "diff --git a/src/zuqcodefile.ts b/src/zuqcodefile.ts",
          "--- a/src/zuqcodefile.ts",
          "+++ b/src/zuqcodefile.ts",
          "@@ -1 +1 @@",
          "-export const a = 1;",
          "+export const a = 2;",
          "",
        ].join("\n"),
        truncated: false,
        nextCursor: null,
      },
    }),
  );

  let shellReady = Promise.withResolvers<() => Promise<void>>();
  const until = <T>(signal: Promise<T>, message: string) =>
    Promise.race([
      signal,
      page.waitForTimeout(12000).then(() => {
        throw new Error(message);
      }),
    ]);
  let sendShell: ((value: unknown) => void) | undefined;
  let sequence = 0;
  await page.routeWebSocket(
    (url) => url.pathname === "/ws",
    (socket) => {
      const server = socket.connectToServer();
      // A separate connection can read just the config. Restart the socket carrying
      // the chat list and require both streams on its replacement.
      const ready = shellReady;
      const config = Promise.withResolvers<void>();
      const drop = async () => {
        await server.close({ code: 1012, reason: "restart" });
        await socket.close({ code: 1012, reason: "restart" });
      };
      const tags = new Map<number, string>();
      socket.onMessage((message) => {
        if (typeof message === "string" && message.includes('"tag":')) {
          const { tag, id } = JSON.parse(message);
          tags.set(id, tag);
          if (Object.hasOwn(replies, tag)) {
            socket.send(
              JSON.stringify({
                _tag: "Exit",
                requestId: id,
                exit: { _tag: "Success", value: replies[tag] },
              }),
            );
            return;
          }
        }
        server.send(message);
      });
      server.onMessage((message) => {
        if (typeof message !== "string") return socket.send(message);
        const frame = JSON.parse(message);
        const tag = tags.get(frame.requestId);
        if (tag === "orchestration.subscribeShell" && frame._tag === "Chunk") {
          const { requestId } = frame;
          sendShell = (value) =>
            socket.send(JSON.stringify({ _tag: "Chunk", requestId, values: [value] }));
          void config.promise.then(() => ready.resolve(drop));
          for (const item of frame.values)
            sequence = Math.max(sequence, item.sequence ?? item.throughSequence ?? 0);
        }
        if (tag === "scheduledTasks.subscribe" && frame._tag === "Chunk") {
          socket.send(JSON.stringify({ ...frame, values: [{ tasks }] }));
        } else if (tag === "subscribeServerConfig" && frame._tag === "Chunk") {
          for (const event of frame.values) {
            if (event.type !== "snapshot") continue;
            config.resolve();
            if (!event.config) continue;
            event.config.environment.label = "Zuqcomputer";
            const settings = event.config.settings;
            settings.deviceHosts = [
              {
                id: "qa",
                label: "Zuqdevice",
                target: "zuqssh@qa.invalid",
                identityFile: "/home/zuqidentity/config",
              },
            ];
            settings.sharedKeys = {
              example: { label: "Zuqcredential", value: "", valueRedacted: true },
            };
            settings.providerInstances.acpRegistry_qa.environment = [
              { name: "ZUQ_ENDPOINT", value: "https://zuqendpoint.invalid", sensitive: false },
              { name: "OPENAI_API_KEY", value: "", sensitive: true, sharedKey: "example" },
            ];
            event.config.chatTabs = [{ name: "Zuqtab", position: 1, keepEmpty: true }];
          }
          socket.send(JSON.stringify(frame));
        } else socket.send(message);
      });
    },
  );
  // Deliver a completion locally to the background test window. No turn is started.
  const finish = async (snapshot: OrchestrationV2ShellSnapshotJson) => {
    const chat = snapshot.threads.find((t) => t.id === "chat-9");
    await until(shellReady.promise, "No QA shell stream for the notification check");
    if (!chat) throw new Error("Missing QA chat");
    if (!sendShell) throw new Error("No QA shell stream for the notification check");
    const now = DateTime.formatIso(DateTime.nowUnsafe());
    sequence = Math.max(sequence, snapshot.snapshotSequence) + 1;
    sendShell({
      kind: "thread.updated",
      sequence,
      location: "active",
      thread: { ...chat, latestRunCompletedAt: now, updatedAt: now, replyPreview: "Task complete" },
    });
  };
  const reload = async () => {
    shellReady = Promise.withResolvers();
    await page.reload();
  };
  const reconnect = async () => {
    const drop = await until(shellReady.promise, "No QA shell stream after reload");
    shellReady = Promise.withResolvers();
    await drop();
    await until(shellReady.promise, "No new shell and server snapshot after reconnect");
  };
  return { finish, reload, reconnect };
}
