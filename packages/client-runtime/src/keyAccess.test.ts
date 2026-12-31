import {
  EnvironmentId,
  spokenKeyName,
  ThreadId,
  type ApiKeyMetadata,
  type ProjectKeyAccess,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { accessDetails, activeKeyApprovals, approvalHost } from "./keyAccess.ts";

const chat = { device: "Mac" as const, id: ThreadId.make("chat"), title: "Router" };
const access: ProjectKeyAccess = {
  chat,
  repo: { root: "/work/app", name: "app" },
  keys: [
    {
      id: "key",
      name: "SIDE_ROUTER_KEY",
      variable: "OPENROUTER_API_KEY",
      savedAs: "SIDE_ROUTER_KEY",
      title: "OpenRouter",
      endpoint: "https://openrouter.ai",
      once: false,
    },
  ],
};

it("offers access for the chat or the repo, never for one command", () => {
  const forChat = accessDetails(access, "chat");
  expect(forChat.confirm).toBe("Allow for this chat");
  expect(forChat.rows[0]?.detail).toBe("SIDE_ROUTER_KEY · https://openrouter.ai");
  expect(accessDetails(access, "repo").confirm).toBe("Allow for this repo");
  const { repo: _, ...noRepo } = access;
  expect(accessDetails(noRepo, "repo").confirm).toBe("Allow for this chat");
});

it("shows a repo's folder without a computer's name where there is only one computer", () => {
  expect(accessDetails(access, "repo").paths).toEqual(["Mac · /work/app"]);
  expect(accessDetails(access, "repo", true).paths).toEqual(["/work/app"]);
  expect(accessDetails(access, "repo", true).notice).toBeUndefined();
  const marked = accessDetails(access, "repo", true, true);
  expect(marked.paths).toEqual(["/work/app"]);
  expect(marked.notice).toContain("Commands in this chat can also get the key itself");
});

it("asks for one key by its name, and says when commands get the key itself", () => {
  const parallel = {
    id: "parallel",
    name: "PARALLEL_API_KEY",
    variable: "PARALLEL_API_KEY",
    savedAs: "PARALLEL_API_KEY",
    title: spokenKeyName("PARALLEL_API_KEY"),
    endpoint: null,
    once: false,
  };
  const card = accessDetails({ ...access, keys: [parallel] }, "chat");
  expect(card.heading).toBe("Use your Parallel key in this chat?");
  expect(card.notice).toContain("each command gets the key itself");
  expect(accessDetails(access, "chat").notice).toBeUndefined();
  expect(accessDetails(access, "repo").heading).toBe("Use your OpenRouter key in this repo?");
  const both = accessDetails({ ...access, keys: [...access.keys, parallel] }, "chat");
  expect(both.heading).toBe("Allow key access?");
  expect(card.summary).toContain("can use it until");
  expect(accessDetails(access, "repo").summary).toContain("can use it until");
  expect(both.summary).toContain("can use them until");
  expect(both.notice).toContain("each command gets the key itself");
  const modal = { ...parallel, title: "Modal", partnerId: "id" };
  expect(accessDetails({ ...access, keys: [modal] }, "chat").notice).toContain("Modal reads");
  expect(["SEARCH_TOKEN", "MY_DATA_API_KEY", "API_KEY", "AUTH_TOKEN"].map(spokenKeyName)).toEqual([
    "Search",
    "My Data",
    "API_KEY",
    "AUTH_TOKEN",
  ]);
});

it("lists an approval of a key that is no default, so it can be revoked", () => {
  const key: ApiKeyMetadata = {
    id: "key",
    name: "SIDE_ROUTER_KEY",
    label: "Side key",
    scope: "all",
    threadId: null,
    createdAt: 1,
    expiresAt: null,
    projectPermissions: [
      {
        id: "00000000-0000-4000-8000-000000000001",
        chat,
        at: 1,
        provider: "OPENROUTER_API_KEY",
        endpoint: "https://openrouter.ai",
      },
    ],
  };
  expect(activeKeyApprovals([key], 2)).toEqual([
    expect.objectContaining({ title: "Router", scope: "Chat", keys: "SIDE_ROUTER_KEY" }),
  ]);
  const [permission] = key.projectPermissions!;
  const untitled = { ...permission!, chat: { ...chat, title: "New thread" } };
  expect(activeKeyApprovals([{ ...key, projectPermissions: [untitled] }], 2)[0]?.title).toBe(
    "New chat",
  );
});

it("says on the access card and in the list when commands of the chat get the key itself", () => {
  // The server marks the card. One from before promises the address and says nothing more.
  expect(accessDetails(access, "chat").notice).toBeUndefined();
  for (const scope of ["chat", "repo"] as const)
    expect(accessDetails(access, scope, false, true).notice).toBe(
      "Commands in this chat can also get the key itself. Only run code you trust.",
    );
  const key: ApiKeyMetadata = {
    id: "key",
    name: "SIDE_ROUTER_KEY",
    label: "Side key",
    scope: "all",
    threadId: null,
    createdAt: 1,
    expiresAt: null,
    projectPermissions: [
      {
        id: "00000000-0000-4000-8000-000000000002",
        chat,
        at: 1,
        provider: "OPENROUTER_API_KEY",
        endpoint: "https://openrouter.ai",
        itself: true,
      },
    ],
  };
  expect(activeKeyApprovals([key], 2)).toEqual([
    expect.objectContaining({
      title: "Router",
      scope: "Chat, commands get the key",
      keys: "SIDE_ROUTER_KEY",
    }),
  ]);
});

it("revokes an approval of a Mac-managed default on the Mac", () => {
  const key = (patch: Partial<ApiKeyMetadata>): ApiKeyMetadata => ({
    id: "key",
    name: "OPENAI_API_KEY",
    label: "Key",
    scope: "all",
    threadId: null,
    createdAt: 1,
    expiresAt: null,
    macManaged: true,
    projectKey: { provider: "OPENAI_API_KEY" },
    projectPermissions: [
      {
        id: "00000000-0000-4000-8000-000000000001",
        chat,
        at: 1,
        provider: "OPENAI_API_KEY",
        endpoint: null,
      },
    ],
    ...patch,
  });
  const shown = EnvironmentId.make("shown");
  const mac = EnvironmentId.make("mac");
  const host = (patch: Partial<ApiKeyMetadata>, peer?: EnvironmentId) =>
    approvalHost(activeKeyApprovals([key(patch)], 2)[0]!, shown, peer);
  expect(host({ originalMacCopy: true }, mac)).toBe(mac);
  expect(host({ originalMacCopy: true })).toBeUndefined();
  // The Mac's own page, and a key whose approvals never leave the computer shown.
  expect(host({})).toBe(shown);
  expect(host({ originalMacCopy: true, projectKey: null }, mac)).toBe(shown);
});
