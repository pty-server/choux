import { isTauriRuntime } from "../storage/tokenStore";

export interface FileLocation {
  host: string;
  path: string;
}

const misleadingCharacters = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

export function parseFileUrl(uri: string): FileLocation | undefined {
  try {
    const url = new URL(uri);
    if (url.protocol !== "file:") return undefined;
    const path = decodeURIComponent(url.pathname);
    return misleadingCharacters.test(path) ? undefined : { host: url.host, path };
  } catch {
    return undefined;
  }
}

export async function showInFileExplorer(path: string): Promise<void> {
  if (!isTauriRuntime()) throw new Error("The file explorer is available only in the desktop app.");
  const { revealItemInDir } = await import("@tauri-apps/plugin-opener");
  await revealItemInDir(path);
}
