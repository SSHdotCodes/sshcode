import { describe, expect, it } from "vite-plus/test";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts";
import {
  compileResolvedKeybindingsConfig,
  DEFAULT_RESOLVED_KEYBINDINGS,
  parseKeybindingShortcut,
} from "@t3tools/shared/keybindings";

import { resolveShortcutCommand } from "../../keybindings";
import {
  buildKeybindingRows,
  buildKeybindingCommandOptions,
  buildWhenVariableOptions,
  commandLabel,
  groupKeybindingRows,
  keybindingConflictLabels,
  keybindingForOtherComputer,
  keybindingFromKeyboardEvent,
  newWhenCondition,
  parseWhenExpressionDraft,
  shortcutKeycaps,
  shortcutToKeybindingInput,
  unknownWhenVariables,
  whenAstToExpression,
  whenNodeRemoveLabel,
  whenLabel,
} from "./KeybindingsSettings.logic";

describe("KeybindingsSettings.logic", () => {
  it("finds shortcuts by their visible condition as well as the exact editor expression", () => {
    const find = (query: string) =>
      buildKeybindingRows(DEFAULT_RESOLVED_KEYBINDINGS, query, "MacIntel").map(
        (row) => row.command,
      );
    expect(find("outside the terminal")).toContain("commandPalette.toggle");
    expect(find("outside the terminal")).not.toContain("terminal.split");
    expect(find("!terminalFocus")).toContain("commandPalette.toggle");
    expect(find("model picker closed")).toContain("thread.jump.1");
    expect(find("model picker closed")).not.toContain("modelPicker.jump.1");
  });

  it("keeps custom combinations exact and distinguishes disabled shortcuts", () => {
    expect(whenLabel("")).toBe("Always");
    expect(whenLabel("false")).toBe("Never");
    expect(whenLabel("previewFocus && isDesktop")).toBe("Desktop · in the browser panel");
    expect(whenLabel("terminalFocus || draftThreadRoute")).toBe(
      "terminalFocus || draftThreadRoute",
    );
  });

  it("adds on a second computer only when it did not show the replaced shortcut", () => {
    const original = { key: "mod+shift+j", command: "terminal.toggle" } as const;
    const next = { key: "mod+alt+j", command: original.command };
    const edit = { ...next, replace: original };
    expect(keybindingForOtherComputer(edit, compileResolvedKeybindingsConfig([original]))).toEqual(
      edit,
    );
    expect(
      keybindingForOtherComputer(
        edit,
        compileResolvedKeybindingsConfig([{ ...original, key: "mod+m" }]),
      ),
    ).toEqual(next);
  });

  it("lists composer, provider, and pull request commands with editable defaults", () => {
    const rows = buildKeybindingRows(DEFAULT_RESOLVED_KEYBINDINGS, "");
    for (const command of [
      "composer.sendAlternate",
      "composer.sendBackground",
      "thread.steerQueuedMessage",
      "thread.editQueuedMessage",
      "composer.host",
      "composer.effort",
      "composer.mode",
      "composer.workspace",
      "composer.branch",
      "composer.previousWorktree",
      "modelPicker.previousProvider",
      "modelPicker.nextProvider",
      "thread.copyReference",
      "thread.nextUnread",
      "thread.previousUnread",
      "pullRequest.copyNumber",
    ]) {
      expect(rows.find((row) => row.command === command)).toMatchObject({
        source: "Default",
        conflicts: [],
      });
    }
  });
  it("finds the editable shortcut for sending the first queued message", () => {
    expect(buildKeybindingRows(DEFAULT_RESOLVED_KEYBINDINGS, "first queued")).toContainEqual(
      expect.objectContaining({
        command: "thread.steerQueuedMessage",
        key: "mod+shift+enter",
      }),
    );
  });
  it.each(["pu", "pull request", "copy link", "thread id", "chat id"])(
    "finds the copy link shortcut with %s",
    (query) => {
      const rows = buildKeybindingRows(DEFAULT_RESOLVED_KEYBINDINGS, query);
      expect(rows).toContainEqual(
        expect.objectContaining({ command: "thread.copyReference", key: "mod+shift+c" }),
      );
    },
  );
  it.each([
    ["MacIntel", "⌘K"],
    ["MacIntel", "cmd+k"],
    ["MacIntel", "command k"],
    ["Linux x86_64", "ctrl+k"],
    ["Linux x86_64", "Control K"],
  ])("finds the command palette on %s by its keys, written %s", (platform, query) => {
    const commands = (platformName: string) =>
      buildKeybindingRows(DEFAULT_RESOLVED_KEYBINDINGS, query, platformName).map(
        (row) => row.command,
      );
    expect(commands(platform)).toContain("commandPalette.toggle");
    // The same keys on the other kind of computer are another shortcut.
    expect(commands(platform === "MacIntel" ? "Linux x86_64" : "MacIntel")).not.toContain(
      "commandPalette.toggle",
    );
  });
  it("takes the keys of a shortcut in any order and shows nothing for unused ones", () => {
    const find = (query: string) =>
      buildKeybindingRows(DEFAULT_RESOLVED_KEYBINDINGS, query, "MacIntel").map(
        (row) => row.command,
      );
    expect(find("shift+cmd+c")).toContain("thread.copyReference");
    expect(find("⇧⌘C")).toEqual(find("shift+cmd+c"));
    expect(find("cmd+f19")).toEqual([]);
  });
  it("groups rows by command area in page order and drops empty groups", () => {
    const groups = groupKeybindingRows(buildKeybindingRows(DEFAULT_RESOLVED_KEYBINDINGS, ""));
    expect(groups.map((group) => group.title)).toEqual([
      "Navigation",
      "Chats",
      "Composer",
      "Terminal",
      "Preview & diff",
      "Appearance",
      "Other",
    ]);
    const composer = groups.find((group) => group.id === "composer");
    expect(composer?.rows.map((row) => row.command)).toEqual(
      expect.arrayContaining(["composer.host", "modelPicker.toggle"]),
    );
    expect(groupKeybindingRows(buildKeybindingRows(DEFAULT_RESOLVED_KEYBINDINGS, "split"))).toEqual(
      [expect.objectContaining({ id: "terminal" })],
    );
  });
  it("orders Usage bindings and command choices like the page", () => {
    const expected = [
      "usage.open",
      "usage.cost",
      "usage.tokens",
      "usage.limits",
      "usage.period.day",
      "usage.period.week",
      "usage.period.month",
      "usage.period.quarter",
    ];
    // The order must not depend on the order of the configured bindings.
    for (const bindings of [
      DEFAULT_RESOLVED_KEYBINDINGS,
      DEFAULT_RESOLVED_KEYBINDINGS.toReversed(),
    ]) {
      expect(buildKeybindingRows(bindings, "usage").map((row) => row.command)).toEqual(expected);
      expect(
        buildKeybindingCommandOptions(bindings).filter((command) => command.startsWith("usage.")),
      ).toEqual(expected);
    }
  });

  it("builds searchable rows with readable key and when values", () => {
    const rows = buildKeybindingRows(
      [
        {
          command: "terminal.toggle",
          shortcut: {
            key: "j",
            modKey: true,
            metaKey: false,
            ctrlKey: false,
            altKey: false,
            shiftKey: false,
          },
          whenAst: {
            type: "not",
            node: { type: "identifier", name: "terminalFocus" },
          },
        },
      ] satisfies ResolvedKeybindingsConfig,
      "terminal",
    );

    expect(rows).toEqual([
      expect.objectContaining({
        command: "terminal.toggle",
        key: "mod+j",
        when: "!terminalFocus",
        defaultKey: "mod+j",
        defaultWhen: "",
        source: "Custom",
      }),
    ]);
  });

  it("records and runs Option+Space when macOS types a non-breaking space", () => {
    const event = {
      key: "\u00a0",
      code: "Space",
      metaKey: false,
      ctrlKey: false,
      altKey: true,
      shiftKey: false,
    };
    expect(keybindingFromKeyboardEvent(event, "MacIntel")).toBe("alt+space");
    const bindings = compileResolvedKeybindingsConfig([{ command: "chat.new", key: "alt+space" }]);
    expect(resolveShortcutCommand(event, bindings, { platform: "MacIntel" })).toBe("chat.new");
    expect(
      resolveShortcutCommand({ ...event, altKey: false, key: " " }, bindings, {
        platform: "MacIntel",
      }),
    ).toBeNull();
  });

  it("records the letter for its macOS Option glyph and preserves other layout keys", () => {
    const event = {
      key: "π",
      code: "KeyP",
      metaKey: false,
      ctrlKey: false,
      altKey: true,
      shiftKey: false,
    };
    expect(keybindingFromKeyboardEvent(event, "MacIntel")).toBe("alt+p");
    expect(keybindingFromKeyboardEvent({ ...event, code: "KeyO" }, "MacIntel")).toBe("alt+π");
    expect(keybindingFromKeyboardEvent(event, "Win32")).toBe("alt+π");
  });

  it("captures platform-specific mod shortcuts", () => {
    expect(
      keybindingFromKeyboardEvent(
        { key: "K", code: "KeyK", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true },
        "MacIntel",
      ),
    ).toBe("mod+shift+k");
    expect(
      keybindingFromKeyboardEvent(
        { key: "K", code: "KeyK", metaKey: false, ctrlKey: true, altKey: false, shiftKey: true },
        "Win32",
      ),
    ).toBe("mod+shift+k");
  });

  it.each([
    ["k", "KeyK", "k"],
    ["Tab", "Tab", "tab"],
    ["F5", "F5", "f5"],
  ])("captures %s without a modifier", (key, code, expected) => {
    const noModifiers = { metaKey: false, ctrlKey: false, altKey: false, shiftKey: false };
    expect(keybindingFromKeyboardEvent({ key, code, ...noModifiers }, "MacIntel")).toBe(expected);
  });

  it("waits for a key when only a modifier is pressed", () => {
    expect(
      keybindingFromKeyboardEvent(
        {
          key: "Meta",
          code: "MetaLeft",
          metaKey: true,
          ctrlKey: false,
          altKey: false,
          shiftKey: false,
        },
        "MacIntel",
      ),
    ).toBeNull();
  });

  it.each([
    ["@", "Digit2", "mod+shift+2"],
    ['"', "Digit2", "mod+shift+2"],
    ["@", "Quote", "mod+shift+'"],
  ])("captures %s at %s by physical key", (key, code, expected) => {
    expect(
      keybindingFromKeyboardEvent(
        {
          key,
          code,
          metaKey: true,
          ctrlKey: false,
          altKey: false,
          shiftKey: true,
        },
        "MacIntel",
      ),
    ).toBe(expected);
  });

  it("captures Latin layout keys instead of their punctuation position", () => {
    expect(
      keybindingFromKeyboardEvent(
        {
          key: "m",
          code: "Semicolon",
          metaKey: true,
          ctrlKey: false,
          altKey: false,
          shiftKey: false,
        },
        "MacIntel",
      ),
    ).toBe("mod+m");
  });

  it("serializes shortcuts and when expressions for upserts", () => {
    expect(
      shortcutToKeybindingInput({
        key: " ",
        modKey: true,
        metaKey: false,
        ctrlKey: false,
        altKey: true,
        shiftKey: false,
      }),
    ).toBe("mod+alt+space");

    expect(
      whenAstToExpression({
        type: "and",
        left: { type: "identifier", name: "editorFocus" },
        right: {
          type: "not",
          node: { type: "identifier", name: "terminalFocus" },
        },
      }),
    ).toBe("editorFocus && !terminalFocus");

    expect(parseWhenExpressionDraft("editorFocus && (!terminalFocus || modelPickerOpen)")).toEqual({
      ok: true,
      value: {
        type: "and",
        left: { type: "identifier", name: "editorFocus" },
        right: {
          type: "or",
          left: {
            type: "not",
            node: { type: "identifier", name: "terminalFocus" },
          },
          right: { type: "identifier", name: "modelPickerOpen" },
        },
      },
    });
    expect(parseWhenExpressionDraft("editorFocus &&")).toEqual({
      ok: false,
      message: "Use variables with !, &&, ||, and parentheses.",
    });

    expect(parseWhenExpressionDraft("!(terminalFocus || modelPickerOpen)")).toEqual({
      ok: true,
      value: {
        type: "not",
        node: {
          type: "or",
          left: { type: "identifier", name: "terminalFocus" },
          right: { type: "identifier", name: "modelPickerOpen" },
        },
      },
    });
  });

  it("describes the scope of each visual expression removal", () => {
    const condition = { type: "identifier", name: "terminalFocus" } as const;
    const negatedCondition = { type: "not", node: condition } as const;
    const group = { type: "and", left: condition, right: negatedCondition } as const;
    const negatedGroup = { type: "not", node: group } as const;

    expect(whenNodeRemoveLabel(group, 0)).toBe("Clear all conditions");
    expect(whenNodeRemoveLabel(condition, 1)).toBe("Remove condition");
    expect(whenNodeRemoveLabel(negatedCondition, 1)).toBe("Remove condition");
    expect(whenNodeRemoveLabel(group, 1)).toBe("Remove group and its conditions");
    expect(whenNodeRemoveLabel(negatedGroup, 1)).toBe("Remove group and its conditions");
  });

  it("formats static and project script command labels", () => {
    expect(commandLabel("commandPalette.toggle")).toBe("Command Palette: Toggle");
    expect(commandLabel("themeEditor.toggle")).toBe("Theme Editor: Toggle");
    expect(commandLabel("view.reopenClosed")).toBe("Reopen Closed Tab");
    expect(commandLabel("preview.focusUrl")).toBe("Preview: Focus URL");
    expect(commandLabel("script.setup-db.run")).toBe("Run Script: Setup Db");
  });

  it("calls threads chats, as the rest of the app does", () => {
    expect(commandLabel("thread.settle")).toBe("Chat: Settle");
    expect(commandLabel("thread.next")).toBe("Chat: Next");
    expect(commandLabel("threadPanel.toggle")).toBe("Chat Details: Toggle");
  });

  it("builds known when variable options from defaults without frontend labels", () => {
    const options = buildWhenVariableOptions();

    expect(options).toEqual(
      expect.arrayContaining([
        "terminalFocus",
        "terminalOpen",
        "isWeb",
        "isDesktop",
        "modelPickerOpen",
        "true",
        "false",
      ]),
    );
    expect(options).not.toContain("customModeActive");
  });

  it("builds command options from all static commands and resolved project bindings", () => {
    const options = buildKeybindingCommandOptions([
      {
        command: "script.setup-db.run",
        shortcut: {
          key: "r",
          modKey: true,
          metaKey: false,
          ctrlKey: false,
          altKey: false,
          shiftKey: false,
        },
      },
    ] satisfies ResolvedKeybindingsConfig);

    expect(options).toEqual(
      expect.arrayContaining([
        "chat.new",
        "threadPanel.toggle",
        "rightPanel.toggleMaximized",
        "composer.cycleHost",
        "thread.stop",
        "usage.open",
        "script.setup-db.run",
      ]),
    );
    for (const command of ["thread.stop", "composer.cycleHost"]) {
      expect(DEFAULT_RESOLVED_KEYBINDINGS.some((binding) => binding.command === command)).toBe(
        false,
      );
    }
  });

  it("reports unknown when variables without rejecting parseable expressions", () => {
    const parsed = parseWhenExpressionDraft("!terminalFocus && terminalFoc");

    expect(parsed.ok).toBe(true);
    expect(unknownWhenVariables(parsed.ok ? parsed.value : undefined)).toEqual(["terminalFoc"]);
  });

  it("marks each default shortcut for multi-binding commands as default", () => {
    const rows = buildKeybindingRows(
      [
        {
          command: "chat.new",
          shortcut: {
            key: "n",
            modKey: true,
            metaKey: false,
            ctrlKey: false,
            altKey: false,
            shiftKey: false,
          },
          whenAst: {
            type: "not",
            node: { type: "identifier", name: "terminalFocus" },
          },
        },
        {
          command: "chat.new",
          shortcut: {
            key: "o",
            modKey: true,
            metaKey: false,
            ctrlKey: false,
            altKey: false,
            shiftKey: true,
          },
          whenAst: {
            type: "not",
            node: { type: "identifier", name: "terminalFocus" },
          },
        },
      ] satisfies ResolvedKeybindingsConfig,
      "",
    );

    expect(rows.map((row) => row.source)).toEqual(["Default", "Default"]);
  });

  it("resets a changed shortcut to the default that is missing, not to one still in the list", () => {
    const [first, second] = DEFAULT_RESOLVED_KEYBINDINGS.filter(
      (binding) => binding.command === "chat.new",
    );
    if (!first || !second) throw new Error("chat.new has two default shortcuts");
    const changed = (binding: typeof first) => ({
      ...binding,
      shortcut: { ...binding.shortcut, key: "j", altKey: true },
    });
    const resetKeyOfChanged = (keybindings: ResolvedKeybindingsConfig) =>
      buildKeybindingRows(keybindings, "").find((row) => row.source === "Custom")?.defaultKey;

    expect(resetKeyOfChanged([first, changed(second)])).toBe("mod+shift+o");
    expect(resetKeyOfChanged([changed(first), second])).toBe("mod+n");
  });

  it("reports conflicting shortcuts that share an active when context", () => {
    const rows = buildKeybindingRows(
      [
        {
          command: "chat.new",
          shortcut: {
            key: "n",
            modKey: true,
            metaKey: false,
            ctrlKey: false,
            altKey: false,
            shiftKey: false,
          },
          whenAst: {
            type: "not",
            node: { type: "identifier", name: "terminalFocus" },
          },
        },
        {
          command: "chat.newLocal",
          shortcut: {
            key: "n",
            modKey: true,
            metaKey: false,
            ctrlKey: false,
            altKey: false,
            shiftKey: false,
          },
          whenAst: {
            type: "not",
            node: { type: "identifier", name: "terminalFocus" },
          },
        },
      ] satisfies ResolvedKeybindingsConfig,
      "",
    );

    expect(rows[0]?.conflicts).toEqual(["Chat: New Local"]);
    expect(
      keybindingConflictLabels(rows, {
        rowId: rows[0]?.id ?? "",
        key: "mod+n",
        when: "",
      }),
    ).toEqual(["Chat: New Local"]);
  });

  it("lays out keycaps like the rest of the app, whatever order the config uses", () => {
    const caps = (value: string, platform: string) => {
      const shortcut = parseKeybindingShortcut(value);
      if (!shortcut) throw new Error(`unparseable ${value}`);
      return shortcutKeycaps(shortcut, platform);
    };
    expect(caps("mod+shift+b", "MacIntel")).toEqual(["\u21e7", "\u2318", "B"]);
    expect(caps("shift+alt+mod+t", "MacIntel")).toEqual(["\u2325", "\u21e7", "\u2318", "T"]);
    expect(caps("ctrl+mod+k", "MacIntel")).toEqual(["\u2303", "\u2318", "K"]);
    expect(caps("mod+shift+arrowdown", "MacIntel")).toEqual(["\u21e7", "\u2318", "Down"]);
    expect(caps("alt+arrowup", "MacIntel")).toEqual(["\u2325", "Up"]);
    expect(caps("mod+enter", "MacIntel")).toEqual(["\u2318", "Enter"]);
    expect(caps("mod++", "MacIntel")).toEqual(["\u2318", "+"]);
    expect(caps("c", "MacIntel")).toEqual(["C"]);
    expect(caps("mod+shift+b", "Win32")).toEqual(["Ctrl", "Shift", "B"]);
    expect(caps("meta+alt+escape", "Linux x86_64")).toEqual(["Alt", "Meta", "Esc"]);
  });
  it("adds a condition that changes nothing until a variable is picked", () => {
    const applies = (when: string) =>
      [true, false].map((terminalFocus) =>
        resolveShortcutCommand(
          { key: "k", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false },
          compileResolvedKeybindingsConfig([{ command: "chat.new", key: "mod+k", when }]),
          { platform: "MacIntel", context: { terminalFocus } },
        ),
      );
    const added = (when: string, operator: "and" | "or") => {
      const parsed = parseWhenExpressionDraft(when);
      if (!parsed.ok || parsed.value === undefined) throw new Error(when);
      return whenAstToExpression({
        type: operator,
        left: parsed.value,
        right: newWhenCondition(operator),
      });
    };
    for (const when of ["!terminalFocus", "terminalFocus"]) {
      expect(applies(added(when, "and"))).toEqual(applies(when));
      expect(applies(added(when, "or"))).toEqual(applies(when));
    }
    expect(applies(whenAstToExpression(newWhenCondition()))).toEqual(["chat.new", "chat.new"]);
  });
  it("treats a true condition like no condition when reporting conflicts", () => {
    const rows = buildKeybindingRows(
      compileResolvedKeybindingsConfig([
        { command: "chat.new", key: "mod+k", when: "true" },
        { command: "chat.newLocal", key: "mod+k", when: "terminalFocus" },
      ]),
      "",
    );

    expect(rows.map((row) => row.conflicts)).toEqual([["Chat: New Local"], ["Chat: New"]]);
  });
});
