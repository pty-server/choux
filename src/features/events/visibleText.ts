export interface TextPart {
  readonly text: string;
  readonly isMark: boolean;
}

const HIDDEN_CHARACTER = String.raw`(?![\n\t])(?:[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]|[^\P{Zs} ])`;
const HIDDEN_RUN = `(?:${HIDDEN_CHARACTER})+`;

const EMOJI = String.raw`\p{Extended_Pictographic}[\ufe0e\ufe0f]?\p{Emoji_Modifier}?`;
const EMOJI_SEQUENCE = String.raw`${EMOJI}(?:\u200d${EMOJI})*|[0-9#*]\ufe0f\u20e3`;
const JOINING_LETTER = `(?=[\\p{L}\\p{M}])[${
  ["Arabic", "Syriac", "Devanagari", "Bengali", "Gurmukhi", "Gujarati", "Oriya", "Tamil", "Telugu", "Kannada", "Malayalam", "Sinhala"]
    .map((script) => `\\p{Script=${script}}`)
    .join("")
}]`;
const JOINED_LETTER = String.raw`${JOINING_LETTER}[\u200c\u200d](?=${JOINING_LETTER})`;

const HIDDEN_RUNS = new RegExp(`(?<readable>${EMOJI_SEQUENCE}|${JOINED_LETTER})|${HIDDEN_RUN}`, "gu");
const HIDDEN_AND_WHITESPACE_RUNS = new RegExp(String.raw`${HIDDEN_RUN}|\n+|\t+| +`, "gu");
const REPEATED_CHARACTER = /([^])\1*/gu;

const WHITESPACE_MARKS: Readonly<Record<string, string>> = { "\n": "↵\n", "\t": "→\t", " ": "·" };
const AFTER_TRAILING_SPACES: ReadonlySet<string | undefined> = new Set([undefined, "\r", "\n", "\t"]);

function characterName(character: string): string {
  if (character === "\r") return "CR";
  return `U+${character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`;
}

function hiddenRunNames(run: string): string {
  return Array.from(run.matchAll(REPEATED_CHARACTER), ([repeated, character]) => {
    const count = repeated.length / character!.length;
    return count === 1 ? characterName(character!) : `${characterName(character!)} x${count}`;
  }).join(" ");
}

function markFor(run: string): string {
  const whitespace = WHITESPACE_MARKS[run[0]!];
  return whitespace === undefined ? hiddenRunNames(run) : whitespace.repeat(run.length);
}

export function visibleParts(text: string, marksWhitespace = false): TextPart[] {
  const parts: TextPart[] = [];
  let shownUntil = 0;
  for (const match of text.matchAll(marksWhitespace ? HIDDEN_AND_WHITESPACE_RUNS : HIDDEN_RUNS)) {
    const run = match[0];
    const end = match.index + run.length;
    const isReadable = match.groups?.readable !== undefined || (run[0] === " " && !AFTER_TRAILING_SPACES.has(text[end]));
    if (isReadable) continue;
    if (match.index > shownUntil) parts.push({ text: text.slice(shownUntil, match.index), isMark: false });
    parts.push({ text: markFor(run), isMark: true });
    shownUntil = end;
  }
  if (shownUntil < text.length) parts.push({ text: text.slice(shownUntil), isMark: false });
  return parts;
}

export function hasHiddenCharacters(text: string): boolean {
  return visibleParts(text).some((part) => part.isMark);
}
