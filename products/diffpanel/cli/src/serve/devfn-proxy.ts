import {
  ADMIN_PORT_ENV, allocateEphemeralPort, defaultStateDir, effectiveProxySettings, HTTP_PORT_ENV, HTTPS_PORT_ENV,
  type ProxySettings, withRoutingLock,
} from "@devfn/ports";
import { stopProcessGroup } from "@devfn/processes";
import { CaddyProxyController } from "@devfn/proxy";
import { attach, type AttachHandle, type AttachOptions } from "@devfn/proxy/attach";

/** The https port of the address without DevFn's setup. No administrator is needed to use it. */
const FALLBACK_HTTPS_PORT = 8443;
/** Leaves the rest of the 5 s that `serve --stop` waits to the release of the name. */
const PROXY_STOP_MS = 1_500;

type Target = Pick<AttachOptions, "name" | "port" | "signal">;

function proxyEnvironment({ adminPort, httpPort, httpsPort }: ProxySettings): NodeJS.ProcessEnv {
  return {
    ...process.env,
    [ADMIN_PORT_ENV]: String(adminPort), [HTTP_PORT_ENV]: String(httpPort), [HTTPS_PORT_ENV]: String(httpsPort),
  };
}

/**
 * Serves the name over https without DevFn's setup, on the proxy every DevFn project shares, with the ports that proxy
 * has or would start with. On Linux those default to 80 and 443, which need an administrator. When the shared proxy
 * would have to start there, Diffpanel runs one of its own instead: the shared one on other ports would refuse every
 * later `devfn up` that asks for the default ones, also after Diffpanel stopped.
 */
export async function attachWithoutSetup(target: Target): Promise<AttachHandle> {
  const { running, settings } = await effectiveProxySettings(defaultStateDir(process.env), process.env);
  if (!running && settings.httpsPort < 1024) return attachToOwnProxy(target);
  return attach({ ...target, env: proxyEnvironment(settings) });
}

/** A DevFn proxy with its own state and ports, which runs only while Diffpanel uses it. */
async function attachToOwnProxy(target: Target): Promise<AttachHandle> {
  const stateDir = `${defaultStateDir(process.env)}-diffpanel`;
  // One that a killed `serve` left behind keeps its ports.
  const left = await effectiveProxySettings(stateDir, process.env);
  const env = proxyEnvironment(left.running ? left.settings : {
    adminPort: await allocateEphemeralPort(), httpPort: await allocateEphemeralPort(), httpsPort: FALLBACK_HTTPS_PORT,
  });
  try {
    const handle = await attach({ ...target, stateDir, env });
    return {
      ...handle,
      async release() {
        await handle.release();
        await stopUnusedProxy(stateDir, env);
      },
    };
  } catch (error) {
    // The proxy may have started before the attach failed or was cancelled. The attach error is the one to report.
    await stopUnusedProxy(stateDir, env).catch(() => undefined);
    throw error;
  }
}

/** Stops the proxy unless another `serve` still has its name there. DevFn itself keeps a proxy without routes running. */
async function stopUnusedProxy(stateDir: string, env: NodeJS.ProcessEnv): Promise<void> {
  // Every route change takes this lock, so none can be added between the check and the stop.
  await withRoutingLock(stateDir, async () => {
    const { running, owner } = await effectiveProxySettings(stateDir, env);
    if (!running || !owner) return;
    const proxy = new CaddyProxyController(stateDir, undefined, undefined, undefined, undefined, { env });
    if ((await proxy.routes()).length > 0) return;
    await stopProcessGroup(owner, "Diffpanel's local proxy", PROXY_STOP_MS);
  });
}
