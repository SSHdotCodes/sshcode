// @vitest-environment jsdom
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId, type ScopedProjectRef } from "@t3tools/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const known = vi.hoisted(() => ({ projects: new Set<string>() }));
vi.mock("../state/entities", () => ({
  readProject: (ref: ScopedProjectRef) =>
    known.projects.has(`${ref.environmentId}:${ref.projectId}`) ? {} : null,
}));

import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { settleRemovedProjectDrafts } from "./settleRemovedProjectDrafts";

const mac = EnvironmentId.make("mac");
const tower = EnvironmentId.make("tower");
const checkout = (environmentId: EnvironmentId, id: string) => ({
  environmentId,
  id: ProjectId.make(id),
});
const onMac = checkout(mac, "app");
const onMacToo = checkout(mac, "app-copy");
const onTower = checkout(tower, "app");
const draftId = DraftId.make("draft");
const store = () => useComposerDraftStore.getState();

const settle = (removed: ReadonlyArray<typeof onMac>, checkouts: ReadonlyArray<typeof onMac>) => {
  for (const gone of removed) known.projects.delete(`${gone.environmentId}:${gone.id}`);
  settleRemovedProjectDrafts({ removed, checkouts, threadRefsOf: () => [] });
};

describe("settleRemovedProjectDrafts", () => {
  beforeEach(() => {
    known.projects = new Set([onMac, onMacToo, onTower].map((c) => `${c.environmentId}:${c.id}`));
    useComposerDraftStore.setState({
      draftsByThreadKey: {},
      draftThreadsByThreadKey: {},
      logicalProjectDraftThreadKeyByLogicalProjectKey: {},
    });
    store().setLogicalProjectDraftThreadId("repo", scopeProjectRef(mac, onMac.id), draftId, {
      threadId: ThreadId.make("new-chat"),
    });
    store().setPrompt(draftId, "half a thought");
  });

  it("moves an unsent new chat to the computer that still has the project", () => {
    settle([onMac], [onMac, onTower]);

    expect(store().getDraftSession(draftId)).toMatchObject({
      environmentId: tower,
      projectId: onTower.id,
      environmentSelection: "manual",
    });
    expect(store().draftsByThreadKey[draftId]?.prompt).toBe("half a thought");
    expect(store().getDraftThreadByLogicalProjectKey("repo")?.draftId).toBe(draftId);
  });

  it("prefers another checkout on the same computer", () => {
    settle([onMac], [onMac, onTower, onMacToo]);
    expect(store().getDraftSession(draftId)).toMatchObject(scopeProjectRef(mac, onMacToo.id));
  });

  it("lets it go with the last checkout, or when the others are gone by now", () => {
    settle([onMac, onTower], [onMac, onTower]);
    expect(store().getDraftSession(draftId)).toBeNull();
    expect(store().draftsByThreadKey[draftId]).toBeUndefined();

    store().setLogicalProjectDraftThreadId("repo", scopeProjectRef(mac, onMacToo.id), draftId, {
      threadId: ThreadId.make("new-chat"),
    });
    // Another window removed Tower's while this one was at work.
    settle([onMacToo], [onMacToo, onTower]);
    expect(store().getDraftSession(draftId)).toBeNull();
  });
});
