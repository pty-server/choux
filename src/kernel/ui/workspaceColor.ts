const defaultSaturation = 0.55;
const defaultLightness = 0.42;
const lightBackgroundLuminance = 0.4;

export function workspaceHue(workspaceId: string): number {
  let hash = 5381;
  for (let i = 0; i < workspaceId.length; i++) {
    hash = ((hash << 5) + hash + workspaceId.charCodeAt(i)) | 0;
  }
  return Math.abs(hash) % 360;
}

function hslToHex(hue: number, saturation: number, lightness: number): string {
  const amplitude = saturation * Math.min(lightness, 1 - lightness);
  const channel = (offset: number): string => {
    const position = (offset + hue / 30) % 12;
    const value = lightness - amplitude * Math.max(-1, Math.min(position - 3, 9 - position, 1));
    return Math.round(value * 255).toString(16).padStart(2, "0");
  };
  return `#${channel(0)}${channel(8)}${channel(4)}`;
}

export function defaultWorkspaceColor(workspaceId: string): string {
  return hslToHex(workspaceHue(workspaceId), defaultSaturation, defaultLightness);
}

function relativeLuminance(hexColor: string): number {
  const [red, green, blue] = [1, 3, 5].map((start) => {
    const value = parseInt(hexColor.slice(start, start + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

export function readableTextColor(hexBackground: string): string {
  return relativeLuminance(hexBackground) > lightBackgroundLuminance ? "#1a1a1a" : "#ffffff";
}
