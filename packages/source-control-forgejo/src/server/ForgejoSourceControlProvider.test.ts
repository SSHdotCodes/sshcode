import { SourceControlProviderKind } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { VcsProcessSpawnError } from "@t3tools/contracts";
import { firstNonEmptyLine } from "@t3tools/source-control-core/server/discovery";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";

import * as ForgejoCli from "./ForgejoCli.ts";
import * as ForgejoPullRequestProvider from "./ForgejoPullRequestProvider.ts";
import * as ForgejoSourceControlProvider from "./ForgejoSourceControlProvider.ts";

const processOutput = TestSourceControlHost.processOutput;

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

/** The JSON body a request sends. Forgejo encodes bodies as UTF-8 text. */
const requestJson = (request: HttpClientRequest.HttpClientRequest): unknown => {
  assert.strictEqual(request.body._tag, "Uint8Array");
  return request.body._tag === "Uint8Array"
    ? decodeJson(new TextDecoder().decode(request.body.body))
    : undefined;
};
const encodeJsonEffect = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

it.effect("submits a Forgejo review without sending its summary in the preliminary GET", () => {
  const methods: string[] = [];
  const reviewClient = HttpClient.make((request) => {
    methods.push(request.method);
    if (request.method === "GET") {
      assert.strictEqual(request.url, "https://forgejo.test/api/v1/repos/maria/project/pulls/42");
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(
            encodeJson({
              number: 42,
              title: "Review target",
              body: "",
              html_url: "https://forgejo.test/maria/project/pulls/42",
              user: { login: "maria" },
              state: "open",
              merged: false,
              head: { ref: "feature", sha: "head", repo: null },
              base: { ref: "main", sha: "base", repo: null },
              created_at: "2026-09-13T00:00:00Z",
              updated_at: "2026-09-13T00:00:00Z",
              closed_at: null,
              merged_at: null,
              labels: [],
            }),
          ),
        ),
      );
    }
    assert.strictEqual(request.method, "POST");
    assert.strictEqual(
      request.url,
      "https://forgejo.test/api/v1/repos/maria/project/pulls/42/reviews",
    );
    assert.deepStrictEqual(requestJson(request), {
      event: "COMMENT",
      body: "Review summary",
      commit_id: "head",
      comments: [],
    });
    return Effect.succeed(
      HttpClientResponse.fromWeb(request, new Response('{"id":1}', { status: 200 })),
    );
  });
  return Effect.gen(function* () {
    const cli = yield* ForgejoCli.make;
    const provider = yield* ForgejoPullRequestProvider.make.pipe(
      Effect.provideService(ForgejoCli.ForgejoCli, cli),
    );
    yield* provider.submitReview({
      cwd: "/repo",
      repository: "maria/project",
      host: "forgejo.test",
      number: 42,
      verdict: "comment",
      body: "Review summary",
      comments: [],
    });
    assert.deepStrictEqual(methods, ["GET", "POST"]);
  }).pipe(
    Effect.provideService(HttpClient.HttpClient, reviewClient),
    Effect.provideService(
      FileSystem.FileSystem,
      FileSystem.makeNoop({
        exists: () => Effect.succeed(true),
        readFileString: () =>
          Effect.succeed(
            encodeJson({ hosts: { "forgejo.test": { type: "Application", token: "test-token" } } }),
          ),
      }),
    ),
    Effect.provide(
      TestSourceControlHost.layer({
        process: {
          run: (input) => {
            if (input.command === "git") {
              assert.deepStrictEqual(input.args, ["remote", "-v"]);
              return Effect.succeed(
                processOutput("origin\thttps://forgejo.test/maria/project.git (fetch)"),
              );
            }
            assert.strictEqual(input.command, "fj");
            assert.deepStrictEqual(input.args, ["--host", "https://forgejo.test", "whoami"]);
            return Effect.succeed(processOutput(""));
          },
        },
      }),
    ),
  );
});

it.effect("reads Forgejo checks without repository or viewer requests", () => {
  const paths: string[] = [];
  return Effect.gen(function* () {
    const provider = yield* ForgejoPullRequestProvider.make;
    const read = provider.getChangeRequestChecks;
    if (read === undefined) return yield* Effect.die("checks read missing");
    const result = yield* read({
      cwd: "/repo",
      repository: "acme/web",
      host: "forgejo.test",
      number: 1,
    });
    assert.strictEqual(result.state, "open");
    assert.strictEqual(result.checks[0]?.status, "failure");
    assert.deepStrictEqual(paths, [
      "repos/acme/web/pulls/1",
      "repos/acme/web/statuses/head?sort=recentupdate&limit=50&page=1",
      "repos/acme/web/statuses/head?sort=recentupdate&limit=50&page=2",
    ]);
  }).pipe(
    Effect.provide(
      Layer.mock(ForgejoCli.ForgejoCli)({
        api: (input) => {
          paths.push(input.path);
          assert.match(input.path, /^repos\/acme\/web\/(pulls\/1|statuses\/head)/);
          return Effect.succeed(
            processOutput(
              input.path.endsWith("pulls/1")
                ? `{"number":1,"title":"Checks","body":"","html_url":"https://forgejo.test/acme/web/pulls/1", "user":null,"state":"open","merged":false,
            "head":{"ref":"feature","sha":"head","repo":null},"base":{"ref":"main","sha":"base","repo":null},
            "created_at":"2026-09-16T00:00:00Z","updated_at":"2026-09-16T00:00:00Z","closed_at":null,"merged_at":null,"labels":[]}`
                : input.path.endsWith("page=1")
                  ? `[{"context":"build","status":"failure","description":null,"target_url":null,"updated_at":"2026-09-16T00:00:00Z"}]`
                  : "[]",
            ),
          );
        },
      }),
    ),
  );
});

it.effect("names the commit beside the file versions only when a tick asks for it", () => {
  const paths: string[] = [];
  return Effect.gen(function* () {
    const read = (yield* ForgejoPullRequestProvider.make).getFileRevisions;
    if (read === undefined) return yield* Effect.die("file revisions missing");
    const input = { cwd: "/repo", repository: "acme/web", host: "forgejo.test", number: 1 };

    const forTick = yield* read({ ...input, paths: ["a.ts"], withHeadSha: true });
    assert.deepStrictEqual(forTick, {
      revisions: new Map([["a.ts", "2222222"]]),
      complete: true,
      headSha: "head",
    });
    // The commit last: a push in between must not pass for the version that was read.
    assert.deepStrictEqual(paths, ["repos/acme/web/pulls/1.diff", "repos/acme/web/pulls/1"]);
    yield* read({ ...input, paths: ["a.ts"] });
    assert.strictEqual(paths.length, 3);
  }).pipe(
    Effect.provide(
      Layer.mock(ForgejoCli.ForgejoCli)({
        api: (input) => {
          paths.push(input.path);
          return Effect.succeed(
            processOutput(
              input.path.endsWith(".diff")
                ? "diff --git a/a.ts b/a.ts\nindex 1111111..2222222 100644\n@@ -1 +1 @@\n"
                : `{"number":1,"title":"Ticks","body":"","html_url":"https://forgejo.test/acme/web/pulls/1", "user":null,"state":"open","merged":false,
            "head":{"ref":"feature","sha":"head","repo":null},"base":{"ref":"main","sha":"base","repo":null},
            "created_at":"2026-09-16T00:00:00Z","updated_at":"2026-09-16T00:00:00Z","closed_at":null,"merged_at":null,"labels":[]}`,
            ),
          );
        },
      }),
    ),
  );
});

