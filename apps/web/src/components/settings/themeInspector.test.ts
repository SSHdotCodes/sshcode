// @effect-diagnostics nodeBuiltinImport:off - the test reads the stylesheet.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";

import { getThemeColorVariable } from "../../themePalette";
import {
  changedThemePaintKinds,
  themeRoleFromUtilityClass,
  type ThemePaintSnapshot,
} from "./themeInspector";

const WHITE_PAINT: ThemePaintSnapshot = {
  background: "rgb(255, 255, 255)\nnone",
  border: "rgb(255, 255, 255)\nnone",
  foreground: "rgb(255, 255, 255)\nnone",
};

describe("changedThemePaintKinds", () => {
  it("does not match an identical hardcoded color", () => {
    expect(changedThemePaintKinds(WHITE_PAINT, { ...WHITE_PAINT })).toEqual([]);
  });

  it("reports only paint that changed with the probed token", () => {
    expect(
      changedThemePaintKinds(WHITE_PAINT, {
        ...WHITE_PAINT,
        background: "rgb(1, 254, 167)\nnone",
        foreground: "rgb(1, 254, 167)\nnone",
      }),
    ).toEqual(["background", "foreground"]);
  });
});

describe("themeRoleFromUtilityClass", () => {
  it("maps semantic utilities to their actual palette role", () => {
    expect(themeRoleFromUtilityClass("text-foreground", "foreground")).toBe("text");
    expect(themeRoleFromUtilityClass("text-muted-foreground", "foreground")).toBe(
      "mutedForeground",
    );
    expect(themeRoleFromUtilityClass("bg-primary/90", "background")).toBe("messageAction");
    expect(themeRoleFromUtilityClass("ring-ring", "border")).toBe("focus");
  });

  // An unknown name does not reach the exact probe: a click then picks the parent's color.
  it("knows every color utility that is one palette color", () => {
    const styles = NodeFS.readFileSync(
      NodePath.join(import.meta.dirname, "../../index.css"),
      "utf8",
    );
    const palette = new Map(
      [...styles.matchAll(/^\s*--([\w-]+):\s*var\((--app-theme-[\w-]+)\);/gm)].map(
        ([, name, variable]) => [name!, variable!] as const,
      ),
    );
    const colors = [
      ...styles.matchAll(/^\s*--color-([\w-]+):\s*var\(--(?:contrast-)?([\w-]+)\);/gm),
    ].flatMap(([, name, source]) => {
      const variable = palette.get(source!);
      return variable === undefined ? [] : [{ name: name!, variable }];
    });
    expect(colors.length).toBeGreaterThan(35);
    const known = colors.map(({ name }) => {
      const role = themeRoleFromUtilityClass(`bg-${name}`, "background");
      return { name, variable: role && getThemeColorVariable(role) };
    });
    expect(known).toEqual(colors);
  });

  it("does not infer hardcoded or potentially inactive colors", () => {
    expect(themeRoleFromUtilityClass("bg-white", "background")).toBeNull();
    expect(themeRoleFromUtilityClass("hover:bg-accent", "background")).toBeNull();
  });
});
