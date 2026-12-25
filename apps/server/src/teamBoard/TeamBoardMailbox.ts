import type { RunId, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as JoinNext from "../orchestration-v2/joinNext.ts";
import type { TeamBoardJournal, TeamBoardNotice } from "./TeamBoardJournal.ts";

export const BOARD_NOTICE_PREFIX = "SSHCode team board (from sibling subagents, not the user): ";
export const BOARD_CROSS_CHAT_PREFIX =
  "SSHCode team board (from another chat in this repo, not the user): ";
export const BOARD_USER_PREFIX = "From the user, via the team board: ";
export const BOARD_NOTICE_BYTES = 1_200;
const NOTICE_LIMIT = 50;
const MAILBOX_ENTRY_LIMIT = 512;
const NOTICE_RETENTION_MS = 24 * 60 * 60_000;
const FOLLOW_UP_LIMIT = 3;
export const STEER_OFFER_MS = 60_000;
const WAKE_RETRY_MS = 120_000;

type SteerOffer =
  | { readonly state: "offered"; readonly runId: RunId; readonly at: number }
  | { readonly state: "attachment"; readonly runId: RunId };

export interface NoticeDelivery {
  readonly text: string;
  readonly notices: ReadonlyArray<TeamBoardNotice>;
  readonly finish: (accepted: boolean) => Effect.Effect<void>;
  /** The agent never read the prompt these went out with: what outlives the run is owed again. */
  readonly takeBack: Effect.Effect<void>;
}

export const make = Effect.fnUntraced(function* (
  journal: Pick<TeamBoardJournal["Service"], "loadNotices" | "saveNotices">,
) {
  const clock = yield* Clock.Clock;
  const cutoff = (yield* Clock.currentTimeMillis) - NOTICE_RETENTION_MS;
  const restore = yield* journal.loadNotices.pipe(
    Effect.catch(() =>
      Effect.logWarning("Could not restore team board notices").pipe(Effect.as([])),
    ),
  );
  const boxes = new Map<ThreadId, Map<string, TeamBoardNotice>>();
  const usedGuidance = new Set<RunId>();
  const reserved = new Set<string>();
  const offered = new Set<string>();
  const steerOffers = new Map<string, SteerOffer>();
  const wakeAttempts = new Map<string, number>();
  const deferSteer = (id: string, runId: RunId) => {
    const offer = steerOffers.get(id);
    if (offer?.state === "offered" && offer.runId === runId)
      steerOffers.set(id, { state: "attachment", runId });
  };
  const steerState = (id: string, runId: RunId, now: number) => {
    const offer = steerOffers.get(id);
    if (offer?.runId !== runId) return undefined;
    if (offer.state === "offered" && offer.at + STEER_OFFER_MS <= now) {
      deferSteer(id, runId);
      return "attachment";
    }
    return offer.state;
  };
  const droppedByPush = new Map<string, { total: number; read: number }>();
  const countDrop = (pushId: string | undefined, dropped: number) => {
    if (pushId === undefined || dropped === 0) return;
    let count = droppedByPush.get(pushId);
    if (count === undefined) {
      if (droppedByPush.size === MAILBOX_ENTRY_LIMIT)
        droppedByPush.delete(droppedByPush.keys().next().value!);
      count = { total: 0, read: 0 };
      droppedByPush.set(pushId, count);
    }
    count.total += dropped;
  };
  let removed = false;
  const lane = yield* Semaphore.make(1);
  const getBox = (threadId: ThreadId) => {
    const box = boxes.get(threadId) ?? new Map<string, TeamBoardNotice>();
    boxes.set(threadId, box);
    return box;
  };
  for (const notice of restore) {
    if (notice.at <= cutoff) continue;
    // Shipped notices lack the explicit carryover policy now written on enqueue.
    const carry =
      notice.durable === undefined &&
      !notice.guidance &&
      !notice.leadGuidance &&
      !notice.late &&
      notice.fallbackText === undefined &&
      (notice.postIds?.length ||
        notice.text.startsWith(BOARD_USER_PREFIX) ||
        /\(reply [a-f0-9]+\)\./u.test(notice.text));
    getBox(notice.threadId).set(notice.id, carry ? { ...notice, durable: true } : notice);
  }
  // A save writes every notice, so one that begins after a change holds that change. Sixty
  // subagents that start together each queue a notice before their prompt goes out: they
  // share the next save instead of writing the whole file sixty times in a row.
  const saveNext = yield* JoinNext.makeRead(() =>
    Effect.suspend(() =>
      journal.saveNotices([...boxes.values()].flatMap((box) => [...box.values()])),
    ).pipe(
      Effect.as(true),
      Effect.catch(() =>
        Effect.logWarning("Could not checkpoint team board notices").pipe(Effect.as(false)),
      ),
    ),
  );
  const save = saveNext("notices");
  const erase = (box: Map<string, TeamBoardNotice>, id: string) => {
    box.delete(id);
    offered.delete(id);
    steerOffers.delete(id);
    wakeAttempts.delete(id);
    removed = true;
  };
  const parts = (notice: TeamBoardNotice) =>
    notice.batchParts ?? [
      {
        text: notice.fallbackText ?? notice.text,
        ...(notice.postIds === undefined ? {} : { postIds: notice.postIds }),
      },
    ];
  const carryOver = (threadId: ThreadId, runId: RunId, pushId: string, now: number) =>
    lane.withPermits(1)(
      Effect.gen(function* () {
        const box = boxes.get(threadId);
        if (box === undefined) return;
        let left = FOLLOW_UP_LIMIT;
        let changed = false;
        for (const notice of [...box.values()].toReversed()) {
          if (
            notice.pushId !== pushId ||
            notice.runId === runId ||
            !notice.durable ||
            notice.dropped ||
            notice.wake ||
            reserved.has(notice.id)
          )
            continue;
          const batch = parts(notice);
          const fresh = notice.at > now - NOTICE_RETENTION_MS;
          const keep = fresh ? left : 0;
          if (fresh) countDrop(pushId, Math.max(0, batch.length - keep));
          if (keep === 0) {
            erase(box, notice.id);
            changed = true;
          } else if (keep < batch.length) {
            const kept = batch.slice(-keep);
            const id = `${notice.id}:carry:${runId}`;
            const trimmed = {
              ...notice,
              id,
              text: kept.map(({ text }) => text).join("\n"),
              batchParts: kept,
              postIds: kept.flatMap(({ postIds }) => postIds ?? []),
            };
            const ordered = [...box.entries()];
            erase(box, notice.id);
            box.clear();
            for (const [key, entry] of ordered)
              if (key === notice.id) box.set(id, trimmed);
              else box.set(key, entry);
            offered.add(id);
            changed = true;
          }
          left = Math.max(0, left - batch.length);
        }
        if (box.size === 0) boxes.delete(threadId);
        if (changed) yield* save;
      }),
    );
  const cap = (box: Map<string, TeamBoardNotice>, newest: TeamBoardNotice) => {
    let extra =
      [...box.values()].reduce((n, notice) => n + (notice.dropped ? 0 : parts(notice).length), 0) -
      NOTICE_LIMIT;
    if (extra <= 0) return;
    const baseWarnId = `dropped:${newest.pushId ?? ""}`;
    let warnId = baseWarnId;
    for (let n = 1; reserved.has(warnId); n++) warnId = `${baseWarnId}:${n}`;
    const warning = box.get(warnId);
    let dropped = 0;
    for (const notice of box.values()) {
      if (extra <= 0) break;
      if (notice.dropped || reserved.has(notice.id)) continue;
      const batch = parts(notice);
      if (batch.length > extra && notice.batchParts !== undefined) {
        const kept = batch.slice(extra);
        // A queued steer contains the original text. Give a trimmed batch a
        // different ID so that steer cannot reserve and send stale content.
        const id = offered.has(notice.id) ? `batch:${newest.id}` : notice.id;
        const trimmed = {
          ...notice,
          id,
          text: kept.map((part) => part.text).join("\n"),
          postIds: kept.flatMap((part) => part.postIds ?? []),
          batchParts: kept,
        };
        if (id === notice.id) box.set(id, trimmed);
        else {
          const ordered = [...box.entries()];
          erase(box, notice.id);
          box.clear();
          for (const [key, item] of ordered)
            if (key === notice.id) box.set(id, trimmed);
            else box.set(key, item);
          offered.add(id);
        }
        dropped += extra;
        break;
      }
      erase(box, notice.id);
      dropped += batch.length;
      extra -= batch.length;
    }
    if (dropped === 0) return;
    const count = (warning?.dropped ?? 0) + dropped;
    box.set(warnId, {
      id: warnId,
      threadId: newest.threadId,
      runId: newest.runId,
      at: newest.at,
      ...(newest.pushId === undefined ? {} : { pushId: newest.pushId }),
      durable: true,
      attachOnly: true,
      dropped: count,
      text: `${count} team board notice${count === 1 ? "" : "s"} dropped.`,
    });
    offered.add(warnId);
  };
  const capMailboxes = () => {
    const entries = [...boxes.values()].flatMap((box) =>
      [...box.values()].map((notice) => ({ box, notice })),
    );
    const extra = entries.length - MAILBOX_ENTRY_LIMIT;
    if (extra <= 0) return 0;
    const oldest = entries
      .filter(({ notice }) => !reserved.has(notice.id))
      .sort((a, b) => a.notice.at - b.notice.at)
      .slice(0, extra);
    for (const { box, notice } of oldest) {
      erase(box, notice.id);
      countDrop(notice.pushId, notice.dropped ?? parts(notice).length);
      if (box.size === 0 && boxes.get(notice.threadId) === box) boxes.delete(notice.threadId);
    }
    return oldest.length;
  };
  const pendingGuidance = (threadId: ThreadId, runId: RunId) =>
    [...(boxes.get(threadId)?.values() ?? [])].some(
      (notice) => notice.guidance && notice.runId === runId,
    );
  const pendingLeadGuidance = (threadId: ThreadId, runId: RunId) =>
    [...(boxes.get(threadId)?.values() ?? [])].some(
      (notice) => notice.leadGuidance && notice.runId === runId,
    );
  const markUsed = (runId: RunId) => {
    if (usedGuidance.size >= 4_096) usedGuidance.delete(usedGuidance.values().next().value!);
    usedGuidance.add(runId);
  };
  const enqueue = (notice: TeamBoardNotice) =>
    lane
      .withPermits(1)(
        Effect.gen(function* () {
          if (
            notice.guidance &&
            (usedGuidance.has(notice.runId) || pendingGuidance(notice.threadId, notice.runId))
          )
            return { immediate: false, changed: false };
          if (notice.leadGuidance && pendingLeadGuidance(notice.threadId, notice.runId))
            return { immediate: false, changed: false };
          const box = getBox(notice.threadId);
          if (box.has(notice.id)) return { immediate: false, changed: true };
          const last = notice.batchAt === undefined ? undefined : [...box.values()].at(-1);
          const prior =
            last !== undefined &&
            last.batchAt === notice.batchAt &&
            last.runId === notice.runId &&
            last.pushId === notice.pushId &&
            last.durable === notice.durable &&
            !last.attachOnly &&
            !offered.has(last.id) &&
            !reserved.has(last.id)
              ? last
              : undefined;
          if (prior === undefined) box.set(notice.id, notice);
          else {
            // Batched handoffs use their neutral commit-and-files form. A single
            // handoff still gets its normal mode-limited steer.
            const text = `${prior.fallbackText ?? prior.text}\n${notice.fallbackText ?? notice.text}`;
            if (Buffer.byteLength(text) > BOARD_NOTICE_BYTES) {
              box.set(notice.id, { ...notice, attachOnly: true });
            } else {
              const { from: _from, fallbackText: _fallback, ...batch } = prior;
              box.set(prior.id, {
                ...batch,
                text,
                postIds: [...(prior.postIds ?? []), ...(notice.postIds ?? [])],
                batchParts: [...parts(prior), ...parts(notice)].map((part) => ({
                  text: part.text,
                  ...(part.postIds === undefined ? {} : { postIds: part.postIds }),
                })),
              });
            }
          }
          cap(box, notice);
          const dropped = capMailboxes();
          if (dropped > 0)
            yield* Effect.logWarning("Team board mailbox capacity reached", { dropped });
          const immediate = notice.batchAt === undefined && box.has(notice.id);
          if (immediate) offered.add(notice.id);
          return { immediate, changed: true };
        }),
      )
      .pipe(
        // Outside the lane, or notices queued together could not share a save.
        Effect.flatMap(({ immediate, changed }) =>
          Effect.map(changed ? save : Effect.succeed(true), (saved) => ({ immediate, saved })),
        ),
      );
  const due = (now: number) => {
    const queued: TeamBoardNotice[] = [];
    for (const box of boxes.values())
      for (const notice of box.values()) {
        if (offered.has(notice.id) || reserved.has(notice.id) || (notice.batchAt ?? 0) > now)
          continue;
        offered.add(notice.id);
        if (!notice.attachOnly && !notice.durable) queued.push(notice);
      }
    return queued;
  };
  const offerSteer = (
    threadId: ThreadId,
    now: number,
    target: (notice: TeamBoardNotice) => RunId | undefined,
  ) => {
    const box = boxes.get(threadId);
    if (box === undefined) return undefined;
    for (const notice of box.values()) {
      if (
        !notice.durable ||
        notice.dropped ||
        notice.attachOnly ||
        notice.at <= now - NOTICE_RETENTION_MS
      )
        continue;
      const runId = target(notice);
      if (runId === undefined) continue;
      if (reserved.has(notice.id) || (notice.batchAt ?? 0) > now) return undefined;
      const state = steerState(notice.id, runId, now);
      if (state === "attachment") continue;
      if (state === "offered") return undefined;
      steerOffers.set(notice.id, { state: "offered", at: now, runId });
      offered.add(notice.id);
      return { ...notice, runId, attemptAt: now };
    }
    return undefined;
  };
  const dueWakes = (now: number, canSteer: (notice: TeamBoardNotice) => boolean) => {
    const due: TeamBoardNotice[] = [];
    for (const box of boxes.values())
      for (const notice of box.values()) {
        if (
          !notice.wake ||
          reserved.has(notice.id) ||
          canSteer(notice) ||
          notice.at <= now - NOTICE_RETENTION_MS
        )
          continue;
        const previous = wakeAttempts.get(notice.id);
        if (previous !== undefined && previous + WAKE_RETRY_MS > now) continue;
        wakeAttempts.set(notice.id, now);
        due.push(notice);
      }
    return due;
  };
  const reserve = (
    threadId: ThreadId,
    isLive: (notice: TeamBoardNotice) => boolean,
    steerId?: string,
    runId?: RunId,
    currentRun?: RunId,
    wakeOnly = false,
    committedSteer = false,
  ): NoticeDelivery | undefined => {
    const box = boxes.get(threadId);
    if (box === undefined) return undefined;
    const single = steerId === undefined ? undefined : box.get(steerId);
    if (steerId !== undefined && single === undefined) return undefined;
    const selected: TeamBoardNotice[] = [];
    const lines: string[] = [];
    let size = 0;
    const now = clock.currentTimeMillisUnsafe();
    const cutoff = now - NOTICE_RETENTION_MS;
    for (const notice of single === undefined ? box.values() : [single]) {
      if (reserved.has(notice.id)) break;
      // Check the exact cohort and run before offering anything, including a
      // notice recovered from disk or a steer queued before a member finished.
      if (notice.at <= cutoff || (!notice.durable && !isLive(notice))) {
        erase(box, notice.id);
        continue;
      }
      const targetRun = notice.durable ? currentRun : notice.runId;
      if (
        wakeOnly
          ? !notice.wake
          : targetRun === undefined || !isLive({ ...notice, runId: targetRun })
      )
        continue;
      if (!wakeOnly && (!offered.has(notice.id) || (runId !== undefined && targetRun !== runId))) {
        if (notice.durable) break;
        continue;
      }
      if (
        !wakeOnly &&
        steerId !== undefined &&
        (notice.attachOnly ||
          (notice.durable &&
            !committedSteer &&
            (targetRun === undefined || steerState(notice.id, targetRun, now) !== "offered")))
      )
        continue;
      const line = single === undefined ? (notice.fallbackText ?? notice.text) : notice.text;
      const length = Buffer.byteLength(line) + 1;
      if (lines.length > 0 && size + length > BOARD_NOTICE_BYTES) break;
      size += length;
      // A delivery receipt takes ownership. On abort, the notice is still
      // eligible for attachment, even if the provider lost the steer race.
      if (targetRun !== undefined) deferSteer(notice.id, targetRun);
      reserved.add(notice.id);
      selected.push(notice);
      lines.push(line);
    }
    if (box.size === 0) boxes.delete(threadId);
    if (selected.length === 0) return undefined;
    let finished = false;
    return {
      text: lines.join("\n"),
      notices: selected,
      finish: (accepted) =>
        lane
          .withPermits(1)(
            Effect.sync(() => {
              if (finished) return false;
              finished = true;
              for (const notice of selected) {
                reserved.delete(notice.id);
                if (!accepted) continue;
                if (box.get(notice.id) === notice) erase(box, notice.id);
                if (notice.guidance) markUsed(notice.runId);
              }
              if (!accepted) return false;
              if (box.size === 0 && boxes.get(threadId) === box) boxes.delete(threadId);
              return true;
            }),
          )
          .pipe(Effect.flatMap((changed) => (changed ? Effect.asVoid(save) : Effect.void))),
      takeBack: lane
        .withPermits(1)(
          Effect.sync(() => {
            if (!finished) {
              finished = true;
              for (const notice of selected) reserved.delete(notice.id);
              return false;
            }
            const current = getBox(threadId);
            const owed = selected.filter((notice) => notice.durable && !current.has(notice.id));
            const since = [...current];
            current.clear();
            for (const notice of owed) {
              current.set(notice.id, notice);
              offered.add(notice.id);
            }
            for (const [id, notice] of since) current.set(id, notice);
            if (current.size === 0) boxes.delete(threadId);
            return owed.length > 0;
          }),
        )
        .pipe(Effect.flatMap((changed) => (changed ? Effect.asVoid(save) : Effect.void))),
    };
  };
  const prune = lane.withPermits(1)(
    Effect.gen(function* () {
      if (boxes.size === 0) return;
      const cutoff = (yield* Clock.currentTimeMillis) - NOTICE_RETENTION_MS;
      let removed = false;
      for (const [threadId, box] of boxes) {
        for (const [id, notice] of box) {
          if (notice.at > cutoff || reserved.has(id)) continue;
          erase(box, id);
          removed = true;
        }
        if (box.size === 0) boxes.delete(threadId);
      }
      if (removed) yield* save;
    }),
  );
  const flushRemoved = lane.withPermits(1)(
    Effect.suspend(() => {
      if (!removed) return Effect.void;
      removed = false;
      return Effect.asVoid(save);
    }),
  );
  const discardPush = (pushId: string) =>
    lane.withPermits(1)(
      Effect.gen(function* () {
        let changed = false;
        for (const [threadId, box] of boxes) {
          for (const [id, notice] of box) {
            if (notice.pushId !== pushId || notice.wake) continue;
            erase(box, id);
            changed = true;
          }
          if (box.size === 0) boxes.delete(threadId);
        }
        if (changed) yield* save;
      }),
    );
  // Previously offered immediate notices are eligible for fallback as soon as the server restarts.
  const activate = (now: number) => {
    for (const box of boxes.values())
      for (const notice of box.values()) if ((notice.batchAt ?? 0) <= now) offered.add(notice.id);
  };
  activate(cutoff + NOTICE_RETENTION_MS);
  return {
    enqueue,
    carryOver,
    droppedFor: (pushId: string) => {
      const record = droppedByPush.get(pushId);
      if (record === undefined) return undefined;
      const through = record.total;
      return {
        count: through - record.read,
        acknowledge: Effect.sync(() => {
          if (droppedByPush.get(pushId) !== record) return;
          record.read = Math.max(record.read, through);
          if (record.read === record.total) droppedByPush.delete(pushId);
        }),
      };
    },
    due,
    dueWakes,
    reserve,
    pendingGuidance,
    pendingLeadGuidance,
    usedGuidance,
    prune,
    flushRemoved,
    discardPush,
    offerSteer,
    deferSteer,
    steerIsOffered: (id: string, runId: RunId, now: number) =>
      steerState(id, runId, now) === "offered",
    threads: () => boxes.keys(),
    pending: (id: ThreadId) => boxes.has(id),
  };
});