it.effect.each([
  ["Ready", false, true, false, "mergeable"],
  ["Draft", true, false, true, "unknown"],
  ["Blocked", false, false, false, "unknown"],
  ["Unchecked", false, undefined, false, "unknown"],
  ["WIP: Legacy draft", undefined, false, true, "unknown"],
  ["[WIP] Legacy draft", undefined, false, true, "unknown"],
  ["WIP: Explicitly ready", false, false, false, "unknown"],
] as const)(
  "reads Forgejo mergeability for %s (draft=%s, mergeable=%s) across list, summary and detail",
  ([title, draft, mergeable, isDraft, mergeability]) => {
    const pr = {
      number: 42,
      title,
      body: "",
      html_url: "https://forgejo.test/maria/project/pulls/42",
      user: { login: "maria" },
      state: "open",
      merged: false,
      ...(draft === undefined ? {} : { draft }),
      ...(mergeable === undefined ? {} : { mergeable }),
      head: { ref: "feature", sha: "head", repo: null },
      base: { ref: "main", sha: "base", repo: null },
      created_at: "2026-09-16T00:00:00Z",
      updated_at: "2026-09-16T00:00:00Z",
      closed_at: null,
      merged_at: null,
      labels: [],
    };
    return Effect.gen(function* () {
      const provider = yield* ForgejoPullRequestProvider.make;
      const readSummary = provider.getChangeRequestSummary;
      if (readSummary === undefined) return yield* Effect.die("summary read missing");
      const input = { cwd: "/repo", repository: "maria/project", host: "forgejo.test", number: 42 };
      const list = yield* provider.listChangeRequests({
        ...input,
        state: "open",
        involvement: "all",
        viewer: "maria",
        limit: 10,
      });
      const summary = yield* readSummary(input);
      const detail = yield* provider.getChangeRequest(input);
      assert.strictEqual(list.items.length, 1);
      assert.strictEqual(detail.headSha, "head");
      for (const result of [list.items[0]!, summary, detail]) {
        assert.strictEqual(result.mergeability, mergeability);
        assert.strictEqual(result.isDraft, isDraft);
      }
    }).pipe(
      Effect.provide(
        Layer.mock(ForgejoCli.ForgejoCli)({
          api: (input) => {
            const [path, query] = input.path.split("?");
            let response: unknown;
            switch (path) {
              case "repos/maria/project/pulls":
                response = new URLSearchParams(query).get("page") === "1" ? [pr] : [];
                break;
              case "repos/maria/project/pulls/42":
                response = pr;
                break;
              case "repos/maria/project":
                response = { full_name: "maria/project", permissions: { push: true, admin: true } };
                break;
              case "user":
                response = pr.user;
                break;
              case "repos/maria/project/statuses/head":
                response = [];
                break;
              default:
                return Effect.die(`Unexpected Forgejo request: ${input.path}`);
            }
            return encodeJsonEffect(response).pipe(Effect.orDie, Effect.map(processOutput));
          },
        }),
      ),
    );
  },
);

it.effect("lists each possible Forgejo reviewer once, with one request for them", () => {
  const paths: string[] = [];
  const pr = {
    number: 42,
    title: "Reviewers",
    body: "",
    html_url: "https://forgejo.test/maria/project/pulls/42",
    user: { login: "maria" },
    state: "open",
    merged: false,
    head: { ref: "feature", sha: "head", repo: null },
    base: { ref: "main", sha: "base", repo: null },
    created_at: "2026-09-16T00:00:00Z",
    updated_at: "2026-09-16T00:00:00Z",
    closed_at: null,
    merged_at: null,
    labels: [],
    requested_reviewers: [{ login: "ana" }],
  };
  return Effect.gen(function* () {
    const provider = yield* ForgejoPullRequestProvider.make;
    const listed = yield* provider.listReviewerCandidates({
      cwd: "/repo",
      repository: "maria/project",
      host: "forgejo.test",
      number: 42,
    });
    assert.deepStrictEqual(
      listed.candidates.map((candidate) => [candidate.login, candidate.isRequested]),
      [
        ["ana", true],
        ["bo", false],
      ],
    );
    assert.isFalse(listed.truncated);
    assert.strictEqual(paths.filter((path) => path.includes("/assignees")).length, 1);
  }).pipe(
    Effect.provide(
      Layer.mock(ForgejoCli.ForgejoCli)({
        // The server ignores `page` and `limit` here and names no next page.
        api: (input) => {
          paths.push(input.path);
          return encodeJsonEffect(
            input.path.includes("/assignees")
              ? [{ login: "maria" }, { login: "ana" }, { login: "bo" }]
              : pr,
          ).pipe(Effect.orDie, Effect.map(processOutput));
        },
      }),
    ),
  );
});

it.effect("gives Forgejo identities the browser URL of the login that serves them", () =>
  Effect.gen(function* () {
    const provider = yield* ForgejoSourceControlProvider.make;
    const refine = provider.refineRepositoryIdentity;
    assert.isDefined(refine);
    const identity = (remoteUrl: string, provider?: string) => ({
      canonicalKey: "forge.test/team/repo",
      locator: { source: "git-remote" as const, remoteName: "origin", remoteUrl },
      rootPath: "/repo",
      ...(provider === undefined ? {} : { provider }),
    });
    const served = (baseUrl: string) => () =>
      Effect.succeed({
        provider: {
          kind: SourceControlProviderKind.make("forgejo"),
          name: "Forgejo / Gitea",
          baseUrl,
        },
        remoteName: "origin",
        remoteUrl: "",
      });

    // An installation mount in the HTTP path is the login's, not the repository's.
    assert.deepStrictEqual(
      yield* refine!({
        identity: identity("http://forge.test:3000/git/team/repo.git"),
        resolveContext: served("http://forge.test:3000/git/"),
      }),
      {
        ...identity("http://forge.test:3000/git/team/repo.git"),
        provider: SourceControlProviderKind.make("forgejo"),
        webUrl: "http://forge.test:3000/git/team/repo",
      },
    );
    // An SSH alias keeps its whole path.
    assert.strictEqual(
      (yield* refine!({
        identity: identity("ssh://git@ssh.forge.test/team/repo.git"),
        resolveContext: served("http://forge.test:3000/git"),
      })).webUrl,
      "http://forge.test:3000/git/team/repo",
    );
    // Another host's identity, or a remote no Forgejo login serves, is left alone.
    const github = identity("https://github.com/team/repo.git", "github");
    assert.strictEqual(
      yield* refine!({ identity: github, resolveContext: () => Effect.die("not asked") }),
      github,
    );
    const unserved = identity("http://forge.test:3000/team/repo.git");
    assert.strictEqual(
      yield* refine!({ identity: unserved, resolveContext: () => Effect.succeed(null) }),
      unserved,
    );
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(FileSystem.FileSystem, FileSystem.makeNoop({})),
        TestSourceControlHost.layer(),
        Layer.mock(ForgejoCli.ForgejoCli)({}),
      ),
    ),
  ),
);

/** One pull request as the list answers with it, with what the per-branch lookup reads. */
const listedPull = (
  number: number,
  head: { readonly label: string; readonly ref: string },
  merged = false,
) => ({
  number,
  title: `Pull request ${number}`,
  html_url: `https://forgejo.test/maria/project/pulls/${number}`,
  state: merged ? "closed" : "open",
  merged,
  head: {
    ...head,
    sha: "head",
    repo: { full_name: "maria/project", owner: { login: "maria" } },
  },
  base: {
    label: "main",
    ref: "main",
    sha: "base",
    repo: { full_name: "maria/project", owner: { login: "maria" } },
  },
  updated_at: "2026-09-16T00:00:00Z",
});

const branchLookup = (
  state: "open" | "all",
  answer: (page: number) => ReadonlyArray<unknown>,
  headSelector = "topic",
) => {
  const paths: string[] = [];
  return Effect.gen(function* () {
    const provider = yield* ForgejoSourceControlProvider.make;
    const found = yield* provider.listChangeRequests({
      cwd: "/repo",
      headSelector,
      state,
    });
    return { found, requests: paths.length };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(FileSystem.FileSystem, FileSystem.makeNoop({})),
        TestSourceControlHost.layer(),
        Layer.mock(ForgejoCli.ForgejoCli)({
          resolveRepository: () =>
            Effect.succeed({
              login: "work",
              repository: "maria/project",
              baseUrl: "https://forgejo.test",
            }),
          api: (input) => {
            paths.push(input.path);
            const page = Number(new URLSearchParams(input.path.split("?")[1]).get("page"));
            return encodeJsonEffect(answer(page)).pipe(Effect.orDie, Effect.map(processOutput));
          },
        }),
      ),
    ),
  );
};

it.effect("still finds a merged Forgejo pull request once its branch was deleted", () =>
  Effect.gen(function* () {
    // The server then names the ref it keeps for the pull request, and the branch in `label` only.
    const merged = listedPull(12, { label: "topic", ref: "refs/pull/12/head" }, true);
    const { found } = yield* branchLookup("all", (page) => (page === 1 ? [merged] : []));
    assert.deepStrictEqual(
      found.map((entry) => [entry.number, entry.state, entry.headRefName]),
      [[12, "merged", "topic"]],
    );
  }),
);

it.effect("reads past a Forgejo row that is null", () =>
  Effect.gen(function* () {
    const mine = listedPull(3, { label: "topic", ref: "topic" });
    const { found } = yield* branchLookup("open", (page) => (page === 1 ? [null, mine] : []));
    assert.deepStrictEqual(
      found.map((entry) => entry.number),
      [3],
    );
  }),
);

