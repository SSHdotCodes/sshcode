/** Answers the steering request of other agents from Vibe's own code. Also read by the Mac updater,
 * which runs its steering test on a new release with it. */
export const VIBE_STEERING = String.raw`# Vibe's own window can hand a message to a working turn, its ACP side can't. Answer the
# steering request other agents take. A release without these APIs queues messages as before.
def add_steering():
    try:
        from vibe.acp.agent import VibeAcpAgent as Agent
        from vibe.app_server.protocol import AppServerResponseError
        from vibe.app_server.session import AppServerSession
        initialize, ext_method = Agent.initialize, Agent.ext_method
        Agent._get_session, AppServerSession.inject_user_context
    except (ImportError, AttributeError):
        return

    @functools.wraps(initialize)
    async def initialize_steering(agent, *args, **kwargs):
        reply = await initialize(agent, *args, **kwargs)
        meta = reply.field_meta or {}
        agent.sshcode_steers = "steering" not in meta
        reply.field_meta = {"steering": {"supported": True}, **meta}
        return reply

    @functools.wraps(ext_method)
    async def steer(agent, method, params):
        if method != "session/steering" or not agent.sshcode_steers:
            return await ext_method(agent, method, params)
        text = "\n".join(block["text"] for block in params["prompt"])
        session = agent._get_session(params["sessionId"]).app_server
        try:
            await session.inject_user_context(text, as_message=True, require_active_turn=True)
        except AppServerResponseError:
            return {"outcome": "promptRequired"}
        return {"outcome": "injected"}

    Agent.initialize = initialize_steering
    Agent.ext_method = steer
`;

/** Vibe 3.2's ACP adapter omits session_only and even opening a session can
 * migrate the user's TOML. Install the policy in the child before entrypoint.main
 * constructs the first orchestrator. Leave its real home, fragments, credentials,
 * sessions and log paths alone. Never write the file and restore it afterwards:
 * an edit from Vibe itself can happen concurrently.
 *
 * Use Vibe's in-memory store once a layer needs to save. Until then use its
 * normal disk reader, including normalization, fingerprints and config.d.
 * A missing API must fail the update handshake, never fall back to a writable
 * ACP session. This process-local change doesn't affect a standalone Vibe CLI.
 */
export const VIBE_SESSION_MAIN = String.raw`
import functools
import vibe
from vibe.acp import entrypoint
from vibe.app_server import _runtime_resources as resources
from vibe.core.config.layers.user import UserConfigLayer

params = resources.ModelConfigWriteParams
if "session_only" in params.model_fields:
    from vibe.core.config.layers.user import SuppliedUserConfigLayer as MemoryLayer

    def session_params(**values):
        values["session_only"] = True
        return params(**values)

    resources.ModelConfigWriteParams = session_params
    UserConfigLayer.shared_store = False
    UserConfigLayer._store_lock = MemoryLayer._store_lock
elif getattr(vibe, "__version__", None) == "2.26.1":
    # This release writes model picks through UserConfigLayer alone. Its
    # discovery layer has the same in-memory snapshot and save operations.
    from vibe.core.config.layers.discovered import DiscoveredConfigLayer as MemoryLayer
else:
    raise SystemExit("This Vibe release cannot keep model changes in the session.")

read_file = UserConfigLayer._build_config_snapshot

async def read_user(layer):
    if hasattr(layer, "_data"):
        return await MemoryLayer._build_config_snapshot(layer)
    return await read_file(layer)

UserConfigLayer._build_config_snapshot = read_user
UserConfigLayer._save_to_store = MemoryLayer._save_to_store

# SSHCode sends the continuation itself. On Vibe 3.2.9, opening a saved chat
# can also start the unfinished turn immediately, before that prompt arrives.
# Only change the initial open, leaving Vibe's live reconnect path alone.
try:
    from vibe.app_server import session
except ImportError:
    pass
else:
    resume = getattr(session, "SessionResumeParams", None)
    if "interrupt_left_turn" in getattr(resume, "model_fields", {}):
        session.SessionResumeParams = functools.partial(resume, interrupt_left_turn=True)

${VIBE_STEERING}
add_steering()
entrypoint.main()
`;

/** Recognize only the exact Vibe launcher forms. This never evaluates shell
 * syntax. Keep the venv's python symlink, or Python loses its site-packages. */
export function vibeSessionLaunch(launcher: string, script: string, args: ReadonlyArray<string>) {
  const mac =
    launcher.endsWith("/vibe-steer/bin/vibe-steer") &&
    script.endsWith('exec "$version_root/venv/bin/python" -m vibe.acp.entrypoint "$@"\n');
  const pinned =
    /^#!\/bin\/sh\nexec "(\/[^"\n$\\]+\/venv\/bin\/python)" -m vibe\.acp\.entrypoint "\$@"\n?$/u.exec(
      script,
    );
  const wheel =
    script.includes("from vibe.acp.entrypoint import main") &&
    /^#!(\/[^\r\n]+\/bin\/python(?:3(?:\.\d+)?)?)\r?\n/u.exec(script);
  const python = mac
    ? launcher.slice(0, -"/bin/vibe-steer".length) + "/current/venv/bin/python"
    : (pinned?.[1] ?? (wheel ? wheel[1] : undefined));
  if (!python)
    throw new Error("Vibe requires a supported Python ACP launcher to protect config.toml.");
  return { command: python, args: ["-IB", "-c", VIBE_SESSION_MAIN, ...args] };
}

export const VIBE_AGENT_ID = "mistral-vibe";

/** True for a PyPI requirement naming the `mistral-vibe` distribution, at any version. */
export function isVibePackageSpec(spec: string | undefined) {
  const name = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)/u.exec(spec ?? "")?.[1];
  return name?.toLowerCase().replace(/[._-]+/gu, "-") === VIBE_AGENT_ID;
}

const VIBE_ACP_EXECUTABLE = /(?:^|[\\/])vibe-acp(?:\.exe)?$/iu;

/** A launch of Vibe's ACP executable, directly or through a runner such as
 * `uvx --from mistral-vibe vibe-acp`, whatever the provider instance is called. */
export function namesVibeLaunch(command: string, args: ReadonlyArray<string>) {
  return VIBE_ACP_EXECUTABLE.test(command) || args.includes("vibe-acp");
}

/** A small launcher script that starts Vibe's ACP server: its `vibe.acp` module or
 * `vibe-acp` executable. Unrelated agents never name either. */
export function scriptStartsVibe(script: string) {
  return /(?<![\w.])vibe\.acp(?![\w-])|(?<![\w.-])vibe-acp(?![\w-])/u.test(script);
}
