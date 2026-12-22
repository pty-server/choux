import { metaStoreName, openDatabase } from "./db";

const workspaceColorsKey = "workspaceColors";
const hexColorPattern = /^#[0-9a-f]{6}$/i;

export type WorkspaceColors = Readonly<Record<string, string>>;

export function workspaceColorScope(serverId: string, workspaceId: string): string {
  return `${serverId}:${workspaceId}`;
}

export function normalizeWorkspaceColors(value: unknown): WorkspaceColors {
  if (typeof value !== "object" || value === null) return {};
  return Object.fromEntries(
    Object.entries(value).filter(([, color]) => typeof color === "string" && hexColorPattern.test(color)),
  );
}

export function withWorkspaceColor(colors: WorkspaceColors, scope: string, color: string | undefined): WorkspaceColors {
  if (color !== undefined) return { ...colors, [scope]: color };
  return Object.fromEntries(Object.entries(colors).filter(([key]) => key !== scope));
}

export async function getWorkspaceColors(): Promise<WorkspaceColors> {
  const db = await openDatabase();
  const saved = await new Promise<unknown>((resolve, reject) => {
    const request = db.transaction(metaStoreName).objectStore(metaStoreName).get(workspaceColorsKey);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return normalizeWorkspaceColors(saved);
}

export async function saveWorkspaceColors(colors: WorkspaceColors): Promise<void> {
  const db = await openDatabase();
  const normalized = normalizeWorkspaceColors(colors);
  await new Promise<void>((resolve, reject) => {
    const request = db.transaction(metaStoreName, "readwrite").objectStore(metaStoreName).put(normalized, workspaceColorsKey);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
}