it.effect("names a renamed Forgejo repository as the checkout does, and a fork as it is", () =>
  Effect.gen(function* () {
    // The server follows the old name, maria/project, and answers with the new one.
    const repo = (owner: string) => ({ full_name: `${owner}/site`, owner: { login: owner } });
    const row = (number: number, headOwner: string) => {
      const pull = listedPull(number, { label: "topic", ref: "topic" });
      return {
        ...pull,
        html_url: `https://forgejo.test/new-org/site/pulls/${number}`,
        head: { ...pull.head, repo: repo(headOwner) },
        base: { ...pull.base, repo: repo("new-org") },
      };
    };
    const rows = (page: number) => (page === 1 ? [row(3, "new-org"), row(4, "mona")] : []);
    const { found } = yield* branchLookup("open", rows);
    assert.deepStrictEqual(
      found.map((entry) => [
        entry.url,
        entry.headRepositoryNameWithOwner,
        entry.headRepositoryOwnerLogin,
        entry.isCrossRepository,
      ]),
      [
        ["https://forgejo.test/maria/project/pulls/3", "maria/project", "maria", false],
        ["https://forgejo.test/maria/project/pulls/4", "mona/site", "mona", true],
      ],
    );
    const own = yield* branchLookup("open", rows, "maria:topic");
    assert.deepStrictEqual(
      own.found.map((entry) => entry.number),
      [3],
    );
  }),
);

it.effect("does not walk a whole repository on a server without a branch filter", () =>
  Effect.gen(function* () {
    const others = (page: number) =>
      page > 60
        ? []
        : Array.from({ length: 50 }, (_, index) =>
            listedPull(3000 - (page - 1) * 50 - index, { label: "other", ref: "other" }, true),
          );
    const { found, requests } = yield* branchLookup("all", (page) =>
      page === 2
        ? [listedPull(9, { label: "topic", ref: "topic" }), ...others(page)]
        : others(page),
    );
    assert.deepStrictEqual(
      found.map((entry) => entry.number),
      [9],
    );
    assert.strictEqual(requests, 5);
    // One that filters is still read to its end.
    const filtered = yield* branchLookup("all", (page) =>
      page > 7 ? [] : [listedPull(page, { label: "topic", ref: "topic" }, true)],
    );
    assert.strictEqual(filtered.found.length, 7);
  }),
);

it.effect("loads Forgejo pull request references from files and commits views", () =>
  Effect.gen(function* () {
    const provider = yield* ForgejoSourceControlProvider.make;
    for (const reference of [
      "42",
      "#42",
      "https://forgejo.test/maria/project/pulls/42",
      "https://forgejo.test/maria/project/pulls/42/",
      "https://forgejo.test/maria/project/pulls/42/files?w=1#diff-1",
      "http://forgejo.test:3000/git/maria/project/pulls/42/commits",
    ]) {
      const result = yield* provider.getChangeRequest({ cwd: "/repo", reference });
      assert.strictEqual(result.number, 42);
      assert.strictEqual(result.title, "Forgejo view reference");
    }
    const invalid = yield* provider
      .getChangeRequest({
        cwd: "/repo",
        reference: "https://forgejo.test/maria/project/pulls/42invalid/files",
      })
      .pipe(Effect.result);
    assert.strictEqual(invalid._tag, "Failure");
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(FileSystem.FileSystem, FileSystem.makeNoop({})),
        TestSourceControlHost.layer({ process: {} }),
        Layer.mock(ForgejoCli.ForgejoCli)({
          resolveRepository: () =>
            Effect.succeed({
              login: "work",
              repository: "maria/project",
              baseUrl: "https://forgejo.test",
            }),
          api: (input) => {
            assert.strictEqual(input.path, "repos/maria/project/pulls/42");
            return encodeJsonEffect({
              number: 42,
              title: "Forgejo view reference",
              html_url: "https://forgejo.test/maria/project/pulls/42",
              state: "open",
              merged: false,
              base: { ref: "main", sha: "base", repo: null },
              head: { ref: "feature", sha: "head", repo: null },
            }).pipe(Effect.orDie, Effect.map(processOutput));
          },
        }),
      ),
    ),
  ),
);

it.effect(
  "loads Forgejo reactions on comments, reviews and inline threads and resolves review mutations",
  () => {
    const user = { login: "maria" };
    const review = {
      id: 8,
      body: "review body",
      user,
      state: "COMMENT",
      submitted_at: "2026-09-12T00:00:00Z",
      html_url: "https://forgejo.test/maria/project/pulls/2#issuecomment-37",
      comments_count: 1,
    };
    const comment = { id: 12, body: "ordinary", user, created_at: review.submitted_at };
    const responses: Record<string, unknown> = {
      user,
      "repos/maria/project/issues/2/comments": [comment],
      "repos/maria/project/pulls/2/reviews": [review],
      "repos/maria/project/pulls/2/reviews/8": review,
      "repos/maria/project/pulls/2/reviews/9": { ...review, id: 9, html_url: "" },
      "repos/maria/project/pulls/2/commits": [],
      "repos/maria/project/issues/2/reactions": [],
      "repos/maria/project/pulls/2/reviews/8/comments": [
        {
          ...comment,
          id: 38,
          body: "inline",
          path: "file.ts",
          position: 1,
          original_position: 1,
          commit_id: "head",
          original_commit_id: "head",
          resolver: null,
        },
      ],
      "repos/maria/project/issues/comments/12/reactions": [{ content: "+1", user }],
      "repos/maria/project/issues/comments/37/reactions": [{ content: "heart", user }],
      "repos/maria/project/issues/comments/38/reactions": [
        { content: "rocket", user: { login: "reviewer" } },
      ],
    };
    const writes: ForgejoCli.ForgejoApiInput[] = [];
    let reactionReads = 0;
    return Effect.gen(function* () {
      const provider = yield* ForgejoPullRequestProvider.make;
      const input = { cwd: "/repo", repository: "maria/project", host: "forgejo.test", number: 2 };
      const activity = yield* provider.getChangeRequestActivity(input);
      assert.deepStrictEqual(
        activity.comments.map((entry) => ({
          id: entry.id,
          kind: entry.kind,
          reactions: entry.reactions,
        })),
        [
          {
            id: "12",
            kind: "issue-comment",
            reactions: [{ content: "thumbs-up", count: 1, actors: [], viewerHasReacted: true }],
          },
          {
            id: "review:8",
            kind: "review",
            reactions: [{ content: "heart", count: 1, actors: [], viewerHasReacted: true }],
          },
          {
            id: "38",
            kind: "review-comment",
            reactions: [
              { content: "rocket", count: 1, actors: ["reviewer"], viewerHasReacted: false },
            ],
          },
        ],
      );
      const inlineComment = activity.comments[2];
      assert.ok(inlineComment);
      assert.deepStrictEqual(activity.reviewThreads[0]?.comments, [inlineComment]);
      for (const reacted of [true, false]) {
        yield* provider.setReaction({ ...input, subjectId: "review:8", content: "heart", reacted });
        yield* provider.setReaction({ ...input, subjectId: "38", content: "rocket", reacted });
      }
      assert.deepStrictEqual(
        writes.map(({ path, method, body }) => ({ path, method, body })),
        [
          {
            path: "repos/maria/project/issues/comments/37/reactions",
            method: "POST",
            body: { content: "heart" },
          },
          {
            path: "repos/maria/project/issues/comments/38/reactions",
            method: "POST",
            body: { content: "rocket" },
          },
          {
            path: "repos/maria/project/issues/comments/37/reactions",
            method: "DELETE",
            body: { content: "heart" },
          },
          {
            path: "repos/maria/project/issues/comments/38/reactions",
            method: "DELETE",
            body: { content: "rocket" },
          },
        ],
      );
      const missing = yield* provider
        .setReaction({ ...input, subjectId: "review:9", content: "heart", reacted: true })
        .pipe(Effect.result);
      assert.strictEqual(missing._tag, "Failure");
      if (missing._tag === "Failure") assert.include(missing.failure.detail, "comment ID");
      assert.strictEqual(writes.length, 4);
      responses["repos/maria/project/pulls/2/reviews/8/comments"] = Array.from(
        { length: 501 },
        (_, index) => ({
          ...comment,
          id: 1000 + index,
          path: "file.ts",
          position: 1,
          original_position: 1,
          commit_id: "head",
          original_commit_id: "head",
          resolver: null,
        }),
      );
      for (let index = 0; index < 500; index++) {
        responses[`repos/maria/project/issues/comments/${1000 + index}/reactions`] = [];
      }
      reactionReads = 0;
      const bounded = yield* provider.getChangeRequestActivity(input);
      assert.strictEqual(bounded.reviewThreads.length, 500);
      assert.strictEqual(
        bounded.comments.filter((entry) => entry.kind === "review-comment").length,
        500,
      );
      assert.strictEqual(bounded.commentsTruncated, true);
      assert.strictEqual(reactionReads, 502);

      const line = {
        ...comment,
        path: "file.ts",
        position: 7,
        original_position: 0,
        commit_id: "head",
        original_commit_id: "head",
        resolver: null,
      };
      responses["repos/maria/project/pulls/2/reviews"] = [
        { ...review, comments_count: 3 },
        { ...review, id: 9, html_url: "" },
      ];
      responses["repos/maria/project/pulls/2/reviews/8/comments"] = [
        { ...line, id: 1000, position: 5, extra_lines_count: 2, resolver: user },
        { ...line, id: 1001, body: "reply" },
        { ...line, id: 1002, position: 0, original_position: 7 },
      ];
      responses["repos/maria/project/pulls/2/reviews/9/comments"] = [{ ...line, id: 1003 }];
      const conversations = yield* provider.getChangeRequestActivity(input);
      assert.deepStrictEqual(
        conversations.reviewThreads.map((thread) => [
          thread.isResolved,
          thread.side,
          thread.comments.map((entry) => entry.id),
        ]),
        [
          [true, "right", ["1000", "1001"]],
          [false, "left", ["1002"]],
          [false, "right", ["1003"]],
        ],
      );
    }).pipe(
      Effect.provide(
        Layer.mock(ForgejoCli.ForgejoCli)({
          api: (input) => {
            if (input.method) {
              writes.push(input);
              return Effect.succeed(processOutput("{}"));
            }
            const path = input.path.split("?")[0]!;
            if (/\/issues\/comments\/\d+\/reactions$/.test(path)) reactionReads++;
            assert.ok(Object.hasOwn(responses, path), `Unexpected Forgejo request: ${path}`);
            const page = Number(new URLSearchParams(input.path.split("?")[1]).get("page"));
            return encodeJsonEffect(page > 1 ? [] : responses[path]).pipe(
              Effect.orDie,
              Effect.map(processOutput),
            );
          },
        }),
      ),
    );
  },
);

