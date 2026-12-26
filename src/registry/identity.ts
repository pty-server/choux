export function bothNamed(one: string | undefined, other: string | undefined): boolean {
  return one !== undefined && other !== undefined;
}

export function sameWhenNamed(one: string | undefined, other: string | undefined): boolean {
  return !bothNamed(one, other) || one === other;
}

export function namedAlike(one: string | undefined, other: string | undefined): boolean {
  return bothNamed(one, other) && one === other;
}
