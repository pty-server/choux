import { isTauriRuntime } from "../storage/tokenStore";

export function parseHttpUrl(uri: string): URL | undefined {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return undefined;
  }
  return url.protocol === "http:" || url.protocol === "https:" ? url : undefined;
}

export function openExternalUrl(uri: string): void {
  const url = parseHttpUrl(uri);
  if (url === undefined) return;

  if (isTauriRuntime()) {
    void import("@tauri-apps/plugin-opener")
      .then(({ openUrl }) => openUrl(url))
      .catch(() => {});
    return;
  }

  window.open(url, "_blank", "noopener,noreferrer");
}
