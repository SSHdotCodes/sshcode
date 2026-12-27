import { expect, it, vi } from "vite-plus/test";

it("keeps one set of Git options when each VM loads the test setup", async () => {
  const count = Number(process.env.GIT_CONFIG_COUNT);
  const options = Array.from({ length: count }, (_, index) => [
    process.env[`GIT_CONFIG_KEY_${index}`],
    process.env[`GIT_CONFIG_VALUE_${index}`],
  ]);
  expect(options).toContainEqual(["maintenance.auto", "false"]);
  vi.resetModules();
  await import("./quietGit.ts");
  expect(Number(process.env.GIT_CONFIG_COUNT)).toBe(count);

  // A different last entry takes precedence, so the setup must run again.
  process.env[`GIT_CONFIG_VALUE_${count - 1}`] = "all";
  vi.resetModules();
  await import("./quietGit.ts");
  const last = Number(process.env.GIT_CONFIG_COUNT) - 1;
  expect(process.env[`GIT_CONFIG_KEY_${last}`]).toBe("core.fsync");
  expect(process.env[`GIT_CONFIG_VALUE_${last}`]).toBe("none");
});
