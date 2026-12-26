import { describe, expect, it } from "vitest";
import { matchAnnouncement, matchSummary, searchScope, uncoveredSide } from "./findBarModel";
import { matchLimit, type FindState } from "./terminalFind";

function state(overrides: Partial<FindState>): FindState {
  return { count: 0, limited: false, active: undefined, alternateScreen: false, ...overrides };
}

describe("find bar messages", () => {
  it.each([
    [state({}), "No matches", "No matches"],
    [state({ count: 12, active: 3 }), "3 of 12", "Match 3 of 12"],
    [state({ count: 1 }), "1 match", "1 match"],
    [state({ count: 12 }), "12 matches", "12 matches"],
    [state({ count: matchLimit, limited: true, active: 7 }), "7 of 1000+", "Match 7 of more than 1000"],
    [state({ count: matchLimit, limited: true }), "1000+ matches", "more than 1000 matches"],
  ])("describes %o", (matches, summary, announcement) => {
    expect(matchSummary(matches)).toBe(summary);
    expect(matchAnnouncement(matches)).toBe(announcement);
  });

  it("states what is searched on each screen", () => {
    expect(searchScope(false)).toContain("since you opened or reconnected this session");
    expect(searchScope(true)).toContain("only the visible screen");
  });
});

describe("find bar side", () => {
  it("moves away from a match it would cover and otherwise stays put", () => {
    const rows = 24;
    const coveredRows = 4;
    expect(uncoveredSide("top", { matchRow: 2, rows, coveredRows })).toBe("bottom");
    expect(uncoveredSide("top", { matchRow: 4, rows, coveredRows })).toBe("top");
    expect(uncoveredSide("bottom", { matchRow: 12, rows, coveredRows })).toBe("bottom");
    expect(uncoveredSide("bottom", { matchRow: 20, rows, coveredRows })).toBe("top");
    expect(uncoveredSide("top", { matchRow: undefined, rows, coveredRows })).toBe("top");
  });

  it("does not jump when a small terminal leaves no free side", () => {
    expect(uncoveredSide("top", { matchRow: 2, rows: 4, coveredRows: 4 })).toBe("top");
    expect(uncoveredSide("bottom", { matchRow: 2, rows: 4, coveredRows: 4 })).toBe("bottom");
  });
});
