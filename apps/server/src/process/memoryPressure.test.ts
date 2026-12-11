import { assert, describe, it } from "@effect/vitest";

import {
  evaluateDarwinMemoryPressure,
  evaluateLinuxMemoryPressure,
  parseDarwinMemoryPressureLevel,
  parseLinuxBoxRoomBytes,
  parseLinuxHostRoomBytes,
  parseLinuxPsiFullAvg10,
} from "./memoryPressure.ts";

const GIB = 1024 ** 3;

describe("memoryPressure", () => {
  it("parses Linux PSI, host room, and box room matching memory-guard.py", () => {
    const psi = [
      "some avg10=12.40 avg60=3.10 avg300=1.00 total=100",
      "full avg10=9.25 avg60=2.50 avg300=0.80 total=50",
    ].join("\n");
    assert.equal(parseLinuxPsiFullAvg10(psi), 9.25);

    const vmstat = [
      "nr_free_pages 1000",
      "nr_inactive_file 2000",
      "nr_active_file 500",
      "nr_dirty 10",
    ].join("\n");
    assert.equal(parseLinuxHostRoomBytes(vmstat, 4096), 3500 * 4096);

    const cgroupStat = [
      "anon 4294967296",
      "inactive_file 1073741824",
      "active_file 536870912",
    ].join("\n");
    assert.equal(
      parseLinuxBoxRoomBytes(String(10 * GIB), String(9 * GIB), cgroupStat),
      1 * GIB + 1073741824 + 536870912,
    );
    assert.isNull(parseLinuxBoxRoomBytes("max\n", String(9 * GIB), cgroupStat));
  });

  it("triggers Linux memory pressure only when PSI >= 8% AND host < 12 GiB or box < 4 GiB", () => {
    // High PSI with plenty of reclaimable cache (e.g. model load): NOT pressure.
    assert.isNull(
      evaluateLinuxMemoryPressure({
        psiFullAvg10: 18.0,
        hostRoomBytes: 97 * GIB,
        boxRoomBytes: 20 * GIB,
      }),
    );

    // Low host room but no PSI stall: NOT pressure.
    assert.isNull(
      evaluateLinuxMemoryPressure({
        psiFullAvg10: 3.5,
        hostRoomBytes: 4 * GIB,
        boxRoomBytes: 1 * GIB,
      }),
    );

    // High PSI + unreadable memory figures: fails closed (NOT pressure).
    assert.isNull(
      evaluateLinuxMemoryPressure({
        psiFullAvg10: 15.0,
        hostRoomBytes: null,
        boxRoomBytes: null,
      }),
    );

    // High PSI + host room < 12 GiB: real pressure.
    const hostShort = evaluateLinuxMemoryPressure({
      psiFullAvg10: 11.4,
      hostRoomBytes: 8.5 * GIB,
      boxRoomBytes: 10 * GIB,
    });
    assert.isNotNull(hostShort);
    assert.include(hostShort?.reason ?? "", "11.4%");
    assert.include(hostShort?.reason ?? "", "8.5 GiB");

    // High PSI + box room < 4 GiB: real pressure.
    const boxShort = evaluateLinuxMemoryPressure({
      psiFullAvg10: 8.0,
      hostRoomBytes: 40 * GIB,
      boxRoomBytes: 2.5 * GIB,
    });
    assert.isNotNull(boxShort);
    assert.include(boxShort?.reason ?? "", "8.0%");
    assert.include(boxShort?.reason ?? "", "2.5 GiB");
  });

  it("evaluates macOS kern.memorystatus_vm_pressure_level (1 normal, 2 warn, 4 critical)", () => {
    assert.equal(parseDarwinMemoryPressureLevel("1\n"), 1);
    assert.equal(parseDarwinMemoryPressureLevel("2\n"), 2);
    assert.equal(parseDarwinMemoryPressureLevel("4\n"), 4);
    assert.isNull(parseDarwinMemoryPressureLevel("invalid"));

    assert.isNull(evaluateDarwinMemoryPressure(1));
    assert.isNull(evaluateDarwinMemoryPressure(null));

    const warn = evaluateDarwinMemoryPressure(2);
    assert.isNotNull(warn);
    assert.include(warn?.reason ?? "", "warn");

    const critical = evaluateDarwinMemoryPressure(4);
    assert.isNotNull(critical);
    assert.include(critical?.reason ?? "", "critical");
  });
});
