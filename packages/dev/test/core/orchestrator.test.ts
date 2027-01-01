import { describe, expect, it } from "vitest";

import { hasRecordedProcessOwner, resolveAllocationUrls, selectOwnershipListeners, verifyOwnedLoopbackListeners } from "../../src/core/index.js";
import type { ListenerInfo, PortAllocation } from "../../src/ports/index.js";
import { REMOTE_LEGACY_TARGET_PORT } from "../../src/ports/proxy-state.js";
import type { ProxyRoute } from "../../src/proxy/index.js";
import { proxyListenerPorts } from "../../src/proxy/index.js";

describe("orchestrator listener ownership", () => {
  it("keeps unrelated host listeners while suppressing Docker proxy duplicates", () => {
    const allocation = { container: { id: "abc123full" } } as PortAllocation;
    const docker = { source: "docker", containerId: "abc123", process: "devfn-api-1", protocol: "tcp", host: "127.0.0.1", port: 4100 } as ListenerInfo;
    const proxy = { source: "os", pid: 10, process: "docker-proxy", protocol: "tcp", host: "127.0.0.1", port: 4100 } as ListenerInfo;
    const unrelated = { source: "os", pid: 11, process: "node", protocol: "tcp", host: "127.0.0.1", port: 4100 } as ListenerInfo;
    expect(selectOwnershipListeners(allocation, [docker, proxy, unrelated])).toEqual([docker, unrelated]);
    expect(selectOwnershipListeners(undefined, [proxy, unrelated])).toEqual([proxy, unrelated]);
    expect(selectOwnershipListeners({} as PortAllocation, [proxy])).toEqual([proxy]);
  });

  it("scopes recorded process owners to the current project and instance", () => {
    const allocation = { projectId: "other", instanceId: "other-instance", service: "app", protocol: "tcp", state: "active", process: { pid: 1 } } as PortAllocation;
    const ports = new Map<string, "tcp" | "udp">([["app", "tcp"]]);
    expect(hasRecordedProcessOwner([allocation], "current", "current-instance", ports, "tcp")).toBe(false);
    expect(hasRecordedProcessOwner([{ ...allocation, projectId: "current", instanceId: "current-instance" }], "current", "current-instance", ports, "tcp")).toBe(true);
    expect(hasRecordedProcessOwner([{ ...allocation, projectId: "current", instanceId: "current-instance", protocol: "udp" }], "current", "current-instance", ports, "tcp")).toBe(false);
  });

  it("does not assign a TCP proxy URL to a UDP allocation on the same port", () => {
    const allocation = { service: "web", protocol: "tcp", port: 4100 } as PortAllocation;
    const udp = { service: "socket", protocol: "udp", port: 4100 } as PortAllocation;
    const route = { hostname: "web.localhost", targetPort: 4100, tls: "off" } as ProxyRoute;
    const { httpPort } = proxyListenerPorts();
    expect(resolveAllocationUrls([allocation, udp], [route], new Set())).toEqual({ web: `http://web.localhost${httpPort === 80 ? "" : `:${httpPort}`}` });
  });

  it("omits the standard HTTP port from a local proxy URL", () => {
    const allocation = { service: "web", protocol: "tcp", port: 4100 } as PortAllocation;
    const route = { hostname: "web.localhost", targetPort: 4100, tls: "off" } as ProxyRoute;
    expect(resolveAllocationUrls([allocation], [route], new Set(), {}, { httpPort: 80, httpsPort: 443 })).toEqual({ web: "http://web.localhost" });
  });

  it("joins remote routes to the gate allocation by instance with two identical fallback ports", () => {
    const allocation = { service: "web", protocol: "tcp", port: 49152, instanceId: "first" } as PortAllocation;
    const routes = ["second", "first"].map((instanceId) => ({ instanceId, hostname: `${instanceId}.localhost`,
      targetPort: REMOTE_LEGACY_TARGET_PORT, remotePreview: true, tls: "internal" }) as ProxyRoute);
    const ports = { httpPort: 80, httpsPort: 443 };
    expect(resolveAllocationUrls([allocation], routes, new Set(["web"]), {}, ports)).toEqual({ web: "https://first.localhost" });
    expect(resolveAllocationUrls([{ ...allocation, instanceId: "second", port: 49153 }], routes, new Set(["web"]), {}, ports))
      .toEqual({ web: "https://second.localhost" });
  });

  it("publishes one canonical root URL regardless of route persistence order", () => {
    const allocation = { service: "web", protocol: "tcp", port: 4100 } as PortAllocation;
    const routes = [
      { id: "api", hostname: "api.localhost", path: "/api", targetPort: 4100, tls: "off" },
      { id: "web", hostname: "web.localhost", path: "/", targetPort: 4100, tls: "off" },
    ] as ProxyRoute[];
    const port = proxyListenerPorts().httpPort;
    const expected = `http://web.localhost${port === 80 ? "" : `:${port}`}`;
    expect(resolveAllocationUrls([allocation], routes, new Set()).web).toBe(expected);
    expect(resolveAllocationUrls([allocation], routes.reverse(), new Set()).web).toBe(expected);
  });

  it("keeps a direct HTTPS URL in the public receipt when no route is installed", () => {
    const allocation = { service: "web", protocol: "tcp", port: 4100 } as PortAllocation;
    expect(resolveAllocationUrls([allocation], [], new Set(["web"]), { web: "https://127.0.0.1:4100" })).toEqual({ web: "https://127.0.0.1:4100" });
  });

  it("rejects undeclared public listeners owned by a local process", async () => {
    await expect(verifyOwnedLoopbackListeners("app", [], process.pid, {
      listeners: [{ protocol: "tcp", host: "0.0.0.0", port: 4100, pid: process.pid, source: "os" }],
      inspection: { tcp: true, udp: true, docker: false },
    })).rejects.toThrow(/exposed port 4100 beyond loopback/);
  });
});
