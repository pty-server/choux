import { describe, expect, it } from "vitest";
import { defaultWorkspaceColor, readableTextColor, workspaceHue } from "./workspaceColor";

describe("defaultWorkspaceColor", () => {
  it("is a stable hex color for a workspace id", () => {
    expect(defaultWorkspaceColor("workspace-1")).toMatch(/^#[0-9a-f]{6}$/);
    expect(defaultWorkspaceColor("workspace-1")).toBe(defaultWorkspaceColor("workspace-1"));
  });

  it("matches hsl(hue, 55%, 42%)", () => {
    expect(workspaceHue("a")).toBe(190);
    expect(defaultWorkspaceColor("a")).toBe("#3092a6");
  });
});

describe("readableTextColor", () => {
  it("uses white on dark backgrounds and dark text on light ones", () => {
    expect(readableTextColor("#000000")).toBe("#ffffff");
    expect(readableTextColor("#4C6EF5")).toBe("#ffffff");
    expect(readableTextColor("#ffff00")).toBe("#1a1a1a");
    expect(readableTextColor("#ffffff")).toBe("#1a1a1a");
  });
});
