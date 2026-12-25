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

function startVibe(ownMeta: unknown, files: Record<string, string> = {}) {
  const root = makeTempDir("vibe-session-");
  for (const [name, source] of Object.entries({ ...VIBE, ...files })) {
    const file = NodePath.join(root, "vibe", name);
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    NodeFS.writeFileSync(file, source);
  }
  const { stdout, stderr } = NodeChildProcess.spawnSync(
    "python3",
    ["-B", "-c", VIBE_SESSION_MAIN],
    {
      cwd: root,
      env: { PATH: process.env.PATH, PYTHONPATH: root, OWN_META: JSON.stringify(ownMeta) },
      encoding: "utf8",
    },
  );
  expect(stderr).toBe("");
  return JSON.parse(stdout) as Record<string, unknown>;
}

describe("a Vibe session", () => {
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
