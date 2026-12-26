import { parseHttpUrl } from "../platform/openUrl";

export interface LinkDestination {
  scheme: string;
  host: string;
  rest: string;
  hasCredentials: boolean;
}

export const maximumHostLength = 100;
export const maximumRestLength = 100;
const ellipsis = "\u2026";

function keepStart(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}${ellipsis}`;
}

function keepEnd(text: string, limit: number): string {
  return text.length <= limit ? text : `${ellipsis}${text.slice(1 - limit)}`;
}

export function linkDestination(uri: string): LinkDestination | undefined {
  const url = parseHttpUrl(uri);
  if (url === undefined) return undefined;
  const rest = `${url.pathname}${url.search}${url.hash}`;
  return {
    scheme: `${url.protocol}//`,
    host: keepEnd(url.host, maximumHostLength),
    rest: rest === "/" ? "" : keepStart(rest, maximumRestLength),
    hasCredentials: url.username !== "" || url.password !== "",
  };
}
