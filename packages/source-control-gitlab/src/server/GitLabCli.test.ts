import { assert, it, afterEach, expect, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ChildProcessSpawner } from "effect/process";

import { VcsProcessExitError } from "@t3tools/contracts";

import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as GitLabCli from "./GitLabCli.ts";

const mockedRun = vi.fn<SourceControlHost.SourceControlHost["Service"]["process"]["run"]>();
const layer = it.layer(
  GitLabCli.layer.pipe(
    Layer.provide(TestSourceControlHost.layer({ process: { run: mockedRun } })),
    Layer.provide(
      Layer.succeed(HostProcess.Environment, { GITLAB_HOST: "https://git.example.test:8443/" }),
    ),
  ),
);

function processOutput(stdout: string): SourceControlHost.SourceControlProcessOutput {
  return {
    exitCode: ChildProcessSpawner.ExitCode(0),
    stdout,
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
  };
}

afterEach(() => {
  mockedRun.mockReset();
});

layer("GitLabCli.layer", (it) => {
  it.effect("uses the saved glab login instead of the default credentials on another host", () =>
    Effect.gen(function* () {
      const cli = yield* GitLabCli.GitLabCli;
      for (const [host, expected] of [
        ["git.example.test:8443", undefined],
        ["git.example.test", { GITLAB_TOKEN: "", GITLAB_ACCESS_TOKEN: "", OAUTH_TOKEN: "" }],
      ] as const) {
        mockedRun.mockReturnValueOnce(Effect.succeed(processOutput("{}")));
        yield* cli.execute({
          cwd: "/repo",
          callerNamedHost: host,
          args: ["api", "--hostname", host, "projects/example"],
        });
        expect(mockedRun.mock.lastCall?.[0].env).toEqual(expected);
      }
    }),
  );

  it.effect("parses merge request view output", () =>
    Effect.gen(function* () {
      mockedRun.mockReturnValueOnce(
        Effect.succeed(
          processOutput(
            JSON.stringify({
              iid: 42,
              title: "Add MR thread creation",
              web_url: "https://gitlab.com/pingdotgg/t3code/-/merge_requests/42",
              target_branch: "main",
              source_branch: "feature/mr-threads",
              state: "closed",
              closed_at: "2026-08-23T10:00:00Z",
              source_project_id: 101,
              target_project_id: 100,
              source_project: {
                path_with_namespace: "octocat/t3code",
              },
            }),
          ),
        ),
      );

      const result = yield* Effect.gen(function* () {
        const glab = yield* GitLabCli.GitLabCli;
        return yield* glab.getMergeRequest({
          cwd: "/repo",
          reference: "42",
        });
      });

      assert.deepStrictEqual(result, {
        number: 42,
        title: "Add MR thread creation",
        url: "https://gitlab.com/pingdotgg/t3code/-/merge_requests/42",
        baseRefName: "main",
        headRefName: "feature/mr-threads",
        state: "closed",
        closedAt: "2026-08-23T10:00:00Z",
        mergedAt: null,
        isCrossRepository: true,
        headRepositoryNameWithOwner: "octocat/t3code",
        headRepositoryOwnerLogin: "octocat",
      });
      expect(mockedRun).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "glab",
          cwd: "/repo",
          args: ["mr", "view", "42", "--output", "json"],
        }),
      );
    }),
  );

  it.effect("skips invalid entries when parsing MR lists", () =>
    Effect.gen(function* () {
      mockedRun.mockReturnValueOnce(
        Effect.succeed(
          processOutput(
            JSON.stringify([
              {
                iid: 0,
                title: "invalid",
                web_url: "https://gitlab.com/pingdotgg/t3code/-/merge_requests/0",
                target_branch: "main",
                source_branch: "feature/invalid",
              },
              {
                iid: 43,
                title: "  Valid MR  ",
                web_url: " https://gitlab.com/pingdotgg/t3code/-/merge_requests/43 ",
                target_branch: " main\u00a0 ",
                source_branch: " feature/mr-list\u00a0 ",
                state: "merged",
                merged_at: "2026-08-23T11:00:00Z",
              },
            ]),
          ),
        ),
      );

      const result = yield* Effect.gen(function* () {
        const glab = yield* GitLabCli.GitLabCli;
        return yield* glab.listMergeRequests({
          cwd: "/repo",
          headSelector: "fork:feature/mr-list\u00a0",
          state: "all",
        });
      });

      assert.deepStrictEqual(result, [
        {
          number: 43,
          title: "Valid MR",
          url: "https://gitlab.com/pingdotgg/t3code/-/merge_requests/43",
          baseRefName: "main\u00a0",
          headRefName: "feature/mr-list\u00a0",
          state: "merged",
          closedAt: null,
          mergedAt: "2026-08-23T11:00:00Z",
        },
      ]);
      expect(mockedRun).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "glab",
          cwd: "/repo",
          args: [
            "mr",
            "list",
            "--source-branch",
            "feature/mr-list\u00a0",
            "--all",
            "--per-page",
            "20",
            "--output",
            "json",
          ],
        }),
      );
    }),
  );

  it.effect("names the fork of a merge request, which GitLab gives by id alone, once", () =>
    Effect.gen(function* () {
      const row = (iid: number, sourceProjectId: number | null) => ({
        iid,
        title: `MR ${iid}`,
        web_url: `https://gitlab.com/pingdotgg/t3code/-/merge_requests/${iid}`,
        source_branch: "feature/x",
        target_branch: "main",
        state: "opened",
        source_project_id: sourceProjectId,
        target_project_id: 100,
      });
      mockedRun.mockImplementation((input) => {
        const last = input.args[1] ?? "";
        if (last === "list") {
          return Effect.succeed(
            processOutput(
              JSON.stringify([row(1, 100), row(2, 101), row(3, 101), row(4, 102), row(5, null)]),
            ),
          );
        }
        if (last === "view") return Effect.succeed(processOutput(JSON.stringify(row(2, 101))));
        if (last === "projects/101") {
          return Effect.succeed(
            processOutput('{"id":101,"path":"t3code","path_with_namespace":"octo/team/t3code"}'),
          );
        }
        return Effect.fail(
          new VcsProcessExitError({
            operation: "GitLabCli.execute",
            command: "glab",
            cwd: input.cwd,
            exitCode: 1,
            detail: "404 Project Not Found",
            failureKind: "not-found",
          }),
        );
      });

      const glab = yield* GitLabCli.GitLabCli;
      const list = glab.listMergeRequests({
        cwd: "/forks",
        headSelector: "feature/x",
        state: "all",
      });
      const identity = (item: GitLabCli.GitLabMergeRequestSummary) => [
        item.number,
        item.isCrossRepository,
        item.headRepositoryNameWithOwner,
        item.headRepositoryOwnerLogin,
      ];
      const expected = [
        [1, false, undefined, undefined],
        [2, true, "octo/team/t3code", "octo"],
        [3, true, "octo/team/t3code", "octo"],
        // A private fork and a deleted one stay unnamed, and are still no branch of this project.
        [4, true, undefined, undefined],
        [5, true, undefined, undefined],
      ];
      assert.deepStrictEqual((yield* list).map(identity), expected);
      assert.deepStrictEqual((yield* list).map(identity), expected);
      assert.deepStrictEqual(
        identity(yield* glab.getMergeRequest({ cwd: "/forks", reference: "2" })),
        expected[1],
      );
      const projectReads = mockedRun.mock.calls.filter(([call]) => call.args[0] === "api");
      assert.deepStrictEqual(projectReads.map(([call]) => call.args[1]).sort(), [
        "projects/101",
        "projects/102",
      ]);
    }),
  );

  it.effect("reads repository clone URLs", () =>
    Effect.gen(function* () {
      mockedRun.mockReturnValueOnce(
        Effect.succeed(
          processOutput(
            JSON.stringify({
              path_with_namespace: "octocat/t3code",
              web_url: "https://gitlab.com/octocat/t3code",
              http_url_to_repo: "https://gitlab.com/octocat/t3code.git",
              ssh_url_to_repo: "git@gitlab.com:octocat/t3code.git",
            }),
          ),
        ),
      );

      const result = yield* Effect.gen(function* () {
        const glab = yield* GitLabCli.GitLabCli;
        return yield* glab.getRepositoryCloneUrls({
          cwd: "/repo",
          repository: "octocat/t3code",
        });
      });

      assert.deepStrictEqual(result, {
        nameWithOwner: "octocat/t3code",
        url: "https://gitlab.com/octocat/t3code",
        sshUrl: "git@gitlab.com:octocat/t3code.git",
      });
    }),
  );

  /** Two projects as GitLab serves them; the second is a fork that carries its own name. */
  const answerProjects = () =>
    mockedRun.mockImplementation((input) => {
      const path = input.args.find((arg) => arg.startsWith("projects/")) ?? "";
      if (input.args.includes("POST"))
        return Effect.succeed(
          processOutput(
            JSON.stringify({
              iid: 31,
              title: "Provider MR",
              web_url: "https://gitlab.com/acme/web/-/merge_requests/31",
              source_branch: "feature/provider",
              target_branch: "main",
            }),
          ),
        );
      const project = {
        "projects/:fullpath": { id: 3, path: "web" },
        "projects/acme%2Fweb": { id: 3, path: "web" },
        "projects/mona%2Fweb": { id: 7, path: "web" },
        "projects/mona%2Fweb-fork": { id: 8, path: "web-fork" },
      }[path];
      return project === undefined
        ? Effect.fail(
            new VcsProcessExitError({
              operation: input.operation,
              command: input.command,
              cwd: input.cwd,
              exitCode: 1,
              failureKind: "not-found",
              detail: "404",
            }),
          )
        : Effect.succeed(processOutput(JSON.stringify(project)));
    });

  /** The project the merge request was opened in, and the fields sent with it. */
  const createdWith = () => {
    const args = mockedRun.mock.calls
      .map(([input]) => input.args)
      .find((it) => it.includes("POST"));
    return {
      path: args?.find((arg) => arg.startsWith("projects/")),
      fields: args?.filter((arg) => arg.includes("=")),
    };
  };

  it.effect.each([
    ["another remote", { headSelector: "mona:feature/provider" }, 7],
    [
      "another remote whose project has its own name",
      {
        headSelector: "mona:feature/provider",
        source: { refName: "feature/provider", owner: "mona", repository: "mona/web-fork" },
      },
      8,
    ],
    [
      "its own clone",
      {
        headSelector: "feature/provider",
        source: { refName: "feature/provider", owner: "mona", repository: "mona/web-fork" },
      },
      8,
    ],
  ] as const)("opens a merge request from a fork in %s", ([, head, forkId]) =>
    Effect.gen(function* () {
      answerProjects();
      const glab = yield* GitLabCli.GitLabCli;
      const created = yield* glab.createMergeRequest({
        cwd: "/repo",
        baseBranch: "main",
        title: "Provider MR",
        bodyFile: "/tmp/t3-mr-body.md",
        ...head,
      });

      // GitLab opens it in the project that has the branch, and is told where it goes.
      assert.deepStrictEqual(createdWith(), {
        path: `projects/${forkId}/merge_requests`,
        fields: [
          "source_branch=feature/provider",
          "target_branch=main",
          "target_project_id=3",
          "title=Provider MR",
          "description=@/tmp/t3-mr-body.md",
        ],
      });
      assert.deepStrictEqual(created, {
        number: 31,
        url: "https://gitlab.com/acme/web/-/merge_requests/31",
      });
    }),
  );

  it.effect.each([
    ["the same project", "acme/web"],
    // The remote of a server installed below a path names that path too.
    ["a project the API spells another way", "gitlab/acme/web"],
  ] as const)("opens a merge request within %s", ([, repository]) =>
    Effect.gen(function* () {
      answerProjects();
      const glab = yield* GitLabCli.GitLabCli;
      yield* glab.createMergeRequest({
        cwd: "/repo",
        baseBranch: "main",
        headSelector: "feature/provider",
        source: { refName: "feature/provider", repository },
        title: "Provider MR",
        bodyFile: "/tmp/t3-mr-body.md",
      });
      const { path, fields } = createdWith();
      assert.strictEqual(path, "projects/3/merge_requests");
      assert.isFalse(fields?.some((field) => field.startsWith("target_project_id")));
    }),
  );

  it.effect("does not open a fork's merge request elsewhere when the fork cannot be read", () =>
    Effect.gen(function* () {
      answerProjects();
      const glab = yield* GitLabCli.GitLabCli;
      const result = yield* glab
        .createMergeRequest({
          cwd: "/repo",
          baseBranch: "main",
          headSelector: "gone:feature/provider",
          title: "Provider MR",
          bodyFile: "/tmp/t3-mr-body.md",
        })
        .pipe(Effect.result);
      assert.strictEqual(result._tag, "Failure");
      assert.isUndefined(createdWith().path);
    }),
  );

  it.effect("creates repositories under an explicit namespace", () =>
    Effect.gen(function* () {
      mockedRun

        .mockReturnValueOnce(Effect.succeed(processOutput(JSON.stringify({ id: 1234 }))))
        .mockReturnValueOnce(
          Effect.succeed(
            processOutput(
              JSON.stringify({
                path_with_namespace: "octocat/t3code",
                web_url: "https://gitlab.com/octocat/t3code",
                http_url_to_repo: "https://gitlab.com/octocat/t3code.git",
                ssh_url_to_repo: "git@gitlab.com:octocat/t3code.git",
              }),
            ),
          ),
        );

      const glab = yield* GitLabCli.GitLabCli;
      const result = yield* glab.createRepository({
        cwd: "/repo",
        repository: "octocat/t3code",
        visibility: "public",
      });

      assert.deepStrictEqual(result, {
        nameWithOwner: "octocat/t3code",
        url: "https://gitlab.com/octocat/t3code",
        sshUrl: "git@gitlab.com:octocat/t3code.git",
      });
      expect(mockedRun).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          command: "glab",
          cwd: "/repo",
          args: ["api", "namespaces/octocat"],
        }),
      );
      expect(mockedRun).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          command: "glab",
          cwd: "/repo",
          args: [
            "api",
            "--method",
            "POST",
            "projects",
            "--raw-field",
            "path=t3code",
            "--raw-field",
            "name=t3code",
            "--raw-field",
            "visibility=public",
            "--raw-field",
            "namespace_id=1234",
          ],
        }),
      );
    }),
  );

  it.effect("does not pass unsupported force flags when checking out merge requests", () =>
    Effect.gen(function* () {
      mockedRun.mockReturnValueOnce(Effect.succeed(processOutput("")));

      const glab = yield* GitLabCli.GitLabCli;
      yield* glab.checkoutMergeRequest({
        cwd: "/repo",
        reference: "42",
        force: true,
      });

      expect(mockedRun).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "glab",
          cwd: "/repo",
          args: ["mr", "checkout", "42"],
        }),
      );
    }),
  );

  it.effect("surfaces a friendly error when the merge request is not found", () =>
    Effect.gen(function* () {
      const cause = new VcsProcessExitError({
        operation: "GitLabCli.execute",
        command: "glab",
        cwd: "/repo",
        exitCode: 1,
        detail: "GET 404 merge request not found",
        failureKind: "not-found",
      });
      mockedRun.mockReturnValueOnce(Effect.fail(cause));

      const error = yield* Effect.gen(function* () {
        const glab = yield* GitLabCli.GitLabCli;
        return yield* glab.getMergeRequest({
          cwd: "/repo",
          reference: "4888",
        });
      }).pipe(Effect.flip);

      assert.equal(error.message.includes("Merge request 4888 was not found"), true);
      assert.strictEqual(error._tag, "GitLabMergeRequestNotFoundError");
      assert.strictEqual(error.command, "glab");
      assert.strictEqual(error.cwd, "/repo");
      assert.strictEqual(error.cause, cause);
      assert.equal(error.message.includes(cause.detail), false);
    }),
  );

  it.effect("keeps non-merge-request not-found failures generic", () =>
    Effect.gen(function* () {
      const cause = new VcsProcessExitError({
        operation: "GitLabCli.execute",
        command: "glab",
        cwd: "/repo",
        exitCode: 1,
        detail: "GET 404 project not found",
        failureKind: "not-found",
      });
      mockedRun.mockReturnValueOnce(Effect.fail(cause));

      const error = yield* Effect.gen(function* () {
        const glab = yield* GitLabCli.GitLabCli;
        return yield* glab.getRepositoryCloneUrls({
          cwd: "/repo",
          repository: "missing/project",
        });
      }).pipe(Effect.flip);

      assert.strictEqual(error._tag, "GitLabCliCommandError");
      assert.strictEqual(error.cause, cause);
    }),
  );

  it.effect("preserves rate-limit failures as a distinct error", () =>
    Effect.gen(function* () {
      const cause = new VcsProcessExitError({
        operation: "GitLabCli.execute",
        command: "glab",
        cwd: "/repo",
        exitCode: 1,
        detail: "API rate limit exceeded.",
        failureKind: "rate-limited",
      });
      mockedRun.mockReturnValueOnce(Effect.fail(cause));

      const glab = yield* GitLabCli.GitLabCli;
      const error = yield* glab
        .execute({ cwd: "/repo", args: ["api", "projects"] })
        .pipe(Effect.flip);

      assert.strictEqual(error._tag, "GitLabCliRateLimitError");
      assert.strictEqual(error.cause, cause);
    }),
  );
});