it.effect("shows a Forgejo conversation when the reactions of one comment cannot be read", () => {
  const user = { login: "maria" };
  const created = "2026-09-12T00:00:00Z";
  const responses: Record<string, unknown> = {
    user,
    "repos/maria/project/issues/2/comments": [
      { id: 12, body: "stays", user, created_at: created },
      { id: 13, body: "deleted a moment later", user, created_at: created },
    ],
    "repos/maria/project/pulls/2/reviews": [],
    // As Forgejo answers them: the newest first.
    "repos/maria/project/pulls/2/commits": ["last", "first"].map((sha) => ({
      sha,
      author: user,
      commit: { message: sha, committer: { date: created } },
      parents: [],
    })),
    "repos/maria/project/issues/comments/12/reactions": [{ content: "+1", user }],
  };
  return Effect.gen(function* () {
    const provider = yield* ForgejoPullRequestProvider.make;
    const activity = yield* provider.getChangeRequestActivity({
      cwd: "/repo",
      repository: "maria/project",
      host: "forgejo.test",
      number: 2,
    });
    assert.deepStrictEqual(
      activity.comments.map((entry) => [entry.body, entry.reactions?.length]),
      [
        ["stays", 1],
        ["deleted a moment later", 0],
      ],
    );
    assert.deepStrictEqual(activity.reactions, []);
    // Every host answers its commits oldest first.
    assert.deepStrictEqual(
      activity.commits.map((commit) => commit.oid),
      ["first", "last"],
    );
  }).pipe(
    Effect.provide(
      Layer.mock(ForgejoCli.ForgejoCli)({
        api: (input) => {
          const [path, query] = input.path.split("?");
          if (!Object.hasOwn(responses, path!)) {
            return Effect.fail(
              new ForgejoCli.ForgejoCliError({
                command: "tea",
                cwd: input.cwd,
                detail: "The target couldn't be found.",
                reason: "not-found",
              }),
            );
          }
          const page = Number(new URLSearchParams(query).get("page"));
          return encodeJsonEffect(page > 1 ? [] : responses[path!]).pipe(
            Effect.orDie,
            Effect.map(processOutput),
          );
        },
      }),
    ),
  );
});

it.effect("publishes to the account's own Forgejo name in any letter case", () => {
  const created: string[] = [];
  const publish = (repository: string) =>
    Effect.gen(function* () {
      const provider = yield* ForgejoSourceControlProvider.make;
      yield* provider.createRepository({ cwd: "/repo", repository, visibility: "private" });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(FileSystem.FileSystem, FileSystem.makeNoop({})),
          TestSourceControlHost.layer({ process: {} }),
          Layer.mock(ForgejoCli.ForgejoCli)({
            resolveRepository: () =>
              Effect.succeed({ login: "work", repository, baseUrl: "https://forgejo.test" }),
            api: (input) => {
              if (input.method === "POST") created.push(input.path);
              return encodeJsonEffect(
                input.path === "user"
                  ? { login: "maria" }
                  : {
                      full_name: repository,
                      clone_url: `https://forgejo.test/${repository}.git`,
                      ssh_url: `git@forgejo.test:${repository}.git`,
                    },
              ).pipe(Effect.orDie, Effect.map(processOutput));
            },
          }),
        ),
      ),
    );
  return Effect.gen(function* () {
    yield* publish("Maria/project");
    yield* publish("acme/project");
    assert.deepStrictEqual(created, ["user/repos", "orgs/acme/repos"]);
  });
});

it.effect("discovers Forgejo accounts and retains the server port", () =>
  Effect.gen(function* () {
    const auth = ForgejoSourceControlProvider.discovery.parseAuth(
      processOutput(
        yield* encodeJsonEffect([
          {
            name: "work",
            url: "http://forgejo.local:3000",
            ssh_host: "git.forgejo.local",
            user: "maria",
            default: "true",
            valid: "true",
          },
        ]),
      ),
    );
    assert.deepStrictEqual(
      firstNonEmptyLine("\u001b[1mtea version 0.16.0\u001b[0m\n"),
      Option.some("tea version 0.16.0"),
    );
    assert.strictEqual(auth.status, "authenticated");
    assert.deepStrictEqual(auth.account, Option.some("maria"));
    assert.deepStrictEqual(auth.host, Option.some("forgejo.local:3000"));
    const revoked = ForgejoSourceControlProvider.discovery.parseAuth(
      processOutput(
        encodeJson([
          {
            name: "work",
            url: "http://forgejo.local:3000",
            user: "maria",
            default: "true",
            valid: "false",
          },
        ]),
      ),
    );
    assert.strictEqual(revoked.status, "unauthenticated");
    const refined = ForgejoSourceControlProvider.discovery.refineUnknownRemote({
      cwd: "/repo",
      context: {
        provider: {
          kind: SourceControlProviderKind.make("unknown"),
          name: "git.forgejo.local",
          baseUrl: "https://git.forgejo.local",
        },
        remoteName: "origin",
        remoteUrl: "git@git.forgejo.local:maria/project.git",
      },
      auth: processOutput(
        yield* encodeJsonEffect([
          {
            name: "work",
            url: "http://forgejo.local:3000",
            ssh_host: "git.forgejo.local",
            user: "maria",
            default: "true",
          },
        ]),
      ),
    });
    assert.deepStrictEqual(refined, {
      kind: SourceControlProviderKind.make("forgejo"),
      name: "Forgejo / Gitea",
      baseUrl: "http://forgejo.local:3000",
    });
  }),
);

