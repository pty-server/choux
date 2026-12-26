import { describe, expect, it } from "vitest";
import { defaultTerminalTheme, terminalThemePresets, type TerminalTheme } from "../../registry/terminalTheme";
import { contrastRatio, terminalFindColors } from "./terminalFindColors";

const light: TerminalTheme = {
  ...defaultTerminalTheme,
  background: "#ffffff",
  foreground: "#1f2328",
  yellow: "#4d2d00",
  brightYellow: "#633c01",
};
const paleOnWhite: TerminalTheme = { ...light, yellow: "#ffff00", brightYellow: "#ffffaa", cyan: "#aaffff", magenta: "#ffddff" };
const accentsHidden: TerminalTheme = {
  ...defaultTerminalTheme,
  background: "#000000",
  foreground: "#000000",
  yellow: "#000000",
  brightYellow: "#000000",
  cyan: "#000000",
  magenta: "#000000",
};
const themes = [
  ...terminalThemePresets,
  { name: "light", theme: light },
  { name: "pale accents on white", theme: paleOnWhite },
  { name: "every color equal", theme: accentsHidden },
];

describe("terminal find colors", () => {
  it.each(themes)("keeps matches visible and readable with $name", ({ theme }) => {
    const colors = terminalFindColors(theme);
    expect(contrastRatio(colors.active, theme.background)).toBeGreaterThanOrEqual(3);
    expect(contrastRatio(colors.match, theme.background)).toBeGreaterThanOrEqual(1.25);
    expect(contrastRatio(colors.active, colors.match)).toBeGreaterThanOrEqual(1.5);
    expect(contrastRatio(colors.activeText, colors.active)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(colors.matchText, colors.match)).toBeGreaterThanOrEqual(4.5);
  });

  it("falls back to usable #RRGGBB colors when a saved theme holds something else", () => {
    const colors = terminalFindColors({ ...defaultTerminalTheme, background: "black", yellow: "", brightYellow: "rgb(1,2,3)" });
    for (const color of Object.values(colors)) expect(color).toMatch(/^#[0-9a-f]{6}$/);
  });
});
