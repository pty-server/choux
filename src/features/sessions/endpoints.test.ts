import { describe, expect, it } from "vitest";
import type { SessionEndpoint } from "@pty-server/protocol";
import { endpointLinkTarget } from "../../registry/serverTransport";
import { endpointLinks } from "./endpoints";

const vite: SessionEndpoint = { port: 5173, bind: ["::"], url: "http://localhost:5173/", source: "output", firstSeen: 2 };
const hmr: SessionEndpoint = { port: 24678, bind: ["127.0.0.1"], source: "socket", firstSeen: 1 };

describe("endpointLinkTarget", () => {
  it("uses localhost for local and wsl transports and has no address for ssh", () => {
    expect(endpointLinkTarget({ url: "http://default.ptys.local", transport: { kind: "local", instance: "default" } })).toEqual({ host: "localhost", remote: false });
    expect(endpointLinkTarget({ url: "http://default.ptys.local", transport: { kind: "wsl", distro: "Debian", user: "me", instance: "default" } })).toEqual({ host: "localhost", remote: false });
    expect(endpointLinkTarget({ url: "http://default.ptys.local", transport: { kind: "ssh", host: "me@box", instance: "default" } })).toBeUndefined();
  });

  it("uses the server URL's host, treating a loopback one as local", () => {
    expect(endpointLinkTarget({ url: "https://dev.example.com:7801" })).toEqual({ host: "dev.example.com", remote: true });
    expect(endpointLinkTarget({ url: "http://127.0.0.1:7801" })).toEqual({ host: "localhost", remote: false });
  });
});

describe("endpointLinks", () => {
  it("lists URL endpoints first and opens socket-only ports as http", () => {
    expect(endpointLinks([hmr, vite], { host: "localhost", remote: false })).toEqual([
      { key: "5173", label: ":5173", primary: true, title: "http://localhost:5173/", href: "http://localhost:5173/" },
      { key: "24678", label: ":24678", primary: false, title: "Open as http://localhost:24678/", href: "http://localhost:24678/" },
    ]);
  });

  it("swaps a server-local host for the server's address and keeps scheme and path", () => {
    const reported: SessionEndpoint = { port: 8443, bind: [], url: "https://0.0.0.0:8443/admin?x=1", source: "reported", firstSeen: 1 };
    expect(endpointLinks([reported], { host: "dev.example.com", remote: true })[0]).toMatchObject({
      label: "https :8443/admin",
      href: "https://dev.example.com:8443/admin?x=1",
    });
  });

  it("keeps a URL that already names another host", () => {
    const lan: SessionEndpoint = { port: 5173, bind: [], url: "http://192.168.1.5:5173/", source: "output", firstSeen: 1 };
    expect(endpointLinks([lan], undefined)[0]?.href).toBe("http://192.168.1.5:5173/");
  });

  it("does not link a loopback-only port on a remote server, or anything server-local without an address", () => {
    expect(endpointLinks([hmr], { host: "dev.example.com", remote: true })[0]?.href).toBeUndefined();
    expect(endpointLinks([vite], { host: "dev.example.com", remote: true })[0]?.href).toBe("http://dev.example.com:5173/");
    expect(endpointLinks([vite], undefined)[0]?.href).toBeUndefined();
  });

  it("handles sessions from servers that predate endpoints", () => {
    expect(endpointLinks(undefined, { host: "localhost", remote: false })).toEqual([]);
  });
});
