import type { Vitest } from "@effect/vitest";
import type { TestOptions } from "vite-plus/test";

type Register = (name: string, self: never, timeout?: number | TestOptions) => void;

const concurrent =
  (register: Register): Register =>
  (name, self, timeout) =>
    register(name, self, {
      ...(typeof timeout === "number" ? { timeout } : timeout),
      concurrent: true,
    });

const concurrentTester = <T extends Vitest.Tester<never>>(tester: T): T =>
  Object.assign(concurrent(tester), {
    skip: concurrent(tester.skip),
    only: concurrent(tester.only),
    fails: concurrent(tester.fails),
    skipIf: (condition: unknown) => concurrent(tester.skipIf(condition)),
    runIf: (condition: unknown) => concurrent(tester.runIf(condition)),
    each: (cases: ReadonlyArray<never>) => concurrent(tester.each(cases)),
    prop: tester.prop,
  }) as unknown as T;

/**
 * An `it` whose effect tests run side by side, five at a time. For files whose tests mostly wait
 * for other programs, such as one Git command after another, each in a folder of its own.
 *
 * Register a test with the original `it` when it moves a clock the others share, or changes
 * something of the whole process, such as its environment: nothing else of its `describe` runs
 * beside it, and one `describe` runs after another.
 */
export const sideBySide = <I extends { readonly effect: Vitest.Tester<never> }>(it: I): I =>
  new Proxy(it, {
    get(target, key, receiver) {
      const value: unknown = Reflect.get(target, key, receiver);
      return key === "effect" || key === "live"
        ? concurrentTester(value as Vitest.Tester<never>)
        : value;
    },
  });