it.effect("does not choose a default Forgejo login across ambiguous SSH server ports", () =>
  Effect.gen(function* () {
    const logins = ForgejoCli.parseForgejoLogins(
      yield* encodeJsonEffect([
        {
          name: "one",
          url: "http://forgejo.local:3000",
          ssh_host: "forgejo.local",
          user: "maria",
          default: "true",
        },
        {
          name: "two",
          url: "http://forgejo.local:4000",
          ssh_host: "forgejo.local",
          user: "maria",
          default: "false",
        },
      ]),
    );
    const remote = ForgejoCli.parseForgejoRemote("git@forgejo.local:maria/project.git");
    assert.isNotNull(remote);
    assert.deepStrictEqual(
      ForgejoCli.parseForgejoRemote("forgejo.local:maria/project.git"),
      remote,
    );
    assert.isUndefined(ForgejoCli.matchForgejoLogin(logins, remote!));
    assert.strictEqual(
      ForgejoCli.matchForgejoLogin(logins, remote!, "forgejo.local:4000")?.name,
      "two",
    );
    assert.isUndefined(ForgejoCli.matchForgejoLogin(logins, remote!, "other.local:4000"));
    const alias = ForgejoCli.parseForgejoRemote("git@ssh.forgejo.local:maria/project.git");
    assert.isNotNull(alias);
    assert.isUndefined(ForgejoCli.matchForgejoLogin(logins, alias!, "forgejo.local:4000"));
    const refined = ForgejoSourceControlProvider.discovery.refineUnknownRemote({
      cwd: "/repo",
      context: {
        provider: {
          kind: SourceControlProviderKind.make("unknown"),
          name: "Forgejo",
          baseUrl: "https://forgejo.local",
        },
        remoteName: "origin",
        remoteUrl: "git@forgejo.local:maria/project.git",
        requestedHost: "forgejo.local:4000",
      },
      auth: processOutput(yield* encodeJsonEffect(logins)),
    });
    assert.strictEqual(refined?.baseUrl, "http://forgejo.local:4000");
    const https = ForgejoCli.parseForgejoRemote("http://forgejo.local:4000/maria/project.git");
    assert.isNotNull(https);
    assert.strictEqual(ForgejoCli.matchForgejoLogin(logins, https!)?.name, "two");
    const hostOnly = ForgejoCli.parseForgejoRemote("http://forgejo.local:4000");
    assert.strictEqual(
      ForgejoCli.matchForgejoLogin(logins, hostOnly!, undefined, true)?.name,
      "two",
    );
    const mounted = logins.map((login) => ({
      ...login,
      url: `http://forgejo.local:4000/${login.name}`,
    }));
    assert.isUndefined(ForgejoCli.matchForgejoLogin(mounted, hostOnly!, undefined, true));
  }),
);

it.effect("rejects HTTP failures even when tea exits successfully", () =>
  Effect.gen(function* () {
    const cli = yield* ForgejoCli.make;
    const result = yield* cli
      .api({
        cwd: "/repo",
        repository: "http://forgejo.local:3000/maria/project",
        path: "repos/maria/project/pulls/42",
        method: "PATCH",
        body: { state: "closed" },
      })
      .pipe(Effect.result);
    assert.strictEqual(result._tag, "Failure");
    if (result._tag === "Failure")
      assert.strictEqual(
        result.failure.detail,
        "Forgejo repository or pull request was not found.",
      );
  }).pipe(
    Effect.provideService(
      FileSystem.FileSystem,
      FileSystem.makeNoop({
        exists: () => Effect.succeed(false),
      }),
    ),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make(() => {
        throw new Error("tea must handle its own HTTP request");
      }),
    ),
    Effect.provide(
      TestSourceControlHost.layer({
        process: {
          run: (input) => {
            if (input.args.at(-1) === "http://forgejo.local:3000/api/v1/repos/maria/project")
              return Effect.succeed(
                processOutput('{"full_name":"maria/project"}', { stderr: "HTTP/1.1 200 OK\n" }),
              );
            if (input.args[0] === "api") {
              assert.strictEqual(input.stdin, '{"state":"closed"}');
              assert.include(input.args, "work");
              assert.include(
                input.args,
                "http://forgejo.local:3000/api/v1/repos/maria/project/pulls/42",
              );
            }
            return Effect.succeed(
              input.args[0] === "login"
                ? processOutput(
                    encodeJson([
                      {
                        name: "work",
                        url: "http://forgejo.local:3000",
                        ssh_host: "forgejo.local",
                        user: "maria",
                        default: "true",
                      },
                    ]),
                  )
                : processOutput('{"message":"not found"}', { stderr: "HTTP/1.1 404 Not Found\n" }),
            );
          },
        },
      }),
    ),
  ),
);

it.effect("writes through tea to a renamed repository instead of losing the comment", () => {
  const writes: string[] = [];
  return Effect.gen(function* () {
    const cli = yield* ForgejoCli.make;
    yield* cli.api({
      cwd: "/repo",
      repository: "http://forgejo.local:3000/maria/old-name",
      path: "repos/maria/old-name/issues/42/comments",
      method: "POST",
      body: { body: "typed by a person" },
    });
    assert.deepStrictEqual(writes, [
      "http://forgejo.local:3000/api/v1/repos/maria/new-name/issues/42/comments",
    ]);
  }).pipe(
    Effect.provideService(
      FileSystem.FileSystem,
      FileSystem.makeNoop({ exists: () => Effect.succeed(false) }),
    ),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make(() => {
        throw new Error("tea must handle its own HTTP request");
      }),
    ),
    Effect.provide(
      TestSourceControlHost.layer({
        process: {
          run: (input) => {
            if (input.args[0] === "login")
              return Effect.succeed(
                processOutput(
                  encodeJson([
                    {
                      name: "work",
                      url: "http://forgejo.local:3000",
                      user: "maria",
                      default: "true",
                    },
                  ]),
                ),
              );
            const url = input.args.at(-1)!;
            // The server redirects the old name with a 301. tea follows it with GET whatever the
            // method was, so a POST there answers 200 with the comments that already exist.
            if (input.args.includes("POST") && !url.includes("/old-name")) writes.push(url);
            return Effect.succeed(
              processOutput(url.endsWith("-name") ? '{"full_name":"maria/new-name"}' : "[]", {
                stderr: "HTTP/1.1 200 OK\n",
              }),
            );
          },
        },
      }),
    ),
  );
});

it.effect("reads a long Forgejo conversation through tea", () => {
  const comments = encodeJson(
    Array.from({ length: 300 }, (_, index) => ({
      id: index + 1,
      body: "a build log\n".repeat(500),
      user: { login: "maria" },
      created_at: "2026-09-16T00:00:00Z",
    })),
  );
  return Effect.gen(function* () {
    const cli = yield* ForgejoCli.make;
    const read = yield* cli.api({
      cwd: "/repo",
      repository: "http://forgejo.local:3000/maria/project",
      path: "repos/maria/project/issues/42/comments",
    });
    assert.isFalse(read.stdoutTruncated);
    assert.strictEqual(read.stdout.length, comments.length);
  }).pipe(
    Effect.provideService(
      FileSystem.FileSystem,
      FileSystem.makeNoop({ exists: () => Effect.succeed(false) }),
    ),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make(() => {
        throw new Error("tea must handle its own HTTP request");
      }),
    ),
    Effect.provide(
      TestSourceControlHost.layer({
        process: {
          run: (input) => {
            if (input.args[0] === "login")
              return Effect.succeed(
                processOutput(
                  encodeJson([
                    {
                      name: "work",
                      url: "http://forgejo.local:3000",
                      user: "maria",
                      default: "true",
                    },
                  ]),
                ),
              );
            // The server keeps the first megabyte of a run that asks for no other limit.
            const limit = input.maxOutputBytes ?? 1_000_000;
            return Effect.succeed({
              ...processOutput(comments.slice(0, limit), { stderr: "HTTP/1.1 200 OK\n" }),
              stdoutTruncated: comments.length > limit,
            });
          },
        },
      }),
    ),
  );
});

