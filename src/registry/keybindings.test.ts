import { describe, expect, it } from "vitest";
import {
  bindableCommands,
  conflictingCommandIds,
  keybindingsByAccelerator,
  resolveKeybindings,
} from "./keybindings";

describe("keybindings", () => {
  it("binds the palette, the clipboard and find out of the box, per platform", () => {
    expect(resolveKeybindings({}, false)).toEqual({
      "palette.open": "Control+Shift+KeyK",
      "terminal.copy": "Control+Shift+KeyC",
      "terminal.paste": "Control+Shift+KeyV",
      "terminal.find": "Control+Shift+KeyF",
    });
    expect(resolveKeybindings({}, true)).toEqual({
      "palette.open": "Super+KeyK",
      "terminal.copy": "Super+KeyC",
      "terminal.paste": "Super+KeyV",
      "terminal.find": "Super+KeyF",
    });
  });

  it("applies an override and drops a deliberately unbound command", () => {
    const overrides = {
      "palette.open": null,
      "session.new": "Control+Alt+KeyN",
      "terminal.copy": null,
      "terminal.paste": null,
      "terminal.find": null,
    };

    expect(resolveKeybindings(overrides, false)).toEqual({ "session.new": "Control+Alt+KeyN" });
  });

  it.each(["palette.open", "session.new"])("runs %s when the user gave it the chord of a built-in default", (commandId) => {
    const overrides = { [commandId]: "Control+Shift+KeyF" };
    const resolved = resolveKeybindings(overrides, false);

    expect(keybindingsByAccelerator(resolved)["Control+Shift+KeyF"]).toBe(commandId);
    expect(resolved["terminal.find"]).toBeUndefined();
    expect(conflictingCommandIds(resolved)).toEqual([]);
  });

  it("ignores an override that is not a usable chord", () => {
    expect(resolveKeybindings({ "palette.open": "Shift+KeyK", "terminal.copy": null, "terminal.paste": null, "terminal.find": null }, false))
      .toEqual({});
  });

  it("ignores an override for a command that is not bindable", () => {
    expect(resolveKeybindings({ "nope.cmd": "Control+Alt+KeyN", "terminal.copy": null, "terminal.paste": null, "terminal.find": null }, false))
      .toEqual({
        "palette.open": "Control+Shift+KeyK",
      });
  });

  it("inverts the table for key dispatch", () => {
    expect(keybindingsByAccelerator({ "palette.open": "Control+Shift+KeyK" })).toEqual({
      "Control+Shift+KeyK": "palette.open",
    });
  });

  it("reports the later command when two share a chord", () => {
    const resolved = resolveKeybindings(
      { "palette.open": "Control+Alt+KeyN", "session.new": "Control+Alt+KeyN" },
      false,
    );

    expect(conflictingCommandIds(resolved)).toEqual(["session.new"]);
    expect(conflictingCommandIds(resolveKeybindings({}, false))).toEqual([]);
    expect(conflictingCommandIds(resolveKeybindings({}, true))).toEqual([]);
  });

  it("lists every command the shell and palette register", () => {
    expect(bindableCommands.map((command) => command.commandId)).toEqual([
      "palette.open",
      "terminal.copy",
      "terminal.paste",
      "terminal.find",
      "terminal.selectAll",
      "session.new",
      "workspace.add",
      "settings.open",
      "sidebar.toggle",
      "rail.toggle",
    ]);
  });
});
