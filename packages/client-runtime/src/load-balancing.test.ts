import type { HostResourcesSnapshot } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { chooseLoadBalancedEnvironment } from "./load-balancing.ts";

const now = 10_000;

function resources(over: Partial<HostResourcesSnapshot> = {}): HostResourcesSnapshot {
  return {
    sampledAt: 1_000,
    cpuUtilization: 0.5,
    cpuCount: 8,
    availableMemoryBytes: 5_000,
    totalMemoryBytes: 10_000,
    ...over,
  };
}

describe("chooseLoadBalancedEnvironment", () => {
  it("returns null with no candidates or no usable resources", () => {
    expect(chooseLoadBalancedEnvironment([], now)).toBeNull();
    expect(
      chooseLoadBalancedEnvironment(
        [{ environmentId: "a", resources: null, weight: 1 }],
        now,
      ),
    ).toBeNull();
  });

  it("selects a valid candidate and prefers the highest score", () => {
    expect(
      chooseLoadBalancedEnvironment(
        [{ environmentId: "a", resources: resources(), weight: 1 }],
        now,
      ),
    ).toBe("a");
    expect(
      chooseLoadBalancedEnvironment(
        [
          { environmentId: "a", resources: resources(), weight: 1 },
          { environmentId: "b", resources: resources({ cpuUtilization: 0.1 }), weight: 1 },
        ],
        now,
      ),
    ).toBe("b");
  });

  it("keeps the first candidate on a tie and lets weight break it", () => {
    expect(
      chooseLoadBalancedEnvironment(
        [
          { environmentId: "a", resources: resources(), weight: 1 },
          { environmentId: "b", resources: resources(), weight: 1 },
        ],
        now,
      ),
    ).toBe("a");
    expect(
      chooseLoadBalancedEnvironment(
        [
          { environmentId: "a", resources: resources(), weight: 1 },
          { environmentId: "b", resources: resources(), weight: 2 },
        ],
        now,
      ),
    ).toBe("b");
  });

  it("scores by weight, cpu count, free cpu and free memory", () => {
    // a: 2 * 8 * (1 - 0.5) * 0.5 = 4; b: 1 * 4 * (1 - 0.25) * 0.8 = 2.4
    expect(
      chooseLoadBalancedEnvironment(
        [
          {
            environmentId: "a",
            resources: resources({
              cpuUtilization: 0.5,
              cpuCount: 8,
              availableMemoryBytes: 5_000,
              totalMemoryBytes: 10_000,
            }),
            weight: 2,
          },
          {
            environmentId: "b",
            resources: resources({
              cpuUtilization: 0.25,
              cpuCount: 4,
              availableMemoryBytes: 8_000,
              totalMemoryBytes: 10_000,
            }),
            weight: 1,
          },
        ],
        now,
      ),
    ).toBe("a");
  });

  it("skips snapshots that are stale or from the far future", () => {
    expect(
      chooseLoadBalancedEnvironment(
        [{ environmentId: "a", resources: resources({ sampledAt: now - 15_001 }), weight: 1 }],
        now,
      ),
    ).toBeNull();
    expect(
      chooseLoadBalancedEnvironment(
        [{ environmentId: "a", resources: resources({ sampledAt: now - 15_000 }), weight: 1 }],
        now,
      ),
    ).toBe("a");
    expect(
      chooseLoadBalancedEnvironment(
        [{ environmentId: "a", resources: resources({ sampledAt: now + 5_001 }), weight: 1 }],
        now,
      ),
    ).toBeNull();
    expect(
      chooseLoadBalancedEnvironment(
        [{ environmentId: "a", resources: resources({ sampledAt: now + 5_000 }), weight: 1 }],
        now,
      ),
    ).toBe("a");
  });

  it("prefers the client receipt time over the snapshot time", () => {
    expect(
      chooseLoadBalancedEnvironment(
        [
          {
            environmentId: "a",
            resources: resources({ sampledAt: 0 }),
            receivedAt: now,
            weight: 1,
          },
        ],
        now,
      ),
    ).toBe("a");
    expect(
      chooseLoadBalancedEnvironment(
        [
          {
            environmentId: "a",
            resources: resources(),
            receivedAt: now - 20_000,
            weight: 1,
          },
        ],
        now,
      ),
    ).toBeNull();
  });

  it("skips hosts with unknown or saturated cpu", () => {
    expect(
      chooseLoadBalancedEnvironment(
        [{ environmentId: "a", resources: resources({ cpuUtilization: null }), weight: 1 }],
        now,
      ),
    ).toBeNull();
    expect(
      chooseLoadBalancedEnvironment(
        [{ environmentId: "a", resources: resources({ cpuUtilization: 0.95 }), weight: 1 }],
        now,
      ),
    ).toBeNull();
    expect(
      chooseLoadBalancedEnvironment(
        [{ environmentId: "a", resources: resources({ cpuUtilization: 0.949 }), weight: 1 }],
        now,
      ),
    ).toBe("a");
  });

  it("skips hosts with no cpu or memory capacity", () => {
    expect(
      chooseLoadBalancedEnvironment(
        [{ environmentId: "a", resources: resources({ totalMemoryBytes: 0 }), weight: 1 }],
        now,
      ),
    ).toBeNull();
    expect(
      chooseLoadBalancedEnvironment(
        [{ environmentId: "a", resources: resources({ cpuCount: 0 }), weight: 1 }],
        now,
      ),
    ).toBeNull();
  });

  it("skips hosts with almost no memory available", () => {
    expect(
      chooseLoadBalancedEnvironment(
        [
          {
            environmentId: "a",
            resources: resources({ availableMemoryBytes: 500, totalMemoryBytes: 10_000 }),
            weight: 1,
          },
        ],
        now,
      ),
    ).toBeNull();
    expect(
      chooseLoadBalancedEnvironment(
        [
          {
            environmentId: "a",
            resources: resources({ availableMemoryBytes: 600, totalMemoryBytes: 10_000 }),
            weight: 1,
          },
        ],
        now,
      ),
    ).toBe("a");
  });

  it("skips non-positive or non-finite weights", () => {
    for (const weight of [0, -1, NaN, Infinity]) {
      expect(
        chooseLoadBalancedEnvironment(
          [{ environmentId: "a", resources: resources(), weight }],
          now,
        ),
      ).toBeNull();
    }
  });

  it("ignores bad candidates when a good one is present", () => {
    expect(
      chooseLoadBalancedEnvironment(
        [
          { environmentId: "bad", resources: resources({ cpuUtilization: null }), weight: 1 },
          { environmentId: "good", resources: resources(), weight: 1 },
        ],
        now,
      ),
    ).toBe("good");
  });
});
