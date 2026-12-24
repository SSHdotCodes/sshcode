// Preload probe for the server process during load benchmarks (`NODE_OPTIONS=--import=...`).
// Measures main-thread ELU, event-loop delay, CPU, RSS, heap, FDs, handles, SQLite commits/statements,
// DB/WAL size, and optionally writes a V8 CPU profile, GC readings, or heap snapshots.
import * as NodeDiagnosticsChannel from "node:diagnostics_channel";
import * as NodeFS from "node:fs";
import * as NodeInspector from "node:inspector";
import * as NodeModule from "node:module";
import * as NodePerfHooks from "node:perf_hooks";
import * as NodeSqlite from "node:sqlite";
import * as NodeV8 from "node:v8";
import * as NodeWorkerThreads from "node:worker_threads";

const probePath = process.env.SSHCODE_LOAD_PROBE_PATH;
const isServerProcess = process.argv.some(
  (arg) => arg.endsWith("src/bin.ts") || arg.endsWith("dist/bin.mjs"),
);
if (NodeWorkerThreads.isMainThread && probePath && isServerProcess) {
  const dbPath = process.env.SSHCODE_LOAD_DB_PATH;
  const profilePath = process.env.SSHCODE_LOAD_PROFILE_PATH;
  const profileTriggerPath = process.env.SSHCODE_LOAD_PROFILE_TRIGGER_PATH;
  const profileDurationMs = Number(process.env.SSHCODE_LOAD_PROFILE_DURATION_MS ?? "15000");
  // Finer than V8's 1 ms, so the short steps between two fibers can be told apart.
  const profileIntervalUs = Number(process.env.SSHCODE_LOAD_PROFILE_INTERVAL_US ?? "250");
  const gcTriggerPath = process.env.SSHCODE_LOAD_GC_TRIGGER_PATH;
  const snapshotTriggerPath = process.env.SSHCODE_LOAD_SNAPSHOT_TRIGGER_PATH;
  // Prevent child processes (like ACP agents) from inheriting probe env vars.
  delete process.env.SSHCODE_LOAD_PROBE_PATH;
  delete process.env.SSHCODE_LOAD_PROFILE_PATH;
  delete process.env.SSHCODE_LOAD_PROFILE_TRIGGER_PATH;
  delete process.env.SSHCODE_LOAD_GC_TRIGGER_PATH;
  delete process.env.SSHCODE_LOAD_SNAPSHOT_TRIGGER_PATH;

  // Instrument main-thread SQLite statements and COMMIT durations without modifying server code.
  const dummy = new NodeSqlite.DatabaseSync(":memory:");
  const stmtProto = Object.getPrototypeOf(dummy.prepare("SELECT 1"));
  dummy.close();

  let commits = 0;
  let rollbacks = 0;
  let statements = 0;
  let sqliteWallMs = 0;
  let commitWallMs = 0;
  let commitDurations = [];
  let spawns = 0;
  let nativeSpawns = 0;
  let spawnDurations = [];
  const spawnCommands = new Map();
  const sqlBreakdown = new Map();

  // A git command's name, without the options before it.
  const gitCommand = (args) => {
    let index = 0;
    while (args[index]?.startsWith("-"))
      index += /^(-C|-c|--git-dir|--work-tree)$/.test(args[index]) ? 2 : 1;
    return args.slice(index);
  };
  // Count and time every child process start: ChildProcess.prototype.spawn covers ESM and CJS
  // callers that fork this process, the channel those the process launcher starts.
  const cjsRequire = NodeModule.createRequire(import.meta.url);
  const cp = cjsRequire("node:child_process");
  const recordSpawn = (file, args) => {
    spawns += 1;
    let parts = Array.isArray(args) ? args.slice(1).map(String) : [];
    let label = String(file);
    // Unwrap `/usr/bin/env -C <cwd> -- <cmd> ...` used by NonBlockingSpawner.
    const dashDash = parts.indexOf("--");
    if (file === "/usr/bin/env" && dashDash !== -1 && dashDash + 1 < parts.length) {
      label = parts[dashDash + 1];
      parts = parts.slice(dashDash + 2);
    }
    if (label === "git") parts = gitCommand(parts);
    // Unwrap AgentScope's launch script: the agent's own command follows its "t3-agent" name.
    const agentIndex = parts.indexOf("t3-agent");
    if (agentIndex !== -1) {
      const command = parts.slice(agentIndex + 1);
      const scoped = command.indexOf("--");
      parts = scoped === -1 ? command : command.slice(scoped + 1);
      label = "agent:";
    }
    const argList = parts.slice(0, 3).join(" ");
    const key = argList ? `${label} ${argList}` : label;
    spawnCommands.set(key, (spawnCommands.get(key) ?? 0) + 1);
  };
  const origProtoSpawn = cp.ChildProcess.prototype.spawn;
  cp.ChildProcess.prototype.spawn = function wrappedProtoSpawn(options) {
    recordSpawn(options?.file ?? "unknown", options?.args ?? []);
    nativeSpawns += 1;
    const startedAt = NodePerfHooks.performance.now();
    try {
      return origProtoSpawn.apply(this, arguments);
    } finally {
      spawnDurations.push(NodePerfHooks.performance.now() - startedAt);
    }
  };
  NodeDiagnosticsChannel.subscribe("sshcode.spawn-launcher", ({ command, args, durationMs }) => {
    recordSpawn(command, [command, ...args]);
    spawnDurations.push(durationMs);
  });
  const origSpawnSync = cp.spawnSync;
  cp.spawnSync = function wrappedSpawnSync(command, args) {
    recordSpawn(command, Array.isArray(args) ? [command, ...args] : [command]);
    return origSpawnSync.apply(this, arguments);
  };

  const classify = (sql) => {
    if (typeof sql !== "string") return 0;
    const head = sql.trimStart().slice(0, 10).toUpperCase();
    if (head.startsWith("COMMIT")) return 1;
    if (head.startsWith("ROLLBACK")) return 2;
    return 0;
  };

  // One label per prepared statement, so counting does not copy the SQL text on every call. Long
  // enough to tell statements apart that start with the same columns; the text binds its values.
  const signatures = new WeakMap();
  const signatureOf = (statement) => {
    let sig = signatures.get(statement);
    if (sig === undefined && typeof statement.sourceSQL === "string") {
      const text = statement.sourceSQL.replace(/\s+/g, " ").trim();
      sig = text.length <= 240 ? text : `${text.slice(0, 150)} … ${text.slice(-80)}`;
      signatures.set(statement, sig);
    }
    return sig;
  };

  const wrapMethod = (methodName) => {
    const original = stmtProto[methodName];
    if (typeof original !== "function") return;
    stmtProto[methodName] = function wrappedStatementMethod(...args) {
      const t0 = NodePerfHooks.performance.now();
      try {
        return original.apply(this, args);
      } finally {
        const dt = NodePerfHooks.performance.now() - t0;
        statements += 1;
        sqliteWallMs += dt;
        const kind = classify(this.sourceSQL);
        if (kind === 1) {
          commits += 1;
          commitWallMs += dt;
          commitDurations.push(dt);
        } else if (kind === 2) {
          rollbacks += 1;
        }
        const sig = signatureOf(this);
        if (sig !== undefined) {
          const prev = sqlBreakdown.get(sig);
          if (prev) {
            prev.count += 1;
            prev.ms += dt;
            if (dt > prev.maxMs) prev.maxMs = dt;
          } else {
            sqlBreakdown.set(sig, { count: 1, ms: dt, maxMs: dt });
          }
        }
      }
    };
  };
  wrapMethod("run");
  wrapMethod("all");
  wrapMethod("get");

  const histogram = NodePerfHooks.monitorEventLoopDelay({ resolution: 20 });
  histogram.enable();
  let lastElu = NodePerfHooks.performance.eventLoopUtilization();
  let lastUsage = process.resourceUsage();
  let lastMain = process.threadCpuUsage();

  const fileBytes = (path) => {
    if (!path) return 0;
    try {
      return NodeFS.statSync(path).size;
    } catch {
      return 0;
    }
  };

  const openFdCount = () => {
    try {
      return NodeFS.readdirSync("/proc/self/fd").length;
    } catch {
      return -1;
    }
  };

  const countBy = (items, keyFn) => {
    const counts = {};
    for (const item of items) {
      const k = keyFn(item);
      counts[k] = (counts[k] ?? 0) + 1;
    }
    return counts;
  };

  const pct = (sorted, p) => {
    if (sorted.length === 0) return 0;
    return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)];
  };

  const toMb = (bytes) => Number((bytes / (1024 * 1024)).toFixed(1));

  const collectRuntimeStats = () => {
    const mem = process.memoryUsage();
    const resources =
      typeof process.getActiveResourcesInfo === "function" ? process.getActiveResourcesInfo() : [];
    const handles =
      typeof process._getActiveHandles === "function" ? process._getActiveHandles() : [];
    const requests =
      typeof process._getActiveRequests === "function" ? process._getActiveRequests() : [];
    return {
      rssMb: toMb(mem.rss),
      heapUsedMb: toMb(mem.heapUsed),
      heapTotalMb: toMb(mem.heapTotal),
      externalMb: toMb(mem.external),
      arrayBuffersMb: toMb(mem.arrayBuffers),
      openFds: openFdCount(),
      activeHandles: handles.length,
      activeRequests: requests.length,
      activeResources: resources.length,
      resourceCounts: countBy(resources, (r) => String(r)),
      handleCounts: countBy(handles, (h) => h?.constructor?.name ?? "Unknown"),
    };
  };

  const runGc = () => {
    const t0 = NodePerfHooks.performance.now();
    if (typeof globalThis.gc === "function") {
      globalThis.gc();
      return Number((NodePerfHooks.performance.now() - t0).toFixed(1));
    }
    const session = new NodeInspector.Session();
    session.connect();
    try {
      session.post("HeapProfiler.collectGarbage");
    } finally {
      session.disconnect();
    }
    return Number((NodePerfHooks.performance.now() - t0).toFixed(1));
  };

  const sample = () => {
    const nextElu = NodePerfHooks.performance.eventLoopUtilization();
    const nextUsage = process.resourceUsage();
    const delta = NodePerfHooks.performance.eventLoopUtilization(nextElu, lastElu);
    lastElu = nextElu;
    const userCpuMs = (nextUsage.userCPUTime - lastUsage.userCPUTime) / 1000;
    const sysCpuMs = (nextUsage.systemCPUTime - lastUsage.systemCPUTime) / 1000;
    lastUsage = nextUsage;
    const nextMain = process.threadCpuUsage();
    const mainCpuMs = (nextMain.user + nextMain.system - lastMain.user - lastMain.system) / 1000;
    lastMain = nextMain;

    const mem = process.memoryUsage();
    const resources =
      typeof process.getActiveResourcesInfo === "function" ? process.getActiveResourcesInfo() : [];
    const activeHandles =
      typeof process._getActiveHandles === "function" ? process._getActiveHandles().length : -1;
    const activeRequests =
      typeof process._getActiveRequests === "function" ? process._getActiveRequests().length : -1;

    const sortedCommits = commitDurations.sort((a, b) => a - b);
    const record = {
      pid: process.pid,
      ts: Date.now(),
      elu: Number(delta.utilization.toFixed(4)),
      activeMs: Number(delta.active.toFixed(1)),
      idleMs: Number(delta.idle.toFixed(1)),
      delayP50Ms: Number((histogram.percentile(50) / 1e6).toFixed(2)),
      delayP95Ms: Number((histogram.percentile(95) / 1e6).toFixed(2)),
      delayMaxMs: Number((histogram.max / 1e6).toFixed(2)),
      userCpuMs: Number(userCpuMs.toFixed(1)),
      sysCpuMs: Number(sysCpuMs.toFixed(1)),
      mainCpuMs: Number(mainCpuMs.toFixed(1)),
      rssMb: toMb(mem.rss),
      heapUsedMb: toMb(mem.heapUsed),
      heapTotalMb: toMb(mem.heapTotal),
      externalMb: toMb(mem.external),
      arrayBuffersMb: toMb(mem.arrayBuffers),
      openFds: openFdCount(),
      activeHandles,
      activeRequests,
      activeResources: resources.length,
      commits,
      rollbacks,
      statements,
      sqliteWallMs: Number(sqliteWallMs.toFixed(2)),
      commitWallMs: Number(commitWallMs.toFixed(2)),
      commitP50Ms: Number(pct(sortedCommits, 0.5).toFixed(2)),
      commitP95Ms: Number(pct(sortedCommits, 0.95).toFixed(2)),
      commitMaxMs: Number((sortedCommits.at(-1) ?? 0).toFixed(2)),
      dbMb: Number((fileBytes(dbPath) / (1024 * 1024)).toFixed(2)),
      walMb: Number((fileBytes(dbPath ? `${dbPath}-wal` : "") / (1024 * 1024)).toFixed(2)),
      shmMb: Number((fileBytes(dbPath ? `${dbPath}-shm` : "") / (1024 * 1024)).toFixed(2)),
      spawns,
      nativeSpawns,
      spawnBlockedMs: Number(spawnDurations.reduce((sum, ms) => sum + ms, 0).toFixed(2)),
      spawnBlockedMaxMs: Number(Math.max(0, ...spawnDurations).toFixed(2)),
      spawnCommands: Object.fromEntries(spawnCommands),
      topSql: [...sqlBreakdown.entries()]
        .sort((a, b) => b[1].ms - a[1].ms)
        .slice(0, 60)
        .map(([sql, stats]) => ({
          sql,
          count: stats.count,
          ms: Number(stats.ms.toFixed(2)),
          maxMs: Number(stats.maxMs.toFixed(2)),
        })),
    };

    histogram.reset();
    commits = 0;
    rollbacks = 0;
    statements = 0;
    sqliteWallMs = 0;
    commitWallMs = 0;
    commitDurations = [];
    spawns = 0;
    nativeSpawns = 0;
    spawnDurations = [];
    spawnCommands.clear();
    sqlBreakdown.clear();

    try {
      try {
        NodeFS.appendFileSync(probePath, `${JSON.stringify(record)}\n`);
      } catch {
        // A full disk costs a sample. Thrown from here, it would end the server.
      }
    } catch {
      // ignore if tmp dir cleaned up during exit
    }
  };

  let profileStarted = false;
  const maybeStartProfile = () => {
    if (!profilePath) return;
    let target = profilePath;
    if (profileTriggerPath) {
      if (!NodeFS.existsSync(profileTriggerPath)) return;
      // The trigger may name its own output, so one run can profile several windows.
      const named = NodeFS.readFileSync(profileTriggerPath, "utf8").trim();
      NodeFS.rmSync(profileTriggerPath);
      if (named.endsWith(".cpuprofile")) target = named;
    } else if (profileStarted) return;
    profileStarted = true;
    const session = new NodeInspector.Session();
    session.connect();
    session.post("Profiler.enable");
    session.post("Profiler.setSamplingInterval", { interval: profileIntervalUs }, () => {
      session.post("Profiler.start", () => {
        const stopProf = setTimeout(() => {
          session.post("Profiler.stop", (err, result) => {
            if (!err && result?.profile) {
              NodeFS.writeFileSync(target, JSON.stringify(result.profile));
            }
            session.disconnect();
          });
        }, profileDurationMs);
        stopProf.unref();
      });
    });
  };

  const maybeHandleGcTrigger = () => {
    if (!gcTriggerPath || !NodeFS.existsSync(gcTriggerPath)) return;
    try {
      NodeFS.unlinkSync(gcTriggerPath);
      const gcWallMs = runGc();
      const stats = collectRuntimeStats();
      NodeFS.writeFileSync(
        `${gcTriggerPath}.done`,
        JSON.stringify({ ts: Date.now(), gcWallMs, ...stats }),
      );
    } catch (err) {
      try {
        NodeFS.writeFileSync(
          `${gcTriggerPath}.done`,
          JSON.stringify({ ts: Date.now(), error: String(err) }),
        );
      } catch {
        // ignore
      }
    }
  };

  const maybeHandleSnapshotTrigger = () => {
    if (!snapshotTriggerPath || !NodeFS.existsSync(snapshotTriggerPath)) return;
    try {
      const destPath = NodeFS.readFileSync(snapshotTriggerPath, "utf8").trim();
      NodeFS.unlinkSync(snapshotTriggerPath);
      const gcWallMs = runGc();
      const stats = collectRuntimeStats();
      const written = NodeV8.writeHeapSnapshot(destPath);
      const sizeBytes = fileBytes(written);
      NodeFS.writeFileSync(
        `${snapshotTriggerPath}.done`,
        JSON.stringify({ ok: true, path: written, sizeBytes, gcWallMs, ...stats }),
      );
    } catch (err) {
      try {
        NodeFS.writeFileSync(
          `${snapshotTriggerPath}.done`,
          JSON.stringify({ ok: false, error: String(err) }),
        );
      } catch {
        // ignore
      }
    }
  };

  const timer = setInterval(() => {
    sample();
    maybeStartProfile();
    maybeHandleGcTrigger();
    maybeHandleSnapshotTrigger();
  }, 1000);
  timer.unref();
}
