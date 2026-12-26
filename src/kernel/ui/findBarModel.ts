import { matchLimit, type FindState } from "./terminalFind";

export type FindBarSide = "top" | "bottom";

export function matchSummary(state: FindState): string {
  if (state.count === 0) return "No matches";
  const total = state.limited ? `${matchLimit}+` : `${state.count}`;
  if (state.active !== undefined) return `${state.active} of ${total}`;
  return state.count === 1 ? "1 match" : `${total} matches`;
}

export function matchAnnouncement(state: FindState): string {
  if (state.count === 0) return "No matches";
  const total = state.limited ? `more than ${matchLimit}` : `${state.count}`;
  return state.active === undefined ? `${total} ${state.count === 1 ? "match" : "matches"}` : `Match ${state.active} of ${total}`;
}

export function searchScope(alternateScreen: boolean): string {
  return alternateScreen
    ? "Searches only the visible screen. Full-screen apps such as tmux and vim keep no scrollback here."
    : "Searches only the output kept here since you opened or reconnected this session.";
}

export function uncoveredSide(
  current: FindBarSide,
  { matchRow, rows, coveredRows }: { matchRow: number | undefined; rows: number; coveredRows: number },
): FindBarSide {
  if (matchRow === undefined) return current;
  const underTop = matchRow < coveredRows;
  const underBottom = matchRow >= rows - coveredRows;
  if (current === "top" && underTop && !underBottom) return "bottom";
  if (current === "bottom" && underBottom && !underTop) return "top";
  return current;
}
