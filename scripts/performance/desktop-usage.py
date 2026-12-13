"""Sample the running macOS app without reading arguments, titles or application data.

Run python3 scripts/performance/desktop-usage.py every minute, appending stdout to
a scratch file. Pass that file as --report to summarize consecutive samples.
Idle means no local input during the interval. Remote work can still be active.
"""

import argparse
import ctypes
import json
import math
import re
import subprocess
import time
from collections import defaultdict
from pathlib import Path


class Usage(ctypes.Structure):
    """Darwin rusage_info_v0, from sys/resource.h."""

    _fields_ = [("uuid", ctypes.c_uint8 * 16)] + [
        (name, ctypes.c_uint64)
        for name in (
            "user", "system", "idle_wakes", "interrupts", "pageins",
            "wired", "resident", "footprint", "started", "exited",
        )
    ]


def capture(bundle):
    lib = ctypes.CDLL("/usr/lib/libproc.dylib")
    timebase = (ctypes.c_uint32 * 2)()
    if ctypes.CDLL(None).mach_timebase_info(timebase):
        raise RuntimeError("Mach timebase unavailable")
    seconds_per_tick = timebase[0] / timebase[1] / 1e9
    rows = subprocess.check_output(["/bin/ps", "-axo", "pid=,comm="], text=True)
    processes = {}
    for row in rows.splitlines():
        parts = row.strip().split(maxsplit=1)
        if len(parts) != 2 or not parts[1].startswith(str(bundle) + "/Contents/"):
            continue
        usage = Usage()
        if lib.proc_pid_rusage(int(parts[0]), 0, ctypes.byref(usage)):
            continue  # The process can exit during the sample.
        processes[f"{parts[0]}-{usage.started}"] = {
            "cpu": (usage.user + usage.system) * seconds_per_tick,
            "idleWakes": usage.idle_wakes,
            "interrupts": usage.interrupts,
            "footprint": usage.footprint,
        }
    if not processes:
        raise RuntimeError("No readable processes for the requested app bundle")
    hid = subprocess.check_output(
        ["/usr/sbin/ioreg", "-r", "-c", "IOHIDSystem", "-d", "1"], text=True
    )
    idle = re.search(r'"HIDIdleTime"\s*=\s*(\d+)', hid)
    return {
        "at": time.monotonic(),
        "idleSeconds": int(idle[1]) / 1e9 if idle else None,
        "processes": processes,
    }


def intervals(samples):
    for before, after in zip(samples, samples[1:]):
        duration = after["at"] - before["at"]
        old, new = before["processes"], after["processes"]
        common = old.keys() & new.keys()
        if duration <= 0 or not common:
            continue

        # Counters of new or exited processes cannot describe a whole interval.
        def rate(key):
            return sum(new[p][key] - old[p][key] for p in common) / duration

        idle = after["idleSeconds"]
        yield {
            "seconds": duration,
            "inputIdle": idle is not None and idle >= duration,
            "processChange": old.keys() != new.keys(),
            "cpuPercent": rate("cpu") * 100,
            "idleWakesPerSecond": rate("idleWakes"),
            "interruptsPerSecond": rate("interrupts"),
            "footprintMiB": sum(p["footprint"] for p in new.values()) / 2**20,
        }


def report(samples):
    groups = defaultdict(list)
    for row in intervals(samples):
        groups["all"].append(row)
        if row["inputIdle"] and not row["processChange"]:
            groups["noLocalInputStableProcesses"].append(row)
    if not groups:
        raise ValueError("Need at least two samples with a shared process")
    for group, rows in groups.items():
        stats = {"group": group, "n": len(rows), "seconds": round(sum(r["seconds"] for r in rows))}
        stats["changedProcessSets"] = sum(row["processChange"] for row in rows)
        for key in ("cpuPercent", "idleWakesPerSecond", "interruptsPerSecond", "footprintMiB"):
            values = sorted(row[key] for row in rows)
            stats[key] = {
                f"p{p}": round(values[math.ceil(len(values) * p / 100) - 1], 2) for p in (50, 90)
            }
        print(json.dumps(stats))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bundle", type=Path, default=Path("/Applications/SSHCode.app"))
    parser.add_argument("--report", type=Path)
    args = parser.parse_args()
    if args.report:
        report([json.loads(line) for line in args.report.read_text().splitlines() if line.strip()])
    else:
        print(json.dumps(capture(args.bundle.resolve())))