it.effect("routes mounted Forgejo repositories without repeating the mount in API paths", () =>
  Effect.gen(function* () {
    const cli = yield* ForgejoCli.make;
    const viewer = yield* cli.api({ cwd: "/upstream-only", host: "code.test", path: "user" });
    assert.strictEqual(viewer.stdout, "[]");
    const mountedRepository = yield* cli.resolveRepository({
      cwd: "/upstream-only",
      host: "code.test",
      repository: "maria/project",
    });
    assert.strictEqual(mountedRepository.baseUrl, "https://code.test/forgejo");
    assert.strictEqual(mountedRepository.repository, "maria/project");
    for (const path of [
      "repos/forgejo/maria/project/pulls?state=open",
      "repos/forgejo/maria/project",
      "repos/reviewer/project/contents/file.ts",
    ]) {
      const result = yield* cli.api({
        cwd: "/repo",
        repository: "forgejo/maria/project",
        context: {
          provider: {
            kind: SourceControlProviderKind.make("forgejo"),
            name: "Forgejo",
            baseUrl: "https://code.test/forgejo",
          },
          remoteName: "origin",
          remoteUrl: "https://code.test/forgejo/maria/project.git",
        },
        path,
      });
      assert.strictEqual(result.stdout, "[]");
    }
    const sameOwnerAsMount = yield* cli.resolveRepository({
      cwd: "/repo",
      repository: "forgejo/project",
      context: {
        provider: {
          kind: SourceControlProviderKind.make("forgejo"),
          name: "Forgejo",
          baseUrl: "https://code.test/forgejo",
        },
        remoteName: "origin",
        remoteUrl: "ssh://git@code.test/forgejo/project.git",
      },
    });
    assert.strictEqual(sameOwnerAsMount.command, "tea");
    assert.strictEqual(sameOwnerAsMount.repository, "forgejo/project");
  }).pipe(
    Effect.provideService(
      FileSystem.FileSystem,
      FileSystem.makeNoop({
        exists: () => Effect.succeed(true),
        readFileString: () =>
          Effect.succeed(
            encodeJson({
              hosts: { "code.test/forgejo": { type: "Application", token: "test-token" } },
            }),
          ),
      }),
    ),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make(() => {
        throw new Error("tea must handle its own HTTP request");
      }),
    ),
    Effect.provide(
      TestSourceControlHost.layer({
        process: {
          run: (input) => {
            if (input.command === "git")
              return Effect.succeed(
                processOutput("", { exitCode: ChildProcessSpawner.ExitCode(2) }),
              );
            if (input.args[0] === "login")
              return Effect.succeed(
                processOutput(
                  encodeJson([
                    {
                      name: "mounted",
                      url: "https://code.test/forgejo",
                      ssh_host: "code.test",
                      user: "maria",
                      default: "true",
                    },
                  ]),
                ),
              );
            const supported = [
              "https://code.test/forgejo/api/v1/user",
              "https://code.test/forgejo/api/v1/repos/maria/project/pulls?state=open",
              "https://code.test/forgejo/api/v1/repos/maria/project",
              "https://code.test/forgejo/api/v1/repos/reviewer/project/contents/file.ts",
            ];
            if (input.args.at(-1)?.endsWith("/user")) assert.notInclude(input.args, "--repo");
            assert.strictEqual(input.command, "tea");
            return Effect.succeed(
              supported.includes(input.args.at(-1) ?? "")
                ? processOutput("[]", { stderr: "HTTP/1.1 200 OK\n" })
                : processOutput("{}", { stderr: "HTTP/1.1 404 Not Found\n" }),
            );
          },
        },
      }),
    ),
  ),
);

it.effect("prefers fj for HTTP and ported SSH aliases on root servers", () => {
  const commands: string[] = [];
  const requests: string[] = [];
  return Effect.gen(function* () {
    const cli = yield* ForgejoCli.make;
    for (const remoteUrl of [
      "http://forgejo.local:3000/maria/project.git",
      "ssh://git@ssh.forgejo.local:2222/maria/project.git",
      "ssh://git@forgejo.local:2222/maria/project.git",
    ]) {
      const result = yield* cli.api({
        cwd: "/repo",
        repository: "maria/project",
        context: {
          provider: {
            kind: SourceControlProviderKind.make("forgejo"),
            name: "Forgejo",
            baseUrl: "http://forgejo.local:3000",
          },
          remoteName: "origin",
          remoteUrl,
          requestedHost: "forgejo.local:3000",
        },
        path: "repos/maria/project/issues/42/comments",
        method: "POST",
        body: { body: "verified through fj" },
      });
      assert.strictEqual(result.stdout, '{"id":99}');
    }
    assert.deepStrictEqual(commands, ["fj"]);
    assert.deepStrictEqual(requests, [
      "http://forgejo.local:3000/api/v1/repos/maria/project/issues/42/comments",
      "http://forgejo.local:3000/api/v1/repos/maria/project/issues/42/comments",
      "http://forgejo.local:3000/api/v1/repos/maria/project/issues/42/comments",
    ]);
    const viewer = yield* cli.api({
      cwd: "/no-remotes",
      host: "forgejo.local:3000",
      path: "user",
    });
    assert.strictEqual(viewer.stdout, '{"login":"maria"}');
    assert.strictEqual(requests.at(-1), "https://forgejo.local:3000/api/v1/user");
    const upstreamViewer = yield* cli.api({
      cwd: "/upstream-only",
      host: "forgejo.local:3000",
      path: "user",
    });
    assert.strictEqual(upstreamViewer.stdout, '{"login":"maria"}');
    assert.strictEqual(requests.at(-1), "http://forgejo.local:3000/api/v1/user");
    yield* cli.api({ cwd: "/partial-clone", host: "forgejo.local:3000", path: "user" });
    assert.strictEqual(requests.at(-1), "http://forgejo.local:3000/api/v1/user");
    const upstreamRepository = yield* cli.resolveRepository({
      cwd: "/upstream-only",
      host: "forgejo.local:3000",
      repository: "maria/project",
    });
    assert.strictEqual(upstreamRepository.baseUrl, "http://forgejo.local:3000");
    assert.strictEqual(upstreamRepository.repository, "maria/project");
    const httpViewer = yield* cli.api({ cwd: "/repo", host: "forgejo.local:3000", path: "user" });
    assert.strictEqual(httpViewer.stdout, '{"login":"maria"}');
    assert.strictEqual(requests.at(-1), "http://forgejo.local:3000/api/v1/user");
  }).pipe(
    Effect.provideService(
      FileSystem.FileSystem,
      FileSystem.makeNoop({
        exists: () => Effect.succeed(true),
        readFileString: () =>
          Effect.succeed(
            encodeJson({
              hosts: {
                "forgejo.local:3000": { type: "Application", token: "test-token" },
                "forgejo.local:4000": { type: "Application", token: "other-token" },
              },
              aliases: { "ssh.forgejo.local:2222": "forgejo.local:3000" },
            }),
          ),
      }),
    ),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) => {
        requests.push(request.url);
        if (request.url.endsWith("/user")) {
          assert.strictEqual(request.method, "GET");
          assert.strictEqual(request.headers.authorization, "token test-token");
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response('{"login":"maria"}')),
          );
        }
        assert.strictEqual(request.method, "POST");
        assert.strictEqual(request.headers.authorization, "token test-token");
        assert.deepStrictEqual(requestJson(request), { body: "verified through fj" });
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, new Response('{"id":99}', { status: 201 })),
        );
      }),
    ),
    Effect.provide(
      TestSourceControlHost.layer({
        process: {
          run: (input) => {
            commands.push(input.command);
            if (input.cwd === "/partial-clone" && input.command === "git")
              return Effect.succeed(
                processOutput(
                  "origin\thttp://forgejo.local:3000/maria/project.git (fetch) [blob:none]\norigin\thttp://forgejo.local:3000/maria/project.git (push)",
                ),
              );
            if (input.command === "git")
              return Effect.succeed(
                input.cwd === "/no-remotes"
                  ? processOutput("", { exitCode: ChildProcessSpawner.ExitCode(2) })
                  : processOutput(
                      `${input.cwd === "/upstream-only" ? "upstream" : "origin"}\thttp://forgejo.local:3000/maria/project.git (fetch)\nother\thttp://forgejo.local:3000/maria/other.git (fetch)\nunrelated\thttp://other.local:3000/maria/project.git (fetch)`,
                    ),
              );
            assert.strictEqual(input.command, "fj");
            assert.deepStrictEqual(input.args, [
              "--host",
              input.cwd === "/no-remotes"
                ? "https://forgejo.local:3000"
                : "http://forgejo.local:3000",
              "whoami",
            ]);
            return Effect.succeed(processOutput(""));
          },
        },
      }),
    ),
  );
});

