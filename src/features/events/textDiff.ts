import { DiffMatchPatch, DiffOp, type Diff } from "diff-match-patch-ts";

export interface DiffSegment {
  readonly kind: "same" | "removed" | "added";
  readonly text: string;
}

export type DiffEngine = (before: string, after: string) => readonly Diff[];

const MAX_SECONDS = 0.25;
const SURROGATES_START = 0xd800;
const SURROGATES_COUNT = 0x800;
const MULTI_UNIT_CHARACTER = /[^]\p{M}+|[\u{10000}-\u{10ffff}]|[\ud800-\udfff]/gu;
const ENCODED_CHARACTER = /[\ud800-\udfff]/g;

const KINDS: Readonly<Record<DiffOp, DiffSegment["kind"]>> = {
  [DiffOp.Equal]: "same",
  [DiffOp.Delete]: "removed",
  [DiffOp.Insert]: "added",
};

function characterDiff(before: string, after: string): readonly Diff[] {
  const engine = new DiffMatchPatch();
  engine.Diff_Timeout = MAX_SECONDS;
  const diffs = engine.diff_main(before, after);
  engine.diff_cleanupSemantic(diffs);
  return diffs;
}

function createCharacterEncoding() {
  const characters: string[] = [];
  const codes = new Map<string, string>();
  return {
    encode: (text: string): string => text.replace(MULTI_UNIT_CHARACTER, (character) => {
      const known = codes.get(character);
      if (known !== undefined) return known;
      if (characters.length === SURROGATES_COUNT) throw new RangeError("Too many different characters to compare");
      const code = String.fromCharCode(SURROGATES_START + characters.length);
      characters.push(character);
      codes.set(character, code);
      return code;
    }),
    decode: (text: string): string => text.replace(ENCODED_CHARACTER, (code) => characters[code.charCodeAt(0) - SURROGATES_START]!),
  };
}

function textWithout(kind: DiffSegment["kind"], segments: readonly DiffSegment[]): string {
  return segments.filter((segment) => segment.kind !== kind).map(({ text }) => text).join("");
}

export function diffSegments(before: string, after: string, engine: DiffEngine = characterDiff): DiffSegment[] | undefined {
  try {
    const { encode, decode } = createCharacterEncoding();
    const segments = engine(encode(before), encode(after)).map(([operation, text]) => ({ kind: KINDS[operation], text: decode(text) }));
    const complete = textWithout("added", segments) === before && textWithout("removed", segments) === after;
    return complete ? segments : undefined;
  } catch {
    return undefined;
  }
}
