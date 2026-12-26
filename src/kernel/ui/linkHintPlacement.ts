export interface Band {
  top: number;
  bottom: number;
}

export interface RowSpan {
  first: number;
  last: number;
}

interface HintSurroundings {
  pane: Band;
  hintHeight: number;
  gap: number;
  link: Band;
  paragraph: Band;
  findBar?: Band;
}

function height(band: Band): number {
  return band.bottom - band.top;
}

function freeBands(pane: Band, obstacles: readonly Band[]): Band[] {
  const free: Band[] = [];
  let top = pane.top;
  for (const obstacle of [...obstacles].sort((a, b) => a.top - b.top)) {
    free.push({ top, bottom: Math.min(obstacle.top, pane.bottom) });
    top = Math.max(top, obstacle.bottom);
  }
  free.push({ top, bottom: pane.bottom });
  return free;
}

function insideGaps(band: Band, gap: number): Band {
  return { top: band.top + gap, bottom: band.bottom - gap };
}

export function linkHintPlacement({ pane, hintHeight, gap, link, paragraph, findBar }: HintSurroundings): number | undefined {
  const bar = findBar === undefined ? [] : [findBar];
  const attempts = [
    { obstacles: [paragraph, ...bar], margin: gap },
    { obstacles: [link, ...bar], margin: gap },
    { obstacles: [link], margin: gap },
    { obstacles: [link], margin: 0 },
  ];
  for (const { obstacles, margin } of attempts) {
    const band = freeBands(pane, obstacles)
      .map((free) => insideGaps(free, margin))
      .reverse()
      .find((free) => height(free) >= hintHeight);
    if (band === undefined) continue;
    const above = band.bottom <= link.top;
    return above ? band.top : band.bottom - hintHeight;
  }
  return undefined;
}

export function wrappedRows(row: number, viewport: RowSpan, isWrapped: (row: number) => boolean): RowSpan {
  let first = row;
  let last = row;
  while (first > viewport.first && isWrapped(first)) first--;
  while (last < viewport.last && isWrapped(last + 1)) last++;
  return { first, last };
}
