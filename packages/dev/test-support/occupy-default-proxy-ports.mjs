import http from "node:http";
import { closeListener, tryListen } from "./proxy-test-listeners.mjs";

async function occupy(port) {
  const server = http.createServer((_request, response) => {
    response.writeHead(503, { Connection: "close" });
    response.end("DevFn test: machine proxy port is occupied");
  });
  return await tryListen(server, port) ? server : undefined;
}

export async function setup() {
  // Not 8443: the proxy of this computer may hold it or come back to it.
  const ports = process.platform === "darwin" ? [2019, 8080] : [2019];
  const servers = [];
  const close = async () => { await Promise.all(servers.map(closeListener)); };
  try {
    for (const port of ports) {
      const server = await occupy(port);
      if (server) servers.push(server);
    }
  } catch (error) {
    await close();
    throw error;
  }
  return close;
}
