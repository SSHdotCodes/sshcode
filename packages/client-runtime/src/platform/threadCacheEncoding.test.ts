import { it } from "@effect/vitest";
import { expect } from "vite-plus/test";
import * as Effect from "effect/Effect";
import { makeThreadCacheWriteOrder } from "./threadCacheEncoding.ts";

it.effect("invalidates yielding saves per thread and environment", () =>
  Effect.sync(() => {
    const order = makeThreadCacheWriteOrder();
    const first = order.beginSave("env", "thread");
    const other = order.beginSave("other", "thread");
    const next = order.beginSave("env", "thread");
    expect(first()).toBe(false);
    expect(next()).toBe(true);
    order.removeThread("env", "thread");
    expect(next()).toBe(false);
    const again = order.beginSave("env", "thread");
    order.clearEnvironment("env");
    expect(again()).toBe(false);
    expect(other()).toBe(true);
  }),
);
