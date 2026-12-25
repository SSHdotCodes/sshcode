import {
  EnvironmentId,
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
