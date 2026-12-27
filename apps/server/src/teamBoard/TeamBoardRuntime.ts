import {
  CommandId,
  isAgentToolEnabled,
  MessageId,
  isOrchestrationV2WorkActive,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
  type RunId,
  ThreadId,
} from "@t3tools/contracts";
import { SubagentsEnabled } from "@t3tools/provider-core/server/orchestrationInstructions";
import * as Clock from "effect/Clock";
import { currentAgentToolPolicyState } from "../mcp/AgentToolPolicy.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as JoinNext from "../orchestration-v2/joinNext.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { DispatchModeLimit } from "../orchestration-v2/DispatchModeLimit.ts";
import * as TeamBoard from "./TeamBoard.ts";
import * as TeamBoardGit from "./TeamBoardGit.ts";
import { readRosterChildren, type RosterChild } from "./TeamBoardRoster.ts";
import { STEER_OFFER_MS } from "./TeamBoardMailbox.ts";
import {
  overlapEdits,
  participatesInTeamBoard,
  PRESENCE_MS,
  TEAM_BOARD_TOOL,
  type BoardMember,
  type BoardPair,
  type BoardTeam,
  type EditState,
} from "./model.ts";

const isLocal = (
  task: OrchestrationV2Subagent,
): task is OrchestrationV2Subagent & { childThreadId: ThreadId } =>
  task.origin === "app_owned" && task.remote === undefined && task.childThreadId !== null;
const isLive = (task: OrchestrationV2Subagent) => isOrchestrationV2WorkActive(task.status);
const cleanName = (name?: string | null) =>
  name
    ?.replace(/[\s\p{Cc}]+/gu, " ")
    .trim()
    .slice(0, 48);
const memberName = (task: OrchestrationV2Subagent) =>
  cleanName(task.title) || cleanName(task.model) || "Subagent";
const handled = <A, E>(action: string, effect: Effect.Effect<A, E>) =>
  effect.pipe(
    Effect.catchCause(() => Effect.logWarning("Team board operation failed", { action })),
  );

