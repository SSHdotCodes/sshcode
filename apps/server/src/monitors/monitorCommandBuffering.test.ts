import { describe, expect, it } from "@effect/vitest";

import { startCpuTimer } from "@t3tools/shared/testing/cpuTime";
import { monitorBufferingProblem } from "./monitorCommandBuffering.ts";

describe("monitorBufferingProblem", () => {
  it("rejects the DSpine watcher that missed a crash for 7 hours", () => {
    const problem = monitorBufferingProblem(
      "ssh -o ServerAliveInterval=30 workstation 'journalctl --user -u ai-dspine-abc-recipe.service -f -n 0 --no-pager -o cat' | grep --line-buffered -E 'paired_evaluation|branch_(finished|failed)|Traceback|Error|error|OOM|exit|complete|refus' | cut -c1-900",
    );
    expect(problem).toContain("`cut -c1-900`");
    expect(problem).toContain("awk '{ print substr($0, 1, N); fflush() }'");
  });

  it.each([
    ["tail -f app.log | grep error", "--line-buffered"],
    ["tail -n0 -F app.log | sed 's/^/x: /'", "-u"],
    ["journalctl -fu web.service | awk '{ print $5 }'", "fflush()"],
    ["kubectl logs -f pod/api | cut -d' ' -f2", "awk"],
    ["docker compose logs --follow api | tr a-z A-Z", "awk"],
    ["tail -f events.jsonl | jq .type", "--unbuffered"],
    ["tail -f app.log | sort", "drop it"],
    ["while true; do date; sleep 5; done | cut -c1-10", "awk"],
    ["while sleep 30; do curl -s localhost:3000/health; done | grep -v ok", "--line-buffered"],
    ["tail -f a.log | /usr/bin/grep -E 'a|b'", "--line-buffered"],
    ["tail -f a.log | env LC_ALL=C grep x", "--line-buffered"],
    ["ssh host 'tail -f /var/log/app.log | cut -c1-80'", "awk"],
    ["timeout 3600 ssh host 'journalctl -f' | grep x", "--line-buffered"],
    ["bash -c 'tail -F out.log | grep done'", "--line-buffered"],
    ["tail -f app.log | grep --line-buffered x | cut -c1-200", "awk"],
    // Review round 1: pipelines the first version missed.
    ["(tail -f app.log | cut -c1-100)", "awk"],
    ["{ tail -f app.log | cut -c1-100; }", "awk"],
    ["bash -c 'tail -f app.log | cut -c1-100' 'watcher'", "awk"],
    ["tail -f app.log | timeout --signal=TERM 3600 cut -c1-900", "awk"],
    ["tail -f app.log | grep -m100 ERROR", "earlier matches wait"],
    ["tail -f app.log | gsed -l 80 's/foo/bar/'", "-u"],
    ["tail -f app.log | sed -l 80 's/foo/bar/'", "-u"],
    ["tail -f app.log | xargs echo", "-L1"],
    ["nvidia-smi dmon -s u | grep -v '#'", "--line-buffered"],
    ["nvidia-smi --query-gpu=utilization.gpu --format=csv -l 5 | cut -d, -f1", "awk"],
    ["while true; do tail -f app.log | cut -c1-80; done", "awk"],
    ["ssh -t host 'tail -f app.log | cut -c1-80'", "awk"],
    // Review round 2: filters inside a downstream group or shell.
    ["tail -f app.log | (cut -c1-80)", "awk"],
    ["tail -f app.log | { cut -c1-80; }", "awk"],
    ["tail -f app.log | bash -c 'cut -c1-80'", "awk"],
    ["docker logs --follow=true api | grep error", "--line-buffered"],
    // `head` hands on its lines when it has them all, on Linux and macOS alike.
    ["tail -f app.log | grep --line-buffered error | head -20", "NR >= 20"],
    ["tail -f app.log | head -n 5", "NR >= 5"],
    ["tail -f app.log | head --lines=5", "NR >= 5"],
    ["tail -f app.log | head", "NR >= 10"],
    ["tail -f app.log | ghead -c 2000", "earlier lines wait"],
    // An early line waits for the later one that ends the filter: silent when the job hangs.
    ["tail -f app.log | awk '/ERROR/{print} /done/{exit}'", "wait until it exits"],
    ["tail -f app.log | awk '{ print } NR >= 20 { exit }'", "wait until it exits"],
    ["tail -f app.log | sed -n '/ERROR/p; /done/q'", "wait until it quits"],
    ["tail -f app.log | sed -n -e 's/^E/x: E/p' -e '/done/{p;q;}'", "wait until it quits"],
    ["tail -f app.log | sed '/done/q'", "wait until it quits"],
    ["tail -f app.log | sed 20q", "wait until it quits"],
    ["tail -f app.log | awk '{ print; if (/done/) exit }'", "wait until it exits"],
    ["tail -f app.log | awk '{ if (/ERROR/) { print } else if (/done/) { exit } }'", "wait until"],
    ["tail -f app.log | awk '/ERROR/; /done/ { exit }'", "wait until it exits"],
    // Measured on Linux and macOS: each of these prints only when the stream ends.
    ["tail -f app.log | grep --line-buffered ERROR | tail -5", "drop it"],
    ["journalctl -f | tail -n 20 2>/dev/null", "drop it"],
    ["tail -f app.log | tail -n +2", "drop it"],
    ["tail -f app.log | col -b", "awk"],
    ["tail -f app.log | iconv -f latin1 -t utf-8", "awk"],
    [
      "tail -f app.log | python3 -c 'import sys\nfor line in sys.stdin: print(line, end=\"\")'",
      "add `-u`",
    ],
    // Other commands and loops that print until they are killed.
    ["sudo dmesg -w | grep -i xid", "--line-buffered"],
    ["dmesg --follow --level=err | cut -c1-200", "awk"],
    ["tcpdump -i eth0 port 53 | grep example", "--line-buffered"],
    ["ping example.com | grep -v 'time='", "--line-buffered"],
    ["vmstat 5 | awk '{ print $4 }'", "fflush()"],
    ["iostat -x 5 | grep nvme", "--line-buffered"],
    ["top -b -d 5 | grep python", "--line-buffered"],
    ["adb logcat | grep -i crash", "--line-buffered"],
    ["for ((;;)); do date; sleep 5; done | cut -c1-10", "awk"],
    ["for (( ; ; )); do date; sleep 5; done | cut -c1-10", "awk"],
    ["while [ 1 ]; do date; sleep 5; done | cut -c1-10", "awk"],
    ["while (( 1 )); do date; sleep 5; done | cut -c1-10", "awk"],
    // A loop fed by process substitution, as in bash.
    [
      'while read -r line; do echo "$line"; done < <(tail -n0 -F app.log | grep error)',
      "--line-buffered",
    ],
  ])("flags %s", (command, fix) => {
    expect(monitorBufferingProblem(command)).toContain(fix);
  });

  it.each([
    // Every filter after the stream is line-buffered.
    "tail -f app.log | grep --line-buffered error",
    "tail -n0 -F app.log | sed -u 's/^/x: /'",
    "tail -f app.log | sed -l 's/a/b/'",
    "journalctl -f | awk '{ print; fflush() }'",
    `journalctl -f | awk '{ print; system("") }'`,
    "journalctl -f | perl -ne 'print if /x/; STDOUT->flush()'",
    "tail -f events.jsonl | jq --unbuffered .type",
    "tail -f a.log | grep -E 'a|b' --line-buffered",
    "ssh host 'journalctl -f' | grep --line-buffered x | awk '{ print substr($0, 1, 900); fflush() }'",
    // Filters that exit on their first match flush as they exit.
    "tail -f app.log | grep -q ready",
    "tail -f app.log | grep -m1 ready",
    "tail -f app.log | head -1",
    // Shell loops and passthroughs write unbuffered.
    'tail -f app.log | while read -r line; do echo "$line"; done',
    "tail -f app.log | tee copy.log",
    // No never-ending source: buffered output arrives when the command ends.
    "sleep 60; ls | cut -c1-5",
    "make test 2>&1 | tail -5",
    "until curl -sf localhost:3000; do sleep 5; done; echo ready",
    "tail -f x || echo failed",
    // Pipes inside a loop body, $( ), or quotes are not the monitor's output pipe.
    "while true; do curl -s x | grep -q ok && echo up; sleep 5; done",
    `last=""; while true; do out=$(timeout 60 ssh -o ConnectTimeout=20 workstation 'st=$(systemctl --user is-active ai-dspine-recipe-r2a.service); echo "STATE $st"; journalctl --user -u ai-dspine-recipe-r2a.service --no-pager -o cat | grep -E "latest_evaluations|branch_finished|Traceback|RuntimeError|OOM" | tail -1 | cut -c1-1500' 2>/dev/null); [ -n "$out" ] && [ "$out" != "$last" ] && { echo "$out" | tr '\\n' ' '; echo; last="$out"; }; sleep 120; done`,
    "echo 'tail -f x | cut -c1-5'",
    "tail -n 5 app.log | cut -c1-80",
    "journalctl --no-pager -n 50 | cut -c1-80",
    "bash scripts/train_watch.sh",
    "python3 watch.py | cut -c1-200",
    // Review round 1: valid monitors the first version rejected.
    "while sleep 5; do kill -0 1234 2>/dev/null || break; done; echo finished | cut -c1-80",
    "while true; do grep done app.log | cut -c1-80; sleep 5; done",
    "while true; do case failed in running) :;; failed) echo failed | cut -c1-80;; esac; sleep 5; done",
    "tail -f app.log | head -n1 | cut -c1-200",
    "tail -f app.log | grep -m1 ready | cut -c1-200",
    "ps aux | grep 'tail -f' | awk '{print $2}'",
    "ssh -tt host 'tail -f app.log | cut -c1-80'",
    "tail -f app.log | xargs -L1 echo",
    "tail -f app.log | stdbuf -oL cut -c1-80",
    "tail -f app.log 2>&1 | grep --line-buffered x",
    "tail -f app.log &>/dev/null; echo done | cut -c1-4",
    "python3 - <<'PY'\nimport subprocess\nsubprocess.run('tail -f x | cut -c1-5', shell=True)\nPY\necho ok | cut -c1-2",
    "watch_job() { tail -f app.log | cut -c1-80; }",
    "if tail -n 1 app.log | grep -q done; then echo done | cut -c1-4; fi",
    'for f in *.log; do tail -n 1 "$f" | cut -c1-80; done',
    // Review round 2: valid monitors the parser version flagged.
    "docker compose -f compose.yml logs --tail 100 api | cut -c1-80",
    "docker logs --follow=false --tail 100 api | grep error",
    "while true; do case ready in ready) echo ready; break;; esac; done | cut -c1-80",
    "while true; do echo ready; command break; done | cut -c1-80",
    "function watch_job {\n  tail -f app.log | cut -c1-80\n}\necho ready",
    "function watch_job() { tail -f app.log | cut -c1-80; }; echo ready",
    "cat <<'EOF'\ntail -f app.log | cut -c1-80\nEOF",
    'cat <<"EOF"\ntail -f app.log | cut -c1-80\nEOF',
    'out=$(printf \'%s\' ") | tail -f app.log | cut -c1-80"); echo "$out"',
    "ssh -o RequestTTY=force host 'tail -f app.log | cut -c1-80'",
    "tail -f app.log | (head -n1) | cut -c1-80",
    "tail -f app.log | { head -n1; } | cut -c1-80",
    "tail -f app.log | bash -c 'head -n1' | cut -c1-80",
    "tail -f app.log | awk '/ready/ {print; exit}'",
    "tail -f app.log | sed -n '/ready/{p;q;}'",
    "tail -f app.log | perl -MIO::Handle -ne 'STDOUT->autoflush(1); print'",
    "nvidia-smi dmon -c 1 | cut -c1-80",
    "fswatch --one-event /tmp/status | cut -c1-80",
    "tail -f app.log | head -n 1",
    "tail -f app.log | head --lines=1",
    "ps aux | head -20",
    // All that these print comes with the exit, or is not held.
    "tail -f app.log | awk '/ERROR/{print; fflush()} /done/{exit}'",
    "tail -f app.log | awk '/ERROR/{n++} /done/{exit} END{print n}'",
    "tail -f app.log | awk 'BEGIN{print \"watching\"} /done/{print; exit}'",
    "tail -f app.log | awk '/ERROR/{print > \"errors.log\"} /done/{exit}'",
    "tail -f app.log | awk '{ if (/ready/) { print; exit } }'",
    "tail -f app.log | sed -un '/ERROR/p; /done/q'",
    "tail -f app.log | sed -n '/ready/p;/ready/q'",
    "tail -f app.log | sed -n '5{p;q}'",
    "tail -f app.log | sed 1q",
    // These end by themselves.
    "dmesg | grep -i xid",
    "ping -c 3 example.com | grep -v time=",
    "tcpdump -c 10 port 53 | grep example",
    "vmstat 1 5 | awk '{ print $4 }'",
    "vmstat -s | grep used",
    "iostat -x | grep nvme",
    "top -b -n 1 | grep python",
    "top -bn1 | head -5",
    "adb logcat -d | grep -i crash",
    "for ((i = 0; i < 3; i++)); do date; done | cut -c1-10",
    "while [ -f lock ]; do sleep 5; done | cut -c1-10",
    "for ((;;)); do date; [ -f stop ] && break; sleep 5; done | cut -c1-10",
    "tail -f app.log | awk '/ready/ { print \"up\"; found = 1; exit }'",
    "tail -f app.log | tail -n 1 other.log",
    "timeout 60 tail -f app.log | tail -5",
    "tail -f app.log | python3 -uc 'import sys; [print(l) for l in sys.stdin]'",
    "tail -f app.log | PYTHONUNBUFFERED=1 python3 -c 'import sys; [print(l) for l in sys.stdin]'",
    "tail -f app.log | env PYTHONUNBUFFERED=1 python3 -c 'import sys; [print(l) for l in sys.stdin]'",
    "tail -f app.log | python3 -c 'import sys; [print(l, flush=True) for l in sys.stdin]'",
    "tail -f app.log | python3 -c 'import sys; print(sys.stdin.readline())'",
    "tail -f app.log | python3 filter.py",
    "tail -f app.log | stdbuf -oL head -20",
    'while read -r line; do echo "$line"; done < <(tail -n0 -F app.log | grep --line-buffered error)',
    'while read -r line; do echo "$line"; done < <(sort names.txt | uniq)',
    'while read -r line; do echo "$line"; done < app.log; echo ok | cut -c1-2',
    '(tail -f /dev/null > /dev/null & pid=$!; echo ready; kill "$pid"; wait "$pid" || :) | cut -c1-80',
  ])("accepts %s", (command) => {
    expect(monitorBufferingProblem(command)).toBeUndefined();
  });

  it.each([
    "tail -f app.log | stdbuf -oL python3 -c 'import sys; [print(l) for l in sys.stdin]'",
    "tail -f app.log | stdbuf -oL perl -pe s/a/b/",
    "tail -f app.log | stdbuf -oL rg error",
    "tail -f app.log | stdbuf -oL sort",
  ])("says that stdbuf does not help in %s", (command) => {
    expect(monitorBufferingProblem(command)).toMatch(/`stdbuf` has no effect on this/);
  });

  it("knows what stdbuf does to the coreutils written in Rust", () => {
    const rust = (command: string) => monitorBufferingProblem(command, { rustCoreutils: true });
    for (const filter of ["cut -c1-80", "head -20", "uniq", "fold -w 80", "nl"]) {
      expect(rust(`tail -f app.log | stdbuf -oL ${filter}`)).toContain("`stdbuf` has no effect");
      expect(monitorBufferingProblem(`tail -f app.log | stdbuf -oL ${filter}`)).toBeUndefined();
      // Another computer has its own tools.
      expect(rust(`ssh host 'tail -f app.log | stdbuf -oL ${filter}'`)).toBeUndefined();
      expect(rust(`bash -c 'tail -f app.log | stdbuf -oL ${filter}'`)).toBeDefined();
    }
    expect(rust("tail -f app.log | stdbuf -oL grep error")).toBeUndefined();
    expect(rust("tail -f app.log | stdbuf -oL head -1")).toBeUndefined();
    expect(rust("tail -f app.log | cut -c1-80")).not.toContain("stdbuf");
    expect(rust("tail -f app.log | tr a b")).toBeUndefined();
    expect(monitorBufferingProblem("tail -f app.log | tr a b")).toBeDefined();
  });

  it("stays fast on adversarial input", () => {
    const spent = startCpuTimer();
    monitorBufferingProblem(`echo ${"tail ".repeat(1600)}-${"f".repeat(1600)}!`);
    monitorBufferingProblem(`tail -f x | ${"( ".repeat(5000)}cut`);
    monitorBufferingProblem(`${"'".repeat(20001)} | cut`);
    for (const odd of [
      " ",
      "q",
      "{",
      "{q",
      "p",
      "1p;",
      "print ",
      "print>",
      "{print;",
      "}",
      "print;exit;",
    ]) {
      const long = odd.repeat(40_000 / odd.length);
      monitorBufferingProblem(`tail -f x | sed '1q;${long}x'`);
      monitorBufferingProblem(`tail -f x | awk '/x/{exit} {${long}x'`);
    }
    expect(spent()).toBeLessThan(500);
  });
});
