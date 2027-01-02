import { randomInt } from "node:crypto";
import { createSocket } from "node:dgram";
import net from "node:net";
import { afterAll, vi } from "vitest";

import { closeListener, loopback, tryListen, unsupportedAddress } from "./proxy-test-listeners.mjs";

const firstPort = 22000;
const blockCount = 1500;
const blockSize = 5;

// On macOS every TLS site also listens on one fixed port, which the proxy of this computer may hold. The code that
// asks for it gets a port of this test file instead; a call that names a platform keeps the real answer.
vi.mock("../src/ports/forward.js", async (importOriginal) => {
  const original = await importOriginal();
  return { ...original, forwardTargetPortFor: (...platform) => platform.length || process.platform !== "darwin" ? original.forwardTargetPortFor(...platform) : Number(process.env.DEVFN_TEST_FORWARD_TARGET_PORT) };
});

async function tcpAvailable(port, host) {
  const probe = net.createServer((socket) => socket.destroy());
  if (!await tryListen(probe, port, host)) return false;
  await closeListener(probe);
  return true;
}

async function httpsDatagramAvailable(port, host) {
  const family = host === loopback ? "udp4" : "udp6";
  const socket = createSocket(family);
  return await new Promise((resolve) => {
    socket.once("error", (error) => {
      socket.close();
      resolve(unsupportedAddress(error));
    });
    socket.bind(port, host, () => socket.close(() => resolve(true)));
  });
}

async function assignProxyPorts() {
  // These blocks are below the usual ephemeral range. Hold each block's first
  // port for the whole test file so no other DevFn test worker chooses it.
  const ipv6 = await tcpAvailable(0, "::1").catch((error) => {
    if (unsupportedAddress(error)) return false;
    throw error;
  });
  const hosts = ipv6 ? [loopback, "::1"] : [loopback];
  const firstBlock = randomInt(blockCount);
  for (let offset = 0; offset < blockCount; offset += 1) {
    const leasePort = firstPort + ((firstBlock + offset) % blockCount) * blockSize;
    const lease = net.createServer((socket) => socket.destroy());
    if (!await tryListen(lease, leasePort)) continue;
    lease.unref();
    let assigned = false;
    try {
      const [adminPort, httpPort, httpsPort, forwardPort] = [leasePort + 1, leasePort + 2, leasePort + 3, leasePort + 4];
      const available = await Promise.all(hosts.flatMap((host) => [
        tcpAvailable(adminPort, host), tcpAvailable(httpPort, host), tcpAvailable(httpsPort, host), httpsDatagramAvailable(httpsPort, host),
        tcpAvailable(forwardPort, host), httpsDatagramAvailable(forwardPort, host),
      ]));
      if (!available.every(Boolean)) continue;
      Object.assign(process.env, {
        DEVFN_PROXY_ADMIN_PORT: String(adminPort),
        DEVFN_PROXY_HTTP_PORT: String(httpPort),
        DEVFN_PROXY_HTTPS_PORT: String(httpsPort),
        DEVFN_TEST_FORWARD_TARGET_PORT: String(forwardPort),
      });
      afterAll(async () => await closeListener(lease));
      assigned = true;
      return;
    } finally {
      if (!assigned) await closeListener(lease);
    }
  }
  throw new Error("No free DevFn test proxy port block is available.");
}

await assignProxyPorts();
