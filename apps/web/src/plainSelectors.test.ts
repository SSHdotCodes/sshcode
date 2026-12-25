// @vitest-environment jsdom
import { describe, expect, it } from "vite-plus/test";

import { plainSelector, plainSelectors } from "../vite/plainSelectors";

describe("plainSelector", () => {
  it.each([
    [String.raw`:is(.\*\:flex-1>*)`, [String.raw`.\*\:flex-1>*`]],
    [String.raw`:is(.\*\*\:x *)[data-slot=item]`, [String.raw`.\*\*\:x [data-slot=item]`]],
    [":is(.a>*):not(:first-child):before", [".a>:not(:first-child):before"]],
    [":is(.a:is(.dark,.dark *)>*):last-child", [".a:is(.dark,.dark *)>:last-child"]],
    [":where(.space>:not(:last-child))", [":where(.space)>:where(:not(:last-child))"]],
    [":is(button.a,a.a):hover", ["button.a:hover", "a.a:hover"]],
    [":is(html[data-x=one],html[data-x=two])", ["html[data-x=one]", "html[data-x=two]"]],
  ])("writes %s without its wrapper", (selector, plain) => {
    expect(plainSelector(selector)).toEqual(plain);
  });

  it.each([
    // The weaker part would lose the priority the stronger one lends it.
    ":is(button.a,.b.c):hover",
    // A browser that cannot read one part drops only that part.
    ":is(.a,.b:future-state)",
    ".x :is(.a>*)",
    ":is(.a>.b):hover",
    ":where(.a,.b)>*",
  ])("leaves %s as it is", (selector) => {
    expect(plainSelector(selector)).toEqual([selector]);
  });

  it("matches the same elements", () => {
    document.body.innerHTML = `<div class="a dark"><p class="b"><i data-x="1"></i><i></i></p>
      <button class="b"></button><a class="b"></a></div><section class="a"><p></p></section>`;
    const found = (selector: string) => [...document.querySelectorAll(selector)];
    for (const selector of [
      ":is(.a>*)",
      ":is(.a *)[data-x]",
      ":is(.a>*):not(:last-child)",
      ":where(.a>:not(:last-child))",
      ":where(.a p>*)",
      ":is(.a.dark *):first-child",
      ":is(button.b,a.b):not(:first-child)",
    ]) {
      expect(found(selector).length, selector).toBeGreaterThan(0);
      expect(plainSelector(selector), selector).not.toEqual([selector]);
      expect(found(plainSelector(selector).join(",")), selector).toEqual(found(selector));
    }
  });
});

describe("plainSelectors", () => {
  it("rewrites rules, also inside layers and conditions, and nothing else", () => {
    expect(
      plainSelectors(
        `/*! {:is(.a>*){} */@layer utilities{:is(.a>*){color:red}@media (width>=1px){.b,:is(.c *){content:":is(.a>*){"}}}@keyframes x{0%{top:0}}`,
      ),
    ).toBe(
      `/*! {:is(.a>*){} */@layer utilities{.a>*{color:red}@media (width>=1px){.b,.c *{content:":is(.a>*){"}}}@keyframes x{0%{top:0}}`,
    );
  });

  it("leaves rules inside another rule alone: there the wrapper stands below it", () => {
    const css = `.x{color:red;:is(.a>*){color:blue}@media print{:is(.a>*){color:green}}}`;
    expect(plainSelectors(css)).toBe(css);
  });
});
