import type { TerminalTheme } from "../../registry/terminalTheme";

export interface FindColors {
  match: string;
  matchText: string;
  active: string;
  activeText: string;
}

type Rgb = readonly [number, number, number];

const black: Rgb = [0, 0, 0];
const white: Rgb = [255, 255, 255];
const minimumActiveContrast = 3;
const matchStrength = 0.4;

function parseHex(color: string, fallback: Rgb): Rgb {
  const digits = /^#([0-9a-f]{6})$/i.exec(color)?.[1];
  if (digits === undefined) return fallback;
  return [0, 2, 4].map((start) => Number.parseInt(digits.slice(start, start + 2), 16)) as unknown as Rgb;
}

function toHex(color: Rgb): string {
  return `#${color.map((channel) => Math.round(channel).toString(16).padStart(2, "0")).join("")}`;
}

function luminance(color: Rgb): number {
  const [red, green, blue] = color.map((channel) => {
    const value = channel / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function contrast(first: Rgb, second: Rgb): number {
  const [darker, lighter] = [luminance(first), luminance(second)].sort((a, b) => a - b);
  return (lighter + 0.05) / (darker + 0.05);
}

function mix(from: Rgb, to: Rgb, amount: number): Rgb {
  return from.map((channel, index) => channel + (to[index] - channel) * amount) as unknown as Rgb;
}

function readableOn(background: Rgb): Rgb {
  return contrast(white, background) >= contrast(black, background) ? white : black;
}

export function contrastRatio(first: string, second: string): number {
  return contrast(parseHex(first, black), parseHex(second, black));
}

export function terminalFindColors(theme: TerminalTheme): FindColors {
  const background = parseHex(theme.background, black);
  const accents = [theme.yellow, theme.brightYellow, theme.cyan, theme.magenta, theme.foreground]
    .map((color) => parseHex(color, background));
  const active = accents.find((color) => contrast(color, background) >= minimumActiveContrast) ?? readableOn(background);
  const match = mix(background, active, matchStrength);
  return {
    match: toHex(match),
    matchText: toHex(readableOn(match)),
    active: toHex(active),
    activeText: toHex(readableOn(active)),
  };
}
