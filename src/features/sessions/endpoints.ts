import type { SessionEndpoint } from "@pty-server/protocol";
import { isLoopbackHost, type EndpointLinkTarget } from "../../registry/serverTransport";

export interface EndpointLink {
  readonly key: string;
  readonly label: string;
  readonly title: string;
  readonly href?: string;
  readonly primary: boolean;
}

function namesServerHost(hostname: string): boolean {
  return isLoopbackHost(hostname) || hostname === "0.0.0.0" || hostname === "[::]";
}

function loopbackOnly(bind: readonly string[]): boolean {
  return bind.length > 0 && bind.every((address) => isLoopbackHost(address) || address.startsWith("::ffff:127."));
}

function endpointUrl(endpoint: SessionEndpoint): URL | undefined {
  try {
    return new URL(endpoint.url ?? `http://localhost:${endpoint.port}/`);
  } catch {
    return undefined;
  }
}

function endpointLabel(endpoint: SessionEndpoint, url: URL): string {
  const path = url.pathname === "/" ? "" : url.pathname;
  return `${url.protocol === "https:" ? "https " : ""}:${endpoint.port}${path}`;
}

function endpointLink(endpoint: SessionEndpoint, target: EndpointLinkTarget | undefined): EndpointLink | undefined {
  const url = endpointUrl(endpoint);
  if (url === undefined || (url.protocol !== "http:" && url.protocol !== "https:")) return undefined;
  const base = {
    key: `${endpoint.port}`,
    label: endpointLabel(endpoint, url),
    primary: endpoint.url !== undefined,
  };
  if (!namesServerHost(url.hostname)) return { ...base, title: url.href, href: url.href };
  if (target === undefined) return { ...base, title: `${url.href} - no address to reach this server from here` };
  if (target.remote && loopbackOnly(endpoint.bind)) {
    return { ...base, title: `Port ${endpoint.port} listens only on the server's loopback` };
  }
  url.hostname = target.host;
  return { ...base, title: endpoint.url === undefined ? `Open as ${url.href}` : url.href, href: url.href };
}

export function endpointLinks(endpoints: readonly SessionEndpoint[] | undefined, target: EndpointLinkTarget | undefined): EndpointLink[] {
  const links = (endpoints ?? []).flatMap((endpoint) => endpointLink(endpoint, target) ?? []);
  return [...links.filter((link) => link.primary), ...links.filter((link) => !link.primary)];
}
