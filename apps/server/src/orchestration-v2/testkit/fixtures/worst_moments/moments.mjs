// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - A plain program, started by the code under test.
/**
 * What an agent program does at its worst moment. Each program of this folder speaks one
 * protocol and leaves the moment to `playTurn`, so all of them fail in the same ways. The
 * message it gets names the moment: `MOMENT:<name>`.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/** Goes into every id a program makes up: two chats never share one. */
export const unique = NodeCrypto.randomUUID();

/** What stands in for a network: a file in the program's home while there is none. */
const OFFLINE = "offline";

/** Ends this program once everything it wrote has left it. */
const die = (how) =>
  new Promise(() => {
    process.stdout.write("", () => setTimeout(how, 30));
  });
const killed = () => die(() => process.kill(process.pid, "SIGKILL"));

/**
 * `agent` is one turn in the program's own protocol: `say`, `command` (starts one that never
 * ends), `ask` (resolves with the answer), `raw` (bytes on its output), `output` (a finished
 * command with this output), `fail` ("signed-out", "disk-full" or "offline", in the program's
 * own words), `end`, `stopped`, which resolves when the person pressed Stop, and `session`, the
 * id of its conversation.
 *
 * Every prompt is noted in `heard.log` in the program's `home`. A turn without a network fails,
 * at once or, for the moment "cut-off", after its first words; the same turn with one is fine.
 */
export async function playTurn(text, agent, home = process.env.HOME) {
  const moment = /MOMENT:([\w-]+)/gu;
  const name = [...text.matchAll(moment)].at(-1)?.[1] ?? "fine";
  const offline = NodeFS.existsSync(NodePath.join(home, OFFLINE));
  if (NodeFS.existsSync(home))
    NodeFS.appendFileSync(
      NodePath.join(home, "heard.log"),
      `${JSON.stringify({ text, offline, session: agent.session })}\n`,
    );
  if (offline) {
    if (name === "cut-off") {
      await agent.say("Part one.\n\n");
      await agent.command("pnpm build");
    }
    return agent.fail("offline");
  }
  if (name === "fine" || name === "offline" || name === "cut-off") {
    await agent.say("All good.");
    return agent.end();
  }
  await agent.say("Part one.\n\n");
  switch (name) {
    case "killed-answering":
      await agent.command("pnpm build");
      // In the middle of a line, as a kill comes.
      await agent.raw('{"jsonrpc":"2.0","method":"sess');
      return killed();
    case "killed-asking":
      // Killed from outside, once the question stands in the chat.
      NodeFS.writeFileSync(NodePath.join(process.env.HOME, "asking.pid"), String(process.pid));
      return void agent.ask();
    case "leader":
    case "worker":
      await waitForSummary(name);
      await agent.say(name === "worker" ? "Report ready." : "Waiting.");
      return agent.end();
    case "silent":
      return;
    case "garbage":
      await agent.raw("Warning: something odd\n[INFO] still here\n\u0000\u0001\n[]\n42\n");
      await agent.raw(Buffer.from([0xff, 0xfe, 0xc3, 0x28, 0x0a]));
      // An object printed over several lines, and what an installer says.
      await agent.raw(`{\n  port: 1\n}\n${"+ a package\n".repeat(150)}`);
      await agent.say("Part two.");
      return agent.end();
    case "broken-message":
      await agent.raw('{"jsonrpc":"2.0","method":"sess\n');
      await agent.say("Part two.");
      return agent.end();
    case "huge-line":
      await agent.output("x".repeat(20 * 1024 * 1024));
      await agent.say("Part two.");
      return agent.end();
    case "exit-zero":
      return die(() => process.exit(0));
    case "ends-twice":
      await agent.end();
      return agent.end();
    case "answer-after-stop":
      await agent.stopped;
      await agent.say("Too late.");
      return agent.end();
    case "signed-out":
      return agent.fail("signed-out");
    case "disk-full":
      return agent.fail("disk-full");
    default:
      throw new Error(`Unknown moment ${name}`);
  }
}

/** Keep the native summary in flight until the test has submitted the next prompts. */
export function waitForSummary(gate = "summary") {
  const done = NodePath.join(process.env.HOME, "finish-" + gate);
  if (gate === "summary") NodeFS.writeFileSync(NodePath.join(process.env.HOME, "compacting"), "");
  return new Promise((resolve) => {
    const check = () => {
      if (!NodeFS.existsSync(done)) return;
      watcher.close();
      resolve();
    };
    const watcher = NodeFS.watch(process.env.HOME, check);
    check();
  });
}