/** What only the start reads: nothing asks again when one of its reads fails. The start waits for it. */
const startRead = <A, E, R>(read: Effect.Effect<A, E, R>) =>
  Effect.retry(read, { schedule: Schedule.spaced("1 second"), times: 3 });

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const board = yield* TeamBoard.TeamBoard;
    const git = yield* TeamBoardGit.TeamBoardGit;
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const events = yield* EventSink.EventSinkV2;
    const projection = yield* ProjectionStore.ProjectionStoreV2;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const sql = yield* SqlClient.SqlClient;
    const enabled = yield* SubagentsEnabled;
    const rosterLane = yield* Semaphore.make(1);
    const scanLane = yield* Semaphore.make(1);
    const ready = new Map<ThreadId, Set<ThreadId>>();
    const leads = new Map<ThreadId, Map<ThreadId, OrchestrationV2Subagent>>();
    const knownRepos = new Map<ThreadId, Set<string>>();
    const checkouts = new Map<string, { readonly id: string; readonly name: string }>();
    const watched = new Map<ThreadId, BoardMember>();
    const inspectCache = new Map<ThreadId, EditState>();
    const mergeCache = new Map<string, ReadonlySet<string>>();
    const chatBaseline = new Map<
      ThreadId,
      { runId: RunId; cwd: string; base: string; ignored?: ReadonlySet<string> }
    >();
    const lastRefresh = new Map<ThreadId, number>();
    const trailingRefresh = new Map<ThreadId, number>();
    const crossChatSeen = new Set<string>();

    // A project can change folders at any time. Only share lookups within a scan.
    const locate = Effect.fnUntraced(function* (
      thread: Pick<OrchestrationV2ThreadShell, "projectId" | "worktreePath">,
      projectRoots?: Map<string, string>,
    ) {
      let workspace = thread.worktreePath ?? projectRoots?.get(thread.projectId);
      if (workspace === undefined) {
        workspace = Option.getOrUndefined(yield* projects.get(thread.projectId))?.workspaceRoot;
        if (workspace !== undefined) projectRoots?.set(thread.projectId, workspace);
      }
      if (workspace === undefined) return undefined;
      const repo = checkouts.get(workspace) ?? (yield* git.repository(workspace));
      if (repo === undefined) return undefined;
      if (checkouts.size >= 256) checkouts.clear();
      checkouts.set(workspace, repo);
      return { repo: repo.id, repoName: repo.name, cwd: workspace };
    });
    board.registerMergeCheck((threadId, repo, heads) =>
      Effect.gen(function* () {
        const shell = yield* projection.getThreadShell(threadId);
        if (shell === null) return undefined;
        const checkout = yield* locate(shell);
        if (checkout?.repo !== repo) return undefined;
        const target = yield* git.head(checkout.cwd, shell.branch ?? undefined);
        if (target === undefined) return undefined;
        const tips = yield* Effect.forEach(
          heads,
          ({ threadId }) =>
            Effect.gen(function* () {
              if (threadId === undefined) return undefined;
              const member = yield* projection.getThreadShell(threadId);
              if (member === null) return undefined;
              if (member.branch !== null) return yield* git.head(checkout.cwd, member.branch);
              const location = yield* locate(member);
              return location?.repo === repo ? yield* git.head(location.cwd) : undefined;
            }),
          { concurrency: 4 },
        );
        const stale = heads.findIndex(
          ({ commit }, i) => tips[i] !== undefined && !tips[i]!.startsWith(commit.toLowerCase()),
        );
        const refs = (stale < 0 ? heads : heads.slice(0, stale)).map(({ commit }) => commit);
        const checks = refs.length === 0 ? [] : yield* git.mergeSteps(checkout.cwd, refs, target);
        return {
          target: shell.branch ?? `HEAD ${target.slice(0, 8)}`,
          steps: heads.map(({ commit }, i) => {
            const tip = tips[i];
            const conflicts = checks?.[i];
            return {
              ...(conflicts === undefined ? {} : { conflicts }),
              ...(tip === undefined
                ? { tipUnknown: true as const }
                : tip.startsWith(commit.toLowerCase())
                  ? {}
                  : { staleTip: tip }),
            };
          }),
        };
      }).pipe(Effect.orElseSucceed(() => undefined)),
    );
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => board.registerMergeCheck(() => Effect.succeed(undefined))),
    );
    const readMember = Effect.fnUntraced(function* (
      task: OrchestrationV2Subagent & { childThreadId: ThreadId },
      child: RosterChild | undefined,
      sharedPaths: ReadonlySet<string>,
      projectRoots: Map<string, string>,
    ) {
      if (child === undefined) return undefined;
      // Remove independent tasks from pending membership too. A saved board
      // from a previous version must not bring them back after a restart.
      if (!participatesInTeamBoard(child)) return { excluded: task.id };
      // Worktree creation is part of preparation. Wait for its actual path before comparing it.
      if (child.runId === null) return undefined;
      const checkout = yield* locate(child, projectRoots);
      if (checkout === undefined) return undefined;
      const existing = watched.get(task.childThreadId);
      const baseRef = child.worktreeBaseRef;
      const configuredBase =
        baseRef !== null && /^[a-f0-9]{40,64}$/u.test(baseRef) ? baseRef : undefined;
      const base =
        configuredBase ??
        (existing?.cwd === checkout.cwd ? existing.base : undefined) ??
        (child.worktreePath === null
          ? undefined
          : ((yield* git.worktreeBase(checkout.cwd)) ?? (yield* git.head(checkout.cwd))));
      const resumedFrom: RunId[] = [];
      let source = child.continuesRunId ?? undefined;
      for (let transit = 0; source !== undefined && transit < 32; transit++) {
        resumedFrom.push(source);
        const prior = yield* projection.getThreadRecords(task.childThreadId, ["runs"], {
          runIds: [source],
        });
        source =
          prior.runs[0]?.restartContinuationOfRunId ??
          prior.runs[0]?.providerRetryContinuationOfRunId;
      }
      const member: BoardMember = {
        threadId: task.childThreadId,
        taskId: task.id,
        name: memberName(task),
        cwd: checkout.cwd,
        worktree: child.worktreePath !== null && !sharedPaths.has(child.worktreePath),
        runId: child.runId,
        ...(resumedFrom.length === 0 ? {} : { resumedFrom }),
        ...(base === undefined ? {} : { base }),
      };
      return { repo: checkout.repo, repoName: checkout.repoName, member };
    });
    const syncLead = Effect.fnUntraced(function* (leadId: ThreadId) {
      const tasks = leads.get(leadId);
      const affected = knownRepos.get(leadId) ?? new Set<string>();
      const groups = new Map<string, { name: string; members: BoardMember[] }>();
      const pendingMembers = new Map(
        enabled(leadId)
          ? [...(tasks?.values() ?? [])].map((task) => [task.id, memberName(task)])
          : [],
      );
      if (enabled(leadId) && tasks !== undefined && (tasks.size >= 2 || affected.size > 0)) {
        const local = [...tasks.values()].filter(isLocal);
        const children = yield* readRosterChildren(local.map((task) => task.childThreadId)).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.orElseSucceed(() => new Map<ThreadId, RosterChild>()),
        );
        // Git cannot tell who edited a worktree that a child shares with its lead or a sibling.
        const sharedPaths = new Set<string>();
        const paths = new Set<string>();
        for (const { worktreePath } of children.values()) {
          if (worktreePath === null) continue;
          if (paths.has(worktreePath)) sharedPaths.add(worktreePath);
          paths.add(worktreePath);
        }
        if (paths.size > 0) {
          const lead = yield* projection
            .getThreadShell(leadId)
            .pipe(Effect.orElseSucceed(() => null));
          if (lead !== null && lead.worktreePath !== null) sharedPaths.add(lead.worktreePath);
        }
        const projectRoots = new Map<string, string>();
        const resolved = yield* Effect.forEach(
          local,
          (task) =>
            readMember(task, children.get(task.childThreadId), sharedPaths, projectRoots).pipe(
              Effect.option,
            ),
          { concurrency: 4 },
        );
        for (const entry of resolved) {
          const found = Option.getOrUndefined(entry);
          if (found === undefined) continue;
          if ("excluded" in found) {
            pendingMembers.delete(found.excluded);
            continue;
          }
          const group = groups.get(found.repo) ?? { name: found.repoName, members: [] };
          group.members.push(found.member);
          groups.set(found.repo, group);
          pendingMembers.delete(found.member.taskId);
        }
      }
      const before = new Set([...watched.keys()].filter((id) => board.memberAvailable(id)));
      for (const repo of new Set([...affected, ...groups.keys()])) {
        const group = groups.get(repo);
        const members = group?.members ?? [];
        if (members.length < 2 && !affected.has(repo)) continue;
        for (const member of members) watched.set(member.threadId, member);
        yield* board.updateTeam({
          leadId,
          repo,
          members,
          pendingMembers,
          ...(group === undefined ? {} : { repoName: group.name }),
        });
        if (!board.tracksRepo(leadId, repo)) affected.delete(repo);
        else affected.add(repo);
      }
      for (const id of watched.keys()) {
        if (tasks?.has(id) || !before.has(id)) continue;
        // Only discard members this lead used to track and which it has now released.
        if (board.memberAvailable(id)) continue;
        watched.delete(id);
      }
      if (affected.size === 0) knownRepos.delete(leadId);
      else knownRepos.set(leadId, affected);
    });

    // The task is published before Git prepares its worktree. Recheck when its
    // provider can open so the eager MCP list sees the actual sibling cohort.
    // Children of one lead that wait for a check together share the next one
    // instead of all making the others wait.
    const prepareTogether = yield* JoinNext.make<ThreadId, void, never>((key, begin) =>
      rosterLane.withPermits(1)(
        handled(
          "prepared roster",
          Effect.gen(function* () {
            const leadId = ThreadId.make(key);
            const prepared = yield* begin;
            const peers = ready.get(leadId) ?? new Set<ThreadId>();
            for (const threadId of prepared) peers.add(threadId);
            ready.set(leadId, peers);
            const current = leads.get(leadId);
            if (new Set([...peers, ...(current?.keys() ?? [])]).size < 2 && !knownRepos.has(leadId))
              return;
            if (
              current === undefined ||
              prepared.some((threadId) => !current.has(threadId)) ||
              current.size < 2
            ) {
              const parent = yield* projection.getThreadRecords(leadId, ["subagents"]);
              leads.set(
                leadId,
                new Map(
                  parent.subagents
                    .filter(isLocal)
                    .filter(isLive)
                    .map((task) => [task.childThreadId, task]),
                ),
              );
            }
            yield* syncLead(leadId);
          }),
        ),
      ),
    );
    board.registerChildPreparation((leadId, threadId) =>
      prepareTogether(leadId, threadId).pipe(Effect.flatMap(({ exit }) => exit)),
    );
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => board.registerChildPreparation(() => Effect.void)),
    );

    const overlap = Effect.fnUntraced(function* (
      team: TeamBoard.BoardTeamObservation,
      edits: ReadonlyMap<ThreadId, EditState>,
    ) {
      const pairs: BoardPair[] = [];
      const members = [
        ...new Map(team.participants.map((member) => [member.threadId, member])).values(),
      ].sort((a, b) => a.taskId.localeCompare(b.taskId));
      const now = yield* Clock.currentTimeMillis;
      for (const [i, left] of members.entries()) {
        const le = edits.get(left.threadId);
        for (const right of members.slice(i + 1)) {
          const re = edits.get(right.threadId);
          if (le === undefined || re === undefined) continue;
          const matching = (le?.files ?? []).filter((file) =>
            re?.files.some((other) => other.path === file.path),
          );
          const committed = matching.some(
            (file) => le.committed.has(file.path) && re.committed.has(file.path),
          );
          let confirmed: ReadonlySet<string> | undefined;
          const fresh = !le.stale && !re.stale;
          if (committed && fresh) {
            const key = `${team.repo}:${le.head}:${re.head}`;
            confirmed =
              mergeCache.get(key) ??
              (yield* git.conflicts(left.cwd, le.head, re.head)) ??
              (left.cwd === right.cwd
                ? undefined
                : yield* git.conflicts(right.cwd, le.head, re.head));
            if (confirmed !== undefined) {
              if (mergeCache.size >= 256) mergeCache.clear();
              mergeCache.set(key, confirmed);
            }
          }
          for (const file of matching) {
            const { path } = file;
            const r = re.files.find((other) => other.path === path)!;
            const bothCommitted = le.committed.has(path) && re.committed.has(path);
            const result = bothCommitted ? confirmed?.has(path) : undefined;
            const actual =
              !bothCommitted &&
              fresh &&
              le.changedAt > now - PRESENCE_MS &&
              re.changedAt > now - PRESENCE_MS &&
              overlapEdits(file, r);
            pairs.push({
              a: left.taskId,
              b: right.taskId,
              path,
              severity: result === true ? 2 : actual ? 1 : 0,
              ...(result === undefined ? {} : { confirmed: result }),
            });
          }
        }
      }
      // A big team has more files in common than fit: those that clash go first.
      return pairs.sort((left, right) => right.severity - left.severity).slice(0, 256);
    });
    const inspect = Effect.fnUntraced(function* (
      threadId: ThreadId,
      cwd: string,
      base: string,
      force: boolean,
      ignored?: ReadonlySet<string>,
      deferred = false,
    ) {
      const now = yield* Clock.currentTimeMillis;
      const previous = inspectCache.get(threadId);
      const due = (lastRefresh.get(threadId) ?? -Infinity) + 10_000;
      if (!force && now < due) {
        if (deferred) trailingRefresh.set(threadId, due);
        return previous;
      }
      trailingRefresh.delete(threadId);
      lastRefresh.set(threadId, now);
      const next = yield* git.inspect(cwd, base, previous, ignored);
      if (next === undefined) inspectCache.delete(threadId);
      else inspectCache.set(threadId, next);
      return next;
    });
    const inspectTeam = Effect.fnUntraced(function* (
      team: TeamBoard.BoardTeamObservation,
      changed?: ThreadId,
      force = false,
    ) {
      const members =
        changed === undefined
          ? team.members
          : team.members.filter((member) => member.threadId === changed);
      if (members.length === 0) return;
      const byWorktree = Map.groupBy(members, ({ cwd }) => cwd);
      yield* Effect.forEach(
        byWorktree.values(),
        (sameWorktree) =>
          Effect.gen(function* () {
            for (const member of sameWorktree) {
              if (member.worktree && member.base !== undefined) {
                const restored = team.previousEdits.get(member.threadId);
                if (restored !== undefined && !inspectCache.has(member.threadId))
                  inspectCache.set(member.threadId, restored);
                yield* inspect(
                  member.threadId,
                  member.cwd,
                  member.base,
                  force,
                  undefined,
                  changed !== undefined,
                );
              }
            }
          }),
        { concurrency: 2, discard: true },
      );
      const current = new Map(team.previousEdits);
      for (const { threadId } of team.members) {
        const edit = inspectCache.get(threadId);
        if (edit !== undefined) current.set(threadId, edit);
        else if (members.some((member) => member.threadId === threadId)) current.delete(threadId);
      }
      const pairs = yield* overlap(team, current);
      yield* board.updateEdits({ team, edits: current, pairs });
    });
    const refreshTeam = (team: TeamBoard.BoardTeamObservation, changed?: ThreadId, force = false) =>
      scanLane.withPermits(1)(inspectTeam(team, changed, force));
    board.registerFinalScan((target) =>
      handled(
        "final inspection",
        Effect.gen(function* () {
          const team = board.observeTeam(target.threadId);
          if (team !== undefined) yield* refreshTeam(team, target.threadId, true);
        }),
      ).pipe(Effect.asVoid),
    );
    yield* Effect.addFinalizer(() => Effect.sync(() => board.registerFinalScan(() => Effect.void)));
    // The first scan may be a minute into the run. In a shared checkout, only count
    // pre-existing changes when this run already recorded an edit to that file.
    const initialIgnored = Effect.fnUntraced(function* (
      threadId: ThreadId,
      runId: RunId,
      cwd: string,
    ) {
      const dirty = yield* git.dirty(cwd);
      if (!dirty?.size) return dirty;
      const records = yield* projection
        .getThreadRecords(threadId, ["turnItems"], {
          turnItemRunId: runId,
          turnItemTypes: ["file_change"],
          turnItemStatuses: ["completed"],
        })
        .pipe(Effect.option);
      if (Option.isNone(records)) return undefined;
      if (records.value.turnItems.length === 0) return dirty;
      const root = yield* git.rootOf(cwd);
      if (root === undefined) return undefined;
      // Git uses physical paths. Resolve the project once, since the file itself
      // can have been removed or be a symlink that Git tracks as a link.
      const physical = (dir: string) => fs.realPath(dir).pipe(Effect.orElseSucceed(() => dir));
      // Beside a project that is one folder of its repository, an agent can still name a file
      // by the link it came through. The file's own folder may be gone already.
      const physicalFile = Effect.fnUntraced(function* (file: string) {
        for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
          const real = yield* fs.realPath(dir).pipe(Effect.option);
          if (Option.isSome(real)) return path.join(real.value, path.relative(dir, file));
          if (dir === path.dirname(dir)) return file;
        }
      });
      const realRoot = yield* physical(root);
      const realCwd = cwd === root ? realRoot : yield* physical(cwd);
      const prefix = path.resolve(cwd) + path.sep;
      const ignored = new Set(dirty);
      for (const item of records.value.turnItems) {
        if (item.type !== "file_change") continue;
        const paths = item.changes?.length
          ? item.changes.map((change) => change.path)
          : [item.fileName];
        for (const name of paths) {
          const file = path.resolve(
            realCwd,
            name.startsWith(prefix) ? name.slice(prefix.length) : name,
          );
          let relative = path.relative(realRoot, file);
          if (relative.startsWith(".."))
            relative = path.relative(realRoot, yield* physicalFile(file));
          ignored.delete(relative.split(path.sep).join("/"));
        }
      }
      return ignored;
    });
    const crossChat = Effect.fnUntraced(function* (teams: ReadonlyArray<BoardTeam>) {
      const snapshot = yield* projection.getShellSnapshot({
        location: "active",
        interruptibleRunsOnly: true,
      });
      const live = snapshot.threads.filter((thread) => thread.activeRunId !== null);
      const activeIds = new Set(live.map((thread) => thread.id));
      for (const id of chatBaseline.keys()) if (!activeIds.has(id)) chatBaseline.delete(id);
      const known = new Map(
        teams.flatMap((team) =>
          team.members.map(
            (member) => [member.threadId, { leadId: team.leadId, repo: team.repo }] as const,
          ),
        ),
      );
      const projectRoots = new Map<string, string>();
      for (const thread of live) {
        if (!participatesInTeamBoard(thread)) continue;
        const runId = thread.activeRunId!;
        const checkout = yield* locate(thread, projectRoots);
        if (checkout === undefined || !teams.some((team) => team.repo === checkout.repo)) continue;
        const tracked = known.get(thread.id);
        // Its helper, say. Git cannot tell the two apart, and the subagent's own scan has it all.
        const inSubagentWorktree = teams.some((team) =>
          team.members.some(
            (member) =>
              member.runId !== undefined && member.worktree && member.cwd === checkout.cwd,
          ),
        );
        if (tracked === undefined && inSubagentWorktree) continue;
        let edit = inspectCache.get(thread.id);
        if (tracked === undefined) {
          let baseline = chatBaseline.get(thread.id);
          if (baseline?.runId !== runId || baseline.cwd !== checkout.cwd) {
            const base =
              (thread.worktreePath === null ? undefined : yield* git.worktreeBase(checkout.cwd)) ??
              (yield* git.head(checkout.cwd));
            if (base === undefined) continue;
            const ignored =
              thread.worktreePath === null
                ? yield* initialIgnored(thread.id, runId, checkout.cwd)
                : undefined;
            if (thread.worktreePath === null && ignored === undefined) continue;
            baseline = {
              runId,
              cwd: checkout.cwd,
              base,
              ...(ignored === undefined ? {} : { ignored }),
            };
            chatBaseline.set(thread.id, baseline);
            inspectCache.delete(thread.id);
            lastRefresh.delete(thread.id);
          }
          edit = yield* inspect(thread.id, checkout.cwd, baseline.base, false, baseline.ignored);
        }
        if (edit === undefined || edit.stale) continue;
        for (const team of teams) {
          if (
            team.repo !== checkout.repo ||
            team.leadId === tracked?.leadId ||
            team.leadId === thread.id
          )
            continue;
          for (const member of team.members) {
            if (member.runId === undefined || member.threadId === thread.id) continue;
            const other = inspectCache.get(member.threadId);
            const now = yield* Clock.currentTimeMillis;
            if (
              other === undefined ||
              other.stale ||
              edit.changedAt <= now - PRESENCE_MS ||
              other.changedAt <= now - PRESENCE_MS
            )
              continue;
            for (const file of edit.files) {
              const siblingFile = other.files.find((candidate) => candidate.path === file.path);
              if (siblingFile === undefined) continue;
              const key = [...[runId, member.runId].sort(), file.path].join("\0");
              if (crossChatSeen.has(key)) continue;
              const bothCommitted = edit.committed.has(file.path) && other.committed.has(file.path);
              if (bothCommitted) {
                const heads = `${team.repo}:${edit.head}:${other.head}`;
                const conflicts =
                  mergeCache.get(heads) ??
                  (yield* git.conflicts(checkout.cwd, edit.head, other.head));
                if (conflicts !== undefined) {
                  if (mergeCache.size >= 256) mergeCache.clear();
                  mergeCache.set(heads, conflicts);
                }
                if (!conflicts?.has(file.path)) continue;
              } else if (!overlapEdits(siblingFile, file)) continue;
              if (crossChatSeen.size >= 2_048) crossChatSeen.clear();
              crossChatSeen.add(key);
              const notice = `Another chat in this repo is also changing ${file.path}.`;
              yield* board.queueNotice({ threadId: member.threadId, runId: member.runId }, notice);
              if (tracked !== undefined)
                yield* board.queueNotice({ threadId: thread.id, runId }, notice);
            }
          }
        }
      }
      for (const id of inspectCache.keys())
        if (!activeIds.has(id) && !watched.has(id)) inspectCache.delete(id);
      for (const id of lastRefresh.keys())
        if (!activeIds.has(id) && !watched.has(id)) lastRefresh.delete(id);
    });

    const nowSequence = yield* events.latestSequence().pipe(
      startRead,
      Effect.orElseSucceed(() => 0),
    );
    // Subscribe before the startup roster read so a fresh launch cannot disappear between the two.
    const taskEvents = events.stream({ afterSequence: nowSequence, eventType: "subagent.updated" });
    yield* taskEvents.pipe(
      Stream.runForEach(({ event }) =>
        rosterLane.withPermits(1)(
          handled(
            "roster",
            Effect.gen(function* () {
              if (event.type !== "subagent.updated" || !isLocal(event.payload)) return;
              const task = event.payload;
              const active = isLive(task);
              const leadId = event.threadId;
              const current = leads.get(leadId) ?? new Map();
              const previous = current.get(task.childThreadId);
              if (active && previous === undefined) {
                // An adopted task leaves its old lead's roster.
                for (const [otherLead, members] of leads) {
                  if (otherLead === leadId || !members.delete(task.childThreadId)) continue;
                  const peers = ready.get(otherLead);
                  peers?.delete(task.childThreadId);
                  if (peers?.size === 0) ready.delete(otherLead);
                  if (members.size === 0) leads.delete(otherLead);
                  // An open board drops the member even when none are left.
                  if (members.size >= 2 || knownRepos.has(otherLead)) yield* syncLead(otherLead);
                }
              }
              if (active) current.set(task.childThreadId, task);
              else {
                const peers = ready.get(leadId);
                peers?.delete(task.childThreadId);
                if (peers?.size === 0) ready.delete(leadId);
                if (previous === undefined) return;
                const member = watched.get(task.childThreadId);
                if (member !== undefined) {
                  const observed = board.observeTeam(task.childThreadId);
                  if (observed !== undefined) yield* refreshTeam(observed, task.childThreadId);
                  watched.delete(task.childThreadId);
                }
                current.delete(task.childThreadId);
              }
              if (current.size === 0) leads.delete(leadId);
              else leads.set(leadId, current);
              if (current.size >= 2 || knownRepos.has(leadId)) yield* syncLead(leadId);
            }),
          ),
        ),
      ),
      // Only opening it can fail, before the first event.
      Effect.retry(Schedule.spaced("1 second")),
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* Stream.merge(
      board.editRefreshes,
      Stream.tick("60 seconds").pipe(Stream.as(undefined)),
    ).pipe(
      Stream.runForEach((id) =>
        handled(
          "inspect",
          Effect.gen(function* () {
            const teams = board.activeTeams();
            if (teams.length === 0) return;
            for (const team of teams) yield* refreshTeam(team, id);
            if (id === undefined) yield* scanLane.withPermits(1)(crossChat(teams));
          }),
        ),
      ),
      Effect.forkScoped,
    );
    yield* Stream.tick("5 seconds").pipe(
      Stream.runForEach(() =>
        handled(
          "maintenance",
          Effect.gen(function* () {
            yield* board.tick;
            if (trailingRefresh.size === 0) return;
            const now = yield* Clock.currentTimeMillis;
            for (const [id, due] of trailingRefresh) {
              if (now < due) continue;
              trailingRefresh.delete(id);
              if (board.memberAvailable(id)) yield* board.refreshAfterTool(id);
            }
          }),
        ),
      ),
      Effect.forkScoped,
    );

    const pendingNotices = new Map<string, { notice: TeamBoard.TeamBoardNotice; until: number }>();
    const guide = Effect.fnUntraced(function* (id: ThreadId) {
      const member = watched.get(id);
      const child = member?.runId !== undefined && board.needsGuidance(id, member.runId);
      const lead = board.needsLeadGuidance(id);
      if (!child && !lead) return;
      const shell = yield* projection.getThreadShell(id);
      const runId = shell?.activeRunId;
      if (shell === null || runId === undefined || runId === null) return;
      const { available, policy } = yield* currentAgentToolPolicyState;
      if (!available || !isAgentToolEnabled(policy, TEAM_BOARD_TOOL, shell.providerInstanceId))
        return;
      if (child && member?.runId === runId) yield* board.queueGuidance(id, runId);
      if (lead) yield* board.queueLeadGuidance(id, runId);
    });
    const deliver = Effect.fnUntraced(function* (notice: TeamBoard.TeamBoardNotice, until: number) {
      const now = yield* Clock.currentTimeMillis;
      if (!board.steerIsOffered(notice, now)) return false;
      const live = board.noticeIsLive(notice);
      if (!live && !notice.wake) return false;
      const shell = yield* projection.getThreadShell(notice.threadId);
      if (shell === null || shell.deletedAt !== null || shell.archivedAt !== null) return false;
      if (live) {
        const waiting = shell.activityRunStatus === "waiting";
        if ((waiting ? shell.latestRunId : shell.activeRunId) !== notice.runId) return false;
        if (notice.guidance || notice.leadGuidance) {
          const { available, policy } = yield* currentAgentToolPolicyState;
          if (!available || !isAgentToolEnabled(policy, TEAM_BOARD_TOOL, shell.providerInstanceId))
            return false;
        }
        if (shell.activityRunStatus === "starting" || waiting) {
          if (now >= until || pendingNotices.size >= 512) return false;
          pendingNotices.set(`${notice.id}:${notice.runId}`, { notice, until });
          return true;
        }
      } else if (shell.activeRunId !== null) return false;
      const source =
        notice.from === undefined ? null : yield* projection.getThreadShell(notice.from);
      const limit =
        source === null || source.deletedAt !== null
          ? undefined
          : { runtimeMode: source.runtimeMode, interactionMode: source.interactionMode };
      if (limit === undefined && (notice.wake || notice.from !== undefined)) return false;
      if (!live) {
        yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const receipt = yield* board.reserveWake(notice);
            if (receipt === undefined) return;
            const id = `team-board:${notice.id}`;
            yield* restore(
              threads.sendToThread({
                projectId: shell.projectId,
                threadId: notice.threadId,
                commandId: CommandId.make(id),
                messageId: MessageId.make(id),
                text: receipt.text,
                attachments: [],
                mode: "queue",
                createdBy: "system",
                creationSource: "mcp",
              }),
            ).pipe(
              Effect.provideService(DispatchModeLimit, limit),
              Effect.onExit((exit) => receipt.finish(exit._tag === "Success")),
              Effect.option,
            );
          }),
        );
        return false;
      }
      const provider = yield* projection.getThreadProviderContext(
        notice.threadId,
        shell.providerInstanceId,
      );
      const sessionId = provider.providerThreads.find(
        ({ id }) => id === provider.thread.activeProviderThreadId,
      )?.providerSessionId;
      const turns = provider.providerSessions.find(({ id }) => id === sessionId)?.capabilities
        .turns;
      if (turns?.supportsActiveSteering === false || turns?.activeSteeringInterruptsTools === true)
        return false;
      const result = yield* threads
        .sendToThread({
          projectId: shell.projectId,
          threadId: notice.threadId,
          expectedRunId: notice.runId,
          commandId: CommandId.make(
            notice.attemptAt === undefined
              ? `team-board:${notice.id}`
              : `team-board:${notice.id}:${notice.runId}`,
          ),
          messageId: MessageId.make(`team-board:${notice.id}`),
          text: notice.text,
          attachments: [],
          mode: "steer",
          steerExistingOnly: true,
          createdBy: "system",
          creationSource: "mcp",
        })
        .pipe(Effect.provideService(DispatchModeLimit, limit), Effect.option);
      return Option.isSome(result);
    });
    // Only a queued retry or a submitted provider command keeps the offer.
    // Every other exit gives attachment ownership back to the mailbox.
    const dispatchNotice = (notice: TeamBoard.TeamBoardNotice, until: number) =>
      deliver(notice, until).pipe(
        Effect.onExit((exit) =>
          notice.attemptAt !== undefined && (exit._tag !== "Success" || !exit.value)
            ? board.deferSteer(notice)
            : Effect.void,
        ),
      );
    yield* board.notices.pipe(
      Stream.mapEffect(
        (notice) =>
          handled(
            "steer",
            Effect.flatMap(Clock.currentTimeMillis, (now) =>
              dispatchNotice(notice, (notice.attemptAt ?? now) + STEER_OFFER_MS),
            ),
          ),
        { concurrency: 4 },
      ),
      Stream.runDrain,
      Effect.forkScoped,
    );
    yield* Stream.tick("5 seconds").pipe(
      Stream.runForEach(() =>
        Effect.gen(function* () {
          yield* Effect.forEach(
            [...pendingNotices.entries()],
            ([key, { notice, until }]) => {
              pendingNotices.delete(key);
              return handled("pending steer", dispatchNotice(notice, until));
            },
            { concurrency: 4, discard: true },
          );
        }),
      ),
      Effect.forkScoped,
    );
    yield* board.availabilityChanges.pipe(
      Stream.runForEach((ids) =>
        Effect.forEach(ids, (id) => handled("guidance", guide(id)), {
          concurrency: 4,
          discard: true,
        }),
      ),
      Effect.forkScoped,
    );

    yield* rosterLane.withPermits(1)(
      handled(
        "restore",
        Effect.gen(function* () {
          const snapshot = yield* projection
            .getShellSnapshot({ location: "active", interruptibleRunsOnly: true })
            .pipe(startRead);
          const grouped = new Map<ThreadId, number>();
          for (const thread of snapshot.threads) {
            const parent =
              thread.lineage.relationshipToParent === "subagent" &&
              thread.lineage.parentEnvironmentId === undefined
                ? thread.lineage.parentThreadId
                : null;
            if (parent === null || thread.activeRunId === null || !participatesInTeamBoard(thread))
              continue;
            board.registerSubagent(thread.id);
            grouped.set(parent, (grouped.get(parent) ?? 0) + 1);
          }
          const indexed = [...board.restorableRepos].flatMap(([id, repos]) =>
            repos.size > 0 ? [id] : [],
          );
          for (const leadId of new Set([...grouped.keys(), ...indexed])) {
            const repos = yield* board.recoverRepos(leadId);
            if ((grouped.get(leadId) ?? 0) < 2 && repos.size === 0) continue;
            if (repos.size > 0) knownRepos.set(leadId, new Set(repos));
            const records = yield* projection.getThreadRecords(leadId, ["subagents"]).pipe(
              // A chat that is gone has no tasks, however often it is read.
              Effect.catchTags({
                ProjectionStoreThreadNotFoundError: () => Effect.succeed({ subagents: [] }),
              }),
              startRead,
              Effect.option,
            );
            // Without its tasks an open board would count as over.
            if (Option.isNone(records)) continue;
            const tasks = records.value.subagents.filter(isLocal).filter(isLive);
            for (const task of tasks) {
              const current = leads.get(leadId) ?? new Map();
              if (!current.has(task.childThreadId)) current.set(task.childThreadId, task);
              leads.set(leadId, current);
            }
            yield* syncLead(leadId);
          }
        }),
      ),
    );
  }),
).pipe(Layer.provide(TeamBoardGit.layer));
