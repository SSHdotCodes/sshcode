// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { useTempDirs } from "@t3tools/shared/testing/tempDirs";
import { describe, expect, it } from "vite-plus/test";

import { VIBE_SESSION_MAIN } from "./vibeSession.ts";

const makeTempDir = useTempDirs();

/** The parts of Vibe 3.2.9 the session start touches; `main` makes the calls SSHCode makes. */
const VIBE: Record<string, string> = {
  "app_server/_runtime_resources.py": `
class ModelConfigWriteParams:
    model_fields = {"session_only": None}
`,
  "core/config/layers/user.py": `
class SuppliedUserConfigLayer:
    _build_config_snapshot = _save_to_store = _store_lock = None
class UserConfigLayer(SuppliedUserConfigLayer):
    pass
`,
  "app_server/protocol.py": `
class AppServerResponseError(Exception):
    pass
`,
  "app_server/session.py": `
from vibe.app_server.protocol import AppServerResponseError
class AppServerSession:
    working = False
    read = []
    async def inject_user_context(self, content, *, as_message=False, require_active_turn=False):
        if require_active_turn and not self.working:
            raise AppServerResponseError("No active turn")
        self.read.append(content)
`,
  "acp/agent.py": `
from types import SimpleNamespace
from vibe.app_server.session import AppServerSession
class VibeAcpAgent:
    own_meta = None
    session = SimpleNamespace(app_server=AppServerSession())
    async def initialize(self):
        return SimpleNamespace(field_meta=self.own_meta)
    def _get_session(self, session_id):
        return self.session
    async def ext_method(self, method, params):
        return {"vibe": method}
`,
  "acp/entrypoint.py": `
import asyncio, json, os
from vibe.acp.agent import VibeAcpAgent
async def talk():
    VibeAcpAgent.own_meta = json.loads(os.environ["OWN_META"])
    agent = VibeAcpAgent()
    meta = (await agent.initialize()).field_meta
    params = {"sessionId": "s", "prompt": [{"type": "text", "text": "Also this."}]}
    idle = await agent.ext_method("session/steering", params)
    session = agent.session.app_server
    session.working = True
    working = await agent.ext_method("session/steering", params)
    other = await agent.ext_method("session/other", params)
    print(json.dumps({"meta": meta, "idle": idle, "working": working, "other": other, "read": session.read}))
def main():
    asyncio.run(talk())
`,
};

function launchVibe(ownMeta: unknown, files: Record<string, string> = {}) {
  const root = makeTempDir("vibe-session-");
  for (const [name, source] of Object.entries({ ...VIBE, ...files })) {
    const file = NodePath.join(root, "vibe", name);
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    NodeFS.writeFileSync(file, source);
  }
  return NodeChildProcess.spawnSync("python3", ["-B", "-c", VIBE_SESSION_MAIN], {
    cwd: root,
    env: { PATH: process.env.PATH, PYTHONPATH: root, OWN_META: JSON.stringify(ownMeta) },
    encoding: "utf8",
  });
}

function startVibe(ownMeta: unknown, files: Record<string, string> = {}) {
  const { stdout, stderr } = launchVibe(ownMeta, files);
  expect(stderr).toBe("");
  return JSON.parse(stdout) as Record<string, unknown>;
}

describe("a Vibe session", () => {
  it("still refuses an unknown version without session-only model choices", () => {
    const result = launchVibe(null, {
      "__init__.py": '__version__ = "3.9.0"',
      "app_server/_runtime_resources.py": "class ModelConfigWriteParams:\n    model_fields = {}\n",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("cannot keep model changes in the session");
    expect(result.stdout).toBe("");
  });

  it("keeps model picks in memory on 2.26.1, before session_only existed", () => {
    const result = startVibe(null, {
      "__init__.py": '__version__ = "2.26.1"',
      "app_server/_runtime_resources.py": "class ModelConfigWriteParams:\n    model_fields = {}\n",
      "core/config/layers/user.py": `
class UserConfigLayer:
    async def _build_config_snapshot(self):
        return "from disk"
    async def _save_to_store(self, value):
        raise AssertionError("overwrote config.toml")
`,
      "core/config/layers/discovered.py": `
class DiscoveredConfigLayer:
    async def _build_config_snapshot(self):
        return self._data
    async def _save_to_store(self, value):
        self._data = value
        return "fingerprint"
`,
      "acp/entrypoint.py": `
import asyncio, json
from vibe.core.config.layers.user import UserConfigLayer
async def pick():
    first, second = UserConfigLayer(), UserConfigLayer()
    before = await first._build_config_snapshot()
    await first._save_to_store("selected")
    return [before, await first._build_config_snapshot(), await second._build_config_snapshot()]
def main():
    print(json.dumps({"models": asyncio.run(pick())}))
`,
    });
    expect(result.models).toEqual(["from disk", "selected", "from disk"]);
  });

  it("opens the saved conversation without a second turn racing SSHCode's continuation", () => {
    const reopened = startVibe(null, {
      "app_server/session.py": `
class SessionResumeParams:
    model_fields = {"interrupt_left_turn": None}
    def __init__(self, *, session_id, interrupt_left_turn=False):
        self.session_id = session_id
        self.interrupt_left_turn = interrupt_left_turn

def open_chat(session_id):
    params = SessionResumeParams(session_id=session_id)
    return {"session": params.session_id, "started": [] if params.interrupt_left_turn else ["unfinished"]}
`,
      "acp/entrypoint.py": `
import json
from vibe.app_server.session import open_chat
def main():
    chat = open_chat("saved")
    chat["started"].append("continuation")
    print(json.dumps(chat))
`,
    });
    expect(reopened).toEqual({ session: "saved", started: ["continuation"] });
  });

  it("hands a message to the working turn, and leaves it to the queue when nothing works", () => {
    expect(startVibe({ kept: 1 })).toEqual({
      meta: { steering: { supported: true }, kept: 1 },
      idle: { outcome: "promptRequired" },
      working: { outcome: "injected" },
      other: { vibe: "session/other" },
      read: ["Also this."],
    });
  });

  it("leaves steering to a Vibe that has its own", () => {
    expect(startVibe({ steering: { supported: true } })).toMatchObject({
      meta: { steering: { supported: true } },
      working: { vibe: "session/steering" },
      read: [],
    });
  });

  it("starts a Vibe without the needed parts as before", () => {
    const session = "class AppServerSession:\n    working = False\n    read = []\n";
    expect(startVibe(null, { "app_server/session.py": session })).toMatchObject({
      meta: null,
      working: { vibe: "session/steering" },
    });
  });
});
