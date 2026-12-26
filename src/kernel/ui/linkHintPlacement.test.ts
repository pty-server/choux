import { describe, expect, it } from "vitest";
import { linkHintPlacement, wrappedRows } from "./linkHintPlacement";

const surroundings = { pane: { top: 0, bottom: 400 }, hintHeight: 30, gap: 8 };
const row = (top: number) => ({ top, bottom: top + 20 });

describe("link hint placement", () => {
  it("sits at the bottom of the pane", () => {
    expect(linkHintPlacement({ ...surroundings, link: row(100), paragraph: row(100) })).toBe(362);
  });

  it("moves to the top when the bottom would cover the link", () => {
    expect(linkHintPlacement({ ...surroundings, link: row(360), paragraph: row(360) })).toBe(8);
  });

  it("does not cover the other rows of a wrapped link", () => {
    const paragraph = { top: 320, bottom: 380 };
    expect(linkHintPlacement({ ...surroundings, link: row(320), paragraph })).toBe(8);
  });

  it("only avoids the hovered row when the paragraph fills the pane", () => {
    const paragraph = { top: 0, bottom: 400 };
    expect(linkHintPlacement({ ...surroundings, link: row(100), paragraph })).toBe(362);
  });

  it("stays clear of a find bar at either edge", () => {
    const bottomBar = { top: 330, bottom: 392 };
    const topBar = { top: 8, bottom: 70 };
    expect(linkHintPlacement({ ...surroundings, link: row(100), paragraph: row(100), findBar: bottomBar })).toBe(292);
    expect(linkHintPlacement({ ...surroundings, link: row(360), paragraph: row(360), findBar: topBar })).toBe(78);
  });

  it("covers the find bar rather than the link when both do not fit", () => {
    const top = linkHintPlacement({ ...surroundings, pane: { top: 0, bottom: 100 }, link: row(60), paragraph: row(60), findBar: { top: 8, bottom: 58 } });
    expect(top).toBe(8);
  });

  it("gives up the gap before giving up the hint", () => {
    expect(linkHintPlacement({ ...surroundings, pane: { top: 0, bottom: 50 }, link: row(30), paragraph: row(30) })).toBe(0);
    expect(linkHintPlacement({ ...surroundings, pane: { top: 0, bottom: 52 }, link: row(0), paragraph: row(0) })).toBe(22);
  });

  it("has no place when the whole hint cannot be read beside the link", () => {
    expect(linkHintPlacement({ ...surroundings, pane: { top: 0, bottom: 70 }, link: row(25), paragraph: row(25) })).toBeUndefined();
  });

  it("uses only the part of the pane that is on display", () => {
    const pane = { top: 40, bottom: 200 };
    const hiddenBar = { top: 330, bottom: 392 };
    expect(linkHintPlacement({ ...surroundings, pane, link: row(100), paragraph: row(100), findBar: hiddenBar })).toBe(162);
    expect(linkHintPlacement({ ...surroundings, pane, link: row(170), paragraph: row(170) })).toBe(48);
  });
});

describe("wrapped rows", () => {
  const wrapped = [false, true, true, false, false, true];
  const isWrapped = (index: number) => wrapped[index] ?? false;

  it.each([
    [0, { first: 0, last: 2 }],
    [2, { first: 0, last: 2 }],
    [3, { first: 3, last: 3 }],
    [5, { first: 4, last: 5 }],
  ])("finds the paragraph around row %i", (index, expected) => {
    expect(wrappedRows(index, { first: 0, last: 5 }, isWrapped)).toEqual(expected);
  });

  it("stays inside the viewport", () => {
    expect(wrappedRows(2, { first: 1, last: 2 }, isWrapped)).toEqual({ first: 1, last: 2 });
  });
});