it.effect("loads later fj review pages when the server caps pages below the requested size", () => {
  const pages: number[] = [];
  let issueCommentRequests = 0;
  return Effect.gen(function* () {
    const cli = yield* ForgejoCli.make;
    const provider = yield* ForgejoPullRequestProvider.make.pipe(
      Effect.provideService(ForgejoCli.ForgejoCli, cli),
    );
    const activity = yield* provider.getChangeRequestActivity({
      cwd: "/repo",
      repository: "maria/project",
      host: "forgejo.test",
      number: 42,
    });
    assert.strictEqual(activity.commentCount, 42);
    assert.strictEqual(activity.comments.at(-1)?.id, "review:41");
    assert.strictEqual(activity.commentsTruncated, false);
    assert.deepStrictEqual(pages, [1, 2, 3]);
    assert.strictEqual(issueCommentRequests, 1);
  }).pipe(
    Effect.provideService(
      FileSystem.FileSystem,
      FileSystem.makeNoop({
        exists: () => Effect.succeed(true),
        readFileString: () =>
          Effect.succeed(
            encodeJson({ hosts: { "forgejo.test": { type: "Application", token: "test-token" } } }),
          ),
      }),
    ),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) => {
        const url = new URL(request.url);
        if (url.pathname === "/api/v1/repos/maria/project/issues/42/comments") {
          issueCommentRequests++;
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(
                encodeJson([
                  {
                    id: 100,
                    body: "Unpaginated issue comment",
                    user: { login: "maria" },
                    created_at: "2026-09-13T00:00:00Z",
                  },
                ]),
              ),
            ),
          );
        }
        if (url.pathname.endsWith("/reviews")) {
          const page = Number(url.searchParams.get("page"));
          pages.push(page);
          assert.ok(page >= 1 && page <= 3);
          const reviews = Array.from({ length: page < 3 ? 20 : 1 }, (_, index) => ({
            id: (page - 1) * 20 + index + 1,
            body: "Review from a capped page",
            user: { login: "maria" },
            state: "COMMENT",
            submitted_at: "2026-09-13T00:00:00Z",
            comments_count: 0,
          }));
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(encodeJson(reviews), {
                headers:
                  page === 2
                    ? {}
                    : {
                        Link:
                          page === 1
                            ? `<${url.origin}${url.pathname}?limit=50&page=2>; rel="next"`
                            : `<${url.origin}${url.pathname}?limit=50&page=1>; rel="prev"`,
                      },
              }),
            ),
          );
        }
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(encodeJson(url.pathname === "/api/v1/user" ? { login: "maria" } : [])),
          ),
        );
      }),
    ),
    Effect.provide(
      TestSourceControlHost.layer({
        process: {
          run: (input) => {
            if (input.command === "git") {
              assert.deepStrictEqual(input.args, ["remote", "-v"]);
              return Effect.succeed(
                processOutput("origin\thttps://forgejo.test/maria/project.git (fetch)"),
              );
            }
            assert.strictEqual(input.command, "fj");
            assert.deepStrictEqual(input.args, ["--host", "https://forgejo.test", "whoami"]);
            return Effect.succeed(processOutput(""));
          },
        },
      }),
    ),
  );
});

it.effect("falls back to tea when fj is missing or has no account for this server", () =>
  Effect.gen(function* () {
    for (const scenario of ["missing-cli", "missing-account", "stale-invalid-storage"] as const) {
      const commands: string[] = [];
      yield* Effect.gen(function* () {
        const cli = yield* ForgejoCli.make;
        const result = yield* cli.api({
          cwd: "/repo",
          repository: "https://forgejo.local:3000/maria/project",
          path: "repos/maria/project/pulls",
        });
        assert.strictEqual(result.stdout, "[]");
        assert.deepStrictEqual(
          commands,
          scenario === "missing-account" ? ["tea", "tea"] : ["fj", "tea", "tea"],
        );
        const viewer = yield* cli.api({
          cwd: "/upstream-only",
          host: "forgejo.local:3000",
          path: "user",
        });
        assert.strictEqual(viewer.stdout, "[]");
      }).pipe(
        Effect.provideService(
          FileSystem.FileSystem,
          FileSystem.makeNoop({
            exists: () => Effect.succeed(true),
            readFileString: () =>
              Effect.succeed(
                scenario === "stale-invalid-storage"
                  ? "invalid json"
                  : encodeJson({
                      hosts: {
                        [scenario === "missing-cli" ? "forgejo.local:3000" : "other.local"]: {
                          type: "Application",
                          token: "test-token",
                        },
                      },
                    }),
              ),
          }),
        ),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => {
            throw new Error("tea must handle its own HTTP request");
          }),
        ),
        Effect.provide(
          TestSourceControlHost.layer({
            process: {
              run: (input) => {
                commands.push(input.command);
                if (input.command === "git")
                  return Effect.succeed(
                    processOutput("", { exitCode: ChildProcessSpawner.ExitCode(2) }),
                  );
                if (input.command === "fj")
                  return Effect.fail(
                    new VcsProcessSpawnError({
                      operation: input.operation,
                      command: input.command,
                      cwd: input.cwd,
                      cause: new Error("fj not found"),
                    }),
                  );
                assert.strictEqual(input.command, "tea");
                if (input.args.at(-1)?.endsWith("/user")) assert.notInclude(input.args, "--repo");
                return Effect.succeed(
                  input.args[0] === "login"
                    ? processOutput(
                        encodeJson([
                          {
                            name: "work",
                            url: "https://forgejo.local:3000",
                            user: "maria",
                            default: "true",
                            valid: "true",
                          },
                        ]),
                      )
                    : processOutput("[]", { stderr: "HTTP/1.1 200 OK\n" }),
                );
              },
            },
          }),
        ),
      );
    }
  }),
);

it.effect("handles fj mutation statuses without retrying failures or reading absent bodies", () =>
  Effect.gen(function* () {
    for (const status of [0, 204, 205, 302, 401, 403, 404, 429, 500]) {
      let writes = 0;
      yield* Effect.gen(function* () {
        const cli = yield* ForgejoCli.make;
        const result = yield* cli
          .api({
            cwd: "/repo",
            repository: "https://forgejo.local/maria/project",
            path: "repos/maria/project/issues/42/comments",
            method: "POST",
            body: { body: "only once" },
          })
          .pipe(Effect.result);
        assert.strictEqual(result._tag, status > 0 && status < 300 ? "Success" : "Failure");
        if (result._tag === "Success") assert.strictEqual(result.success.stdout, "");
        if (result._tag === "Failure") {
          assert.strictEqual(result.failure.command, "fj");
          assert.strictEqual(result.failure.httpStatus, status || undefined);
          assert.strictEqual(result.failure.unanswered === true, status === 0);
          assert.isUndefined(result.failure.cause);
        }
        assert.strictEqual(writes, 1);
      }).pipe(
        Effect.provideService(
          FileSystem.FileSystem,
          FileSystem.makeNoop({
            exists: () => Effect.succeed(true),
            readFileString: () =>
              Effect.succeed(
                encodeJson({
                  hosts: {
                    "forgejo.local": { type: "Application", token: "test-token" },
                  },
                }),
              ),
          }),
        ),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            writes++;
            assert.strictEqual(
              request.url,
              "https://forgejo.local/api/v1/repos/maria/project/issues/42/comments",
            );
            if (status === 0)
              return Effect.fail(
                new HttpClientError.HttpClientError({
                  reason: new HttpClientError.TransportError({
                    request,
                    cause: new Error("offline"),
                  }),
                }),
              );
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(status < 300 ? null : "", {
                  status,
                  headers: { location: "https://other.local/" },
                }),
              ),
            );
          }),
        ),
        Effect.provide(
          TestSourceControlHost.layer({
            process: {
              run: (input) => {
                assert.strictEqual(
                  input.command,
                  "fj",
                  "a failed mutation must never switch accounts or CLI",
                );
                return Effect.succeed(processOutput(""));
              },
            },
          }),
        ),
      );
    }
  }),
);

it.effect("says why Forgejo refused in one line, and never shows a proxy's web page", () =>
  Effect.gen(function* () {
    const page = `<!DOCTYPE html><html><body>${"<p>Bad gateway</p>".repeat(5_000)}</body></html>`;
    const refused = '{"message":"head out of date\\n","url":"https://forgejo.local/api/swagger"}';
    for (const command of ["fj", "tea"] as const) {
      const detail = (status: number, body: string) =>
        ForgejoCli.make.pipe(
          Effect.flatMap((cli) =>
            cli.api({
              cwd: "/repo",
              repository: "https://forgejo.local/maria/project",
              path: "repos/maria/project/pulls/42",
            }),
          ),
          Effect.flip,
          Effect.map((error) => error.detail),
          Effect.provideService(
            FileSystem.FileSystem,
            FileSystem.makeNoop({
              exists: () => Effect.succeed(command === "fj"),
              readFileString: () =>
                Effect.succeed(
                  encodeJson({
                    hosts: { "forgejo.local": { type: "Application", token: "test-token" } },
                  }),
                ),
            }),
          ),
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body, { status }))),
            ),
          ),
          Effect.provide(
            TestSourceControlHost.layer({
              process: {
                run: (input) =>
                  Effect.succeed(
                    input.args[0] === "login"
                      ? processOutput(
                          encodeJson([
                            {
                              name: "work",
                              url: "https://forgejo.local",
                              user: "maria",
                              default: "true",
                            },
                          ]),
                        )
                      : processOutput(body, { stderr: `HTTP/1.1 ${status} Status\n` }),
                  ),
              },
            }),
          ),
        );
      assert.strictEqual(
        yield* detail(409, refused),
        "Forgejo API request failed (HTTP 409): head out of date",
      );
      assert.strictEqual(
        yield* detail(502, page),
        "Forgejo API request failed (HTTP 502). Try again.",
      );
    }
  }),
);

