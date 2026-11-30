import { expect, it } from "@effect/vitest";
import { RunId, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import type { TeamBoardNotice } from "./TeamBoardJournal.ts";
import * as Mailbox from "./TeamBoardMailbox.ts";

it.effect.each([47748, 357343, 802191])(
  "preserves mailbox delivery through 1,200 interleavings, seed %i",
  (seed) =>
    Effect.gen(function* () {
      let random = seed;
      const choose = (limit: number) => {
        random ^= random << 13;
        random ^= random >>> 17;
        random ^= random << 5;
        return (random >>> 0) % limit;
      };
      const readers = ["east", "west"].map((pushId) => ({
        pushId,
        threadId: ThreadId.make(`reader-${pushId}`),
        runId: RunId.make(`run-${pushId}-0`),
        status: "running",
        sent: 0,
        delivered: new Set<string>(),
        dropped: 0,
      }));
      let saved: ReadonlyArray<TeamBoardNotice> = [];
      const open = Mailbox.make({
        loadNotices: Effect.sync(() => saved),
        saveNotices: (current) =>
          Effect.sync(() => {
            saved = current;
          }),
      });
      let mailbox = yield* open;
      type Reader = (typeof readers)[number];
      const live = (reader: Reader) => (notice: TeamBoardNotice) =>
        notice.threadId === reader.threadId &&
        notice.pushId === reader.pushId &&
        notice.runId === reader.runId;
      const pending: Array<{ reader: Reader; delivery: Mailbox.NoticeDelivery }> = [];
      const offers = new Map<Reader, string>();
      let step = -1;
      const location = () => `seed ${seed}, event ${step}`;
      const post = Effect.fnUntraced(function* (reader: Reader) {
        const id = `${reader.pushId}-${reader.sent++}`;
        yield* mailbox.enqueue({
          id,
          at: yield* Clock.currentTimeMillis,
          threadId: reader.threadId,
          pushId: reader.pushId,
          runId: reader.runId,
          durable: true,
          text: id,
        });
      });
      const finish = Effect.fnUntraced(function* (
        reader: Reader,
        delivery: Mailbox.NoticeDelivery,
        accepted: boolean,
      ) {
        if (accepted) {
          for (const notice of delivery.notices) {
            expect(notice.pushId, location()).toBe(reader.pushId);
            expect(notice.threadId, location()).toBe(reader.threadId);
            if (notice.dropped !== undefined) reader.dropped += notice.dropped;
            else {
              expect(reader.delivered.has(notice.id), location()).toBe(false);
              reader.delivered.add(notice.id);
            }
          }
        }
        yield* delivery.finish(accepted);
      });
      const tallyOverflow = Effect.fnUntraced(function* () {
        for (const reader of readers) {
          const drops = mailbox.droppedFor(reader.pushId);
          if (drops === undefined) continue;
          reader.dropped += drops.count;
          yield* drops.acknowledge;
        }
      });

      // Fill each reader's capacity before allowing a drain. Later operations
      // exercise the carryover cap and race real attachment and steer receipts.
      for (const reader of readers) for (let i = 0; i < 56; i++) yield* post(reader);
      for (step = 0; step < 1_200; step++) {
        const reader = readers[choose(readers.length)]!;
        const now = yield* Clock.currentTimeMillis;
        switch (choose(16)) {
          case 0:
          case 1:
          case 2:
          case 3:
          case 4:
          case 5:
            yield* post(reader);
            break;
          case 6: {
            const offer = mailbox.offerSteer(reader.threadId, now, (note) =>
              note.pushId === reader.pushId ? reader.runId : undefined,
            );
            if (offer !== undefined) offers.set(reader, offer.id);
            break;
          }
          case 7:
          case 8: {
            const native = choose(2) === 0 && reader.status === "running";
            const id = offers.get(reader);
            if (native && id === undefined) break;
            const delivery = mailbox.reserve(
              reader.threadId,
              live(reader),
              native ? id : undefined,
              reader.runId,
              reader.runId,
            );
            if (delivery !== undefined) pending.push({ reader, delivery });
            break;
          }
          case 9:
          case 10: {
            const [held] = pending.splice(choose(Math.max(1, pending.length)), 1);
            if (held !== undefined) {
              const accepted = choose(2) === 0;
              yield* finish(held.reader, held.delivery, accepted);
              if (choose(8) === 0) yield* held.delivery.finish(!accepted);
              yield* mailbox.carryOver(
                held.reader.threadId,
                held.reader.runId,
                held.reader.pushId,
                now,
              );
            }
            break;
          }
          case 11: {
            // A rejected dispatch or a sender disappearing before dispatch.
            const id = offers.get(reader);
            if (id !== undefined) mailbox.deferSteer(id, reader.runId);
            break;
          }
          case 12:
            reader.status = ["starting", "waiting", "running"][choose(3)]!;
            if (reader.status !== "running") yield* TestClock.adjust("61 seconds");
            break;
          case 13:
            reader.runId = RunId.make(`run-${reader.pushId}-${step + 1}`);
            reader.status = "running";
            offers.delete(reader);
            yield* mailbox.carryOver(reader.threadId, reader.runId, reader.pushId, now);
            break;
          case 14:
            yield* tallyOverflow();
            pending.length = 0;
            offers.clear();
            mailbox = yield* open;
            for (const recovered of readers)
              yield* mailbox.carryOver(recovered.threadId, recovered.runId, recovered.pushId, now);
            break;
          case 15: {
            const other = readers.find((candidate) => candidate !== reader)!;
            expect(
              mailbox.reserve(reader.threadId, live(other), undefined, other.runId, other.runId),
              location(),
            ).toBeUndefined();
            break;
          }
        }
      }
      for (const { reader, delivery } of pending) yield* finish(reader, delivery, false);
      for (const reader of readers) {
        const now = yield* Clock.currentTimeMillis;
        yield* mailbox.carryOver(reader.threadId, reader.runId, reader.pushId, now);
        mailbox.due(now);
        for (let i = 0; i <= reader.sent; i++) {
          const delivery = mailbox.reserve(
            reader.threadId,
            live(reader),
            undefined,
            reader.runId,
            reader.runId,
          );
          if (delivery === undefined) break;
          yield* finish(reader, delivery, true);
        }
        expect(mailbox.pending(reader.threadId), location()).toBe(false);

        // Give an unclaimed offer the full waiting window, then prove a
        // younger offer can take the lane in the same run.
        yield* post(reader);
        const older = mailbox.offerSteer(reader.threadId, now, () => reader.runId);
        expect(older, location()).toBeDefined();
        yield* TestClock.adjust("61 seconds");
        yield* post(reader);
        const later = mailbox.offerSteer(
          reader.threadId,
          yield* Clock.currentTimeMillis,
          () => reader.runId,
        );
        expect(later?.id, location()).not.toBe(older?.id);
        expect(later, location()).toBeDefined();
        const delivery = mailbox.reserve(
          reader.threadId,
          live(reader),
          undefined,
          reader.runId,
          reader.runId,
        )!;
        yield* finish(reader, delivery, true);
      }
      yield* tallyOverflow();
      for (const reader of readers) {
        expect(reader.dropped, location()).toBeGreaterThan(0);
        expect(reader.delivered.size + reader.dropped, location()).toBe(reader.sent);
      }
    }),
);
