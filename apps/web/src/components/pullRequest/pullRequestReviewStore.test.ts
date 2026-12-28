import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { ProjectId } from "@t3tools/contracts";

import { createMemoryStorage } from "~/lib/storage";
import {
  type PendingReviewComment,
  pullRequestReviewKey,
  usePullRequestReviewStore,
} from "./pullRequestReviewStore";

function comment(id: string, body = id): PendingReviewComment {
  return { id, body, path: "src/app.ts", position: { kind: "added", newLine: 1 } };
}

describe("pull request review drafts", () => {
  beforeEach(() => {
    usePullRequestReviewStore.setState({ drafts: {}, summaries: {} });
  });

  it("removes only the line comments included in a submitted snapshot", () => {
    const store = usePullRequestReviewStore.getState();
    store.addComment("review-a", comment("submitted"));
    const submittedIds =
      usePullRequestReviewStore.getState().drafts["review-a"]?.map((entry) => entry.id) ?? [];

    usePullRequestReviewStore.getState().addComment("review-a", comment("added-in-flight"));
    usePullRequestReviewStore.getState().removeComments("review-a", submittedIds);

    expect(usePullRequestReviewStore.getState().drafts["review-a"]).toEqual([
      comment("added-in-flight"),
    ]);
  });

  it("keeps summary bodies isolated by review key", () => {
    const store = usePullRequestReviewStore.getState();
    store.setSummary("review-a", "Summary A");
    store.setSummary("review-b", "Summary B");
    store.clearSummary("review-a", "Summary A");

    expect(usePullRequestReviewStore.getState().summaries).toEqual({
      "review-b": "Summary B",
    });
  });

  it("keeps drafts on different hosts separate when a thread reviews the same repository and number", () => {
    const reference = {
      projectId: ProjectId.make("project-a"),
      repository: "owner/repo",
      number: 7,
    };
    const publicKey = pullRequestReviewKey({ ...reference, host: "github.com" });
    const enterpriseKey = pullRequestReviewKey({ ...reference, host: "github.example.com" });
    const store = usePullRequestReviewStore.getState();
    store.addComment(publicKey, comment("public"));
    store.setSummary(publicKey, "Public review");

    expect(usePullRequestReviewStore.getState().drafts[enterpriseKey]).toBeUndefined();
    expect(usePullRequestReviewStore.getState().summaries[enterpriseKey]).toBeUndefined();

    store.addComment(enterpriseKey, comment("enterprise"));
    store.setSummary(enterpriseKey, "Enterprise review");
    store.clear(enterpriseKey);
    store.clearSummary(enterpriseKey, "Enterprise review");

    expect(usePullRequestReviewStore.getState().drafts[publicKey]).toEqual([comment("public")]);
    expect(usePullRequestReviewStore.getState().summaries[publicKey]).toBe("Public review");
  });

  it("does not clear a summary revised while submission is in flight", () => {
    const store = usePullRequestReviewStore.getState();
    store.setSummary("review-a", "Submitted body");
    usePullRequestReviewStore.getState().setSummary("review-a", "Revised body");
    usePullRequestReviewStore.getState().clearSummary("review-a", "Submitted body");

    expect(usePullRequestReviewStore.getState().summaries["review-a"]).toBe("Revised body");
  });

  it("is still there after a restart, with ids no new comment can take", async () => {
    vi.stubGlobal("window", new EventTarget());
    vi.stubGlobal("localStorage", createMemoryStorage());
    const openWindow = () => {
      vi.resetModules();
      return import("./pullRequestReviewStore");
    };
    try {
      const before = await openWindow();
      const written = comment(before.nextPendingReviewCommentId(), "Name this after what it does.");
      before.usePullRequestReviewStore.getState().addComment("review-a", written);
      before.usePullRequestReviewStore.getState().setSummary("review-a", "Two small things.");
      before.usePullRequestReviewStore.getState().setSummary("review-b", "Emptied again");
      before.usePullRequestReviewStore.getState().setSummary("review-b", "");
      window.dispatchEvent(new Event("t3code:flush-pending-storage"));

      const after = await openWindow();
      expect(after.usePullRequestReviewStore.getState()).toMatchObject({
        drafts: { "review-a": [written] },
        summaries: { "review-a": "Two small things." },
      });
      expect(after.usePullRequestReviewStore.getState().summaries).not.toHaveProperty("review-b");
      expect(after.nextPendingReviewCommentId()).not.toBe(written.id);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});

it.each(["before", "after"])(
  "combines edits to one review when another window saves %s the storage notice",
  async (order) => {
    vi.stubGlobal("localStorage", createMemoryStorage());
    const open = async () => {
      const target = new EventTarget();
      vi.stubGlobal("window", target);
      vi.resetModules();
      const { usePullRequestReviewStore: store } = await import("./pullRequestReviewStore");
      return {
        flush: () => target.dispatchEvent(new Event("t3code:flush-pending-storage")),
        read: () => store.persist.rehydrate(),
        state: store.getState,
      };
    };
    try {
      const first = await open();
      first.state().addComment("review", comment("sent"));
      first.state().setSummary("review", "Old summary");
      first.flush();
      const second = await open();
      first.state().addComment("review", comment("first"));
      first.state().setSummary("review", "New summary");
      second.state().addComment("review", comment("second"));
      second.state().removeComments("review", ["sent"]);
      second.state().clearSummary("review", "Old summary");
      first.flush();
      if (order === "after") await second.read();
      second.flush();
      await first.read();
      await second.read();
      for (const view of [first, second, await open()]) {
        expect(view.state().drafts.review).toEqual([comment("first"), comment("second")]);
        expect(view.state().summaries.review).toBe("New summary");
      }
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  },
);