it.effect("shows a Forgejo diff that holds a file in another encoding, or is cut short", () => {
  const latin1 = Buffer.from(
    "diff --git a/gruss.txt b/gruss.txt\n--- a/gruss.txt\n+++ b/gruss.txt\n@@ -1 +1 @@\n-Hallo\n+Gr\u00fc\u00dfe\n",
    "latin1",
  );
  const answers: Record<string, Uint8Array> = {
    "/api/v1/repos/maria/project/pulls/1.diff": latin1,
    "/api/v1/repos/maria/project/pulls/2.diff": Buffer.concat([
      latin1,
      Buffer.alloc(9 * 1024 * 1024, "x"),
    ]),
    "/api/v1/repos/maria/project/pulls/3": latin1,
  };
  return Effect.gen(function* () {
    const cli = yield* ForgejoCli.make;
    const provider = yield* ForgejoPullRequestProvider.make.pipe(
      Effect.provideService(ForgejoCli.ForgejoCli, cli),
    );
    const input = { cwd: "/repo", repository: "maria/project", host: "forgejo.test" };
    const whole = yield* provider.getDiff({ ...input, number: 1 });
    assert.include(whole.patch, "-Hallo\n+Gr");
    assert.isFalse(whole.truncated);
    const cut = yield* provider.getDiff({ ...input, number: 2 });
    assert.include(cut.patch, "+++ b/gruss.txt");
    assert.isTrue(cut.truncated);
    // Anything that is not a diff still has to be readable text.
    const json = yield* cli
      .api({ ...input, path: "repos/maria/project/pulls/3" })
      .pipe(Effect.result);
    assert.strictEqual(json._tag, "Failure");
  }).pipe(
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(new Uint8Array(answers[new URL(request.url).pathname]!)),
          ),
        ),
      ),
    ),
    Effect.provideService(
      FileSystem.FileSystem,
      FileSystem.makeNoop({
        exists: () => Effect.succeed(true),
        readFileString: () =>
          Effect.succeed(
            encodeJson({ hosts: { "forgejo.test": { type: "Application", token: "test-token" } } }),
          ),
      }),
    ),
    Effect.provide(
      TestSourceControlHost.layer({
        process: {
          run: (input) =>
            Effect.succeed(
              processOutput(
                input.command === "git"
                  ? "origin\thttps://forgejo.test/maria/project.git (fetch)"
                  : "",
              ),
            ),
        },
      }),
    ),
  );
});

it.effect("follows a renamed repository with fj, but never off the server or its API", () =>
  Effect.gen(function* () {
    const asked = "https://forgejo.local/api/v1/repos/maria/old-name/issues/42/comments";
    const renamed = "https://forgejo.local/api/v1/repos/maria/new-name/issues/42/comments";
    for (const [location, urls, status] of [
      ["/api/v1/repos/maria/new-name/issues/42/comments", [asked, renamed]],
      ["/api/v1/repos/maria/new-name/issues/42/comments", [asked, renamed], 307],
      ["https://other.local/api/v1/repos/maria/new-name/issues/42/comments", [asked]],
      ["https://other.local/api/v1/repos/maria/new-name/issues/42/comments", [asked], 307],
      ["http://forgejo.local/api/v1/repos/maria/new-name/issues/42/comments", [asked]],
      ["https://user:pass@forgejo.local/api/v1/repos/maria/new-name", [asked]],
      ["/api/v1/../../maria/new-name", [asked]],
      ["http://[", [asked]],
    ] as const) {
      const sent: Array<{ url: string; method: string; body: unknown; token: unknown }> = [];
      yield* Effect.gen(function* () {
        const cli = yield* ForgejoCli.make;
        const result = yield* cli
          .api({
            cwd: "/repo",
            repository: "https://forgejo.local/maria/old-name",
            path: "repos/maria/old-name/issues/42/comments",
            method: "POST",
            body: { body: "typed by a person" },
          })
          .pipe(Effect.result);
        assert.strictEqual(result._tag, urls.length === 2 ? "Success" : "Failure", location);
        assert.deepStrictEqual(
          sent,
          urls.map((url) => ({
            url,
            method: "POST",
            body: { body: "typed by a person" },
            token: "token test-token",
          })),
        );
      }).pipe(
        Effect.provideService(
          FileSystem.FileSystem,
          FileSystem.makeNoop({
            exists: () => Effect.succeed(true),
            readFileString: () =>
              Effect.succeed(
                encodeJson({
                  hosts: { "forgejo.local": { type: "Application", token: "test-token" } },
                }),
              ),
          }),
        ),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            sent.push({
              url: request.url,
              method: request.method,
              body: requestJson(request),
              token: request.headers.authorization,
            });
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                request.url === asked
                  ? new Response(null, { status: status ?? 301, headers: { location } })
                  : new Response('{"id":1}', { status: 201 }),
              ),
            );
          }),
        ),
        Effect.provide(
          TestSourceControlHost.layer({
            process: { run: () => Effect.succeed(processOutput("")) },
          }),
        ),
      );
    }
  }),
);

it.effect(
  "discovers fj first and retains configured authentication failures instead of switching accounts",
  () =>
    Effect.gen(function* () {
      for (const scenario of ["authenticated", "revoked", "missing", "invalid-storage"] as const) {
        const commands: string[] = [];
        yield* Effect.gen(function* () {
          const spec = yield* ForgejoSourceControlProvider.makeDiscovery;
          assert.strictEqual(spec.type, "managed-cli");
          if (spec.type !== "managed-cli") return;
          const result = yield* spec.probe("/repo");
          assert.strictEqual(result.executable, scenario === "missing" ? "tea" : "fj");
          assert.strictEqual(
            result.auth.status,
            scenario === "revoked"
              ? "unauthenticated"
              : scenario === "invalid-storage"
                ? "unknown"
                : "authenticated",
          );
          if (scenario !== "revoked" && scenario !== "invalid-storage")
            assert.deepStrictEqual(result.auth.host, Option.some("forgejo.local:3000"));
          assert.deepStrictEqual(
            result.auth.account,
            scenario === "authenticated" || scenario === "missing"
              ? Option.some("maria")
              : Option.none(),
          );
          assert.strictEqual(
            commands.some((command) => command.startsWith("tea ")),
            scenario === "missing",
          );
          assert.include(commands, "fj version");
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(ForgejoCli.ForgejoCli)({
                getAccount: (input) => {
                  assert.strictEqual(scenario, "authenticated");
                  assert.deepStrictEqual(input, {
                    cwd: "/repo",
                    baseUrl: "http://forgejo.local:3000",
                  });
                  return Effect.succeed("maria");
                },
                listLogins: (input) => {
                  assert.strictEqual(
                    input.remoteUrl,
                    "http://forgejo.local:3000/maria/project.git",
                  );
                  if (scenario === "invalid-storage")
                    return Effect.fail(
                      new ForgejoCli.ForgejoCliError({
                        command: "fj",
                        cwd: input.cwd,
                        reason: "authentication",
                        detail: "fj authentication storage is invalid.",
                      }),
                    );
                  return Effect.succeed([
                    {
                      name: "forgejo.local:3000",
                      url: "http://forgejo.local:3000",
                      user: "",
                      default: "false",
                    },
                  ]);
                },
              }),
              TestSourceControlHost.layer({
                process: {
                  run: (input) => {
                    commands.push(`${input.command} ${input.args.join(" ")}`);
                    if (input.command === "git")
                      return Effect.succeed(
                        processOutput("http://forgejo.local:3000/maria/project.git\n"),
                      );
                    if (input.command === "fj") {
                      if (scenario === "missing")
                        return Effect.fail(
                          new VcsProcessSpawnError({
                            operation: input.operation,
                            command: input.command,
                            cwd: input.cwd,
                            cause: new Error("fj not found"),
                          }),
                        );
                      if (input.args[0] === "version")
                        return Effect.succeed(processOutput("fj 0.10.0"));
                      if (scenario === "invalid-storage") {
                        assert.deepStrictEqual(input.args, ["auth", "list"]);
                        return Effect.succeed(processOutput(""));
                      }
                      assert.deepStrictEqual(input.args, [
                        "--host",
                        "http://forgejo.local:3000",
                        "whoami",
                      ]);
                      return Effect.succeed(
                        processOutput("", {
                          exitCode: ChildProcessSpawner.ExitCode(scenario === "revoked" ? 1 : 0),
                        }),
                      );
                    }
                    assert.strictEqual(input.command, "tea");
                    return Effect.succeed(
                      input.args[0] === "--version"
                        ? processOutput("tea version 0.16.0")
                        : processOutput(
                            encodeJson([
                              {
                                name: "work",
                                url: "http://forgejo.local:3000",
                                user: "maria",
                                default: "true",
                                valid: "true",
                              },
                            ]),
                          ),
                    );
                  },
                },
              }),
            ),
          ),
        );
      }
    }),
);
