import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetIndexedDB } from "./setup";
import { resetDbMemo } from "./db";
import {
  getWorkspaceColors,
  normalizeWorkspaceColors,
  saveWorkspaceColors,
  withWorkspaceColor,
  workspaceColorScope,
} from "./workspaceColorStore";

function resetState(): void {
  resetIndexedDB();
  resetDbMemo();
}

beforeEach(resetState);
afterEach(resetState);

describe("workspaceColorScope", () => {
  it("keeps servers with the same workspace id apart", () => {
    expect(workspaceColorScope("one", "w")).not.toBe(workspaceColorScope("two", "w"));
  });
});

describe("normalizeWorkspaceColors", () => {
  it("drops anything that is not a hex color", () => {
    expect(normalizeWorkspaceColors({ a: "#4C6EF5", b: "red", c: 7, d: "#fff", e: "#000000; x" })).toEqual({ a: "#4C6EF5" });
    expect(normalizeWorkspaceColors(undefined)).toEqual({});
    expect(normalizeWorkspaceColors("#4C6EF5")).toEqual({});
  });
});

describe("withWorkspaceColor", () => {
  it("sets, replaces and clears one workspace without touching others", () => {
    const colors = { a: "#111111", b: "#222222" };

    expect(withWorkspaceColor(colors, "c", "#333333")).toEqual({ ...colors, c: "#333333" });
    expect(withWorkspaceColor(colors, "a", "#333333")).toEqual({ a: "#333333", b: "#222222" });
    expect(withWorkspaceColor(colors, "a", undefined)).toEqual({ b: "#222222" });
  });
});

describe("saved workspace colors", () => {
  it("are empty until one is saved", async () => {
    expect(await getWorkspaceColors()).toEqual({});
  });

  it("survive a reopened database", async () => {
    await saveWorkspaceColors({ "server:workspace": "#12B886" });
    resetDbMemo();

    expect(await getWorkspaceColors()).toEqual({ "server:workspace": "#12B886" });
  });
});
