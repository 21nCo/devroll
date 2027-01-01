import { composeRoutes, startOwnedLocalDaemon, type ComposedRoute } from "@devroll/local-daemon";
import {
  AGENT_FEATURE,
  DAEMON_FEATURES,
  daemonInfoSchema,
  daemonPath,
  parseMessage,
  safeParseMessage,
  SCHEMA_VERSION,
  tokenFromAuthorization,
  tokenFromWebSocketProtocols,
  type DaemonEndpointName,
  type DaemonInfo,
} from "@iterbar/core";
import { removeFile, syncDirectory, temporaryPath, writeNewFile } from "../store/files.js";
import { openFeedbackStore } from "../store/index.js";
import { createDaemonAgent, releaseBarFeedback, type AgentOptions, type DaemonAgent } from "./agent.js";
import { UpdateAnnouncement } from "./announcement.js";
import { ControlPages, ControlRunLog } from "./controls.js";
import { EventHub } from "./events.js";
import { toHttpError } from "./http.js";
import { handleRoute, KeyedSerializer, matchRoute, SlotRegistry } from "./routes.js";

export interface StartDaemonOptions {
  /** Absolute path of the project whose `.iterbar/` store the daemon serves. It must exist. */
  readonly projectRoot: string;
  /** Enables agent chat so any script in the page can use the agent and answer its approval questions. Defaults to false. */
  readonly agentChat?: boolean;
  /**
   * Receives unexpected errors, which clients only see as `internal`. Defaults to writing them to stderr. It may
   * be async; it is never awaited, and its failure is ignored, whether it throws or returns a promise (or
   * thenable) that rejects. Reporting never changes what a client, or the caller of `startDaemon`, sees, and never
   * crashes the process with an unhandled rejection.
   */
  readonly onError?: (error: unknown) => void;
  /** Wall clock in epoch milliseconds for the store's timestamps; defaults to `Date.now`. */
  readonly now?: () => number;
  /**
   * Elapsed-time clock in milliseconds that decides when the in-memory update announcement expires; defaults to
   * `suspendAwareElapsed`. Unlike `now`, a wall-clock step never moves it.
   */
  readonly elapsed?: () => number;
  /** How long a dev page gets to answer a control request; defaults to 10 seconds. */
  readonly controlTimeoutMs?: number;
}

export interface RunningDaemon {
  /** What `.iterbar/daemon.json` holds while the daemon runs. */
  readonly info: DaemonInfo;
  /** `http://127.0.0.1:<port>`. */
  readonly url: string;
  /** Resolves once the daemon has shut down. */
  readonly closed: Promise<void>;
  /**
   * Shuts down: closes event streams, lets in-flight requests finish (briefly), removes `daemon.json`, then
   * releases the store. Idempotent.
   */
  close(): Promise<void>;
}

/** Reports an error as `onError` would, to stderr by default; a reporter that fails is ignored. */
function reportSafely(onError: ((error: unknown) => void) | undefined): (error: unknown) => void {
  const report = onError ?? ((error: unknown) => {
    process.stderr.write(`iterbar daemon: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  });
  return (error) => {
    try {
      void Promise.resolve(report(error) as unknown).catch(() => undefined);
    } catch {
      // Reporting never changes what the daemon does.
    }
  };
}

/**
 * Takes Iterbar's store lock before listening and holds it until daemon.json has been removed.
 * The lock allows a new start to replace the metadata an earlier daemon left behind.
 */
export function startDaemon(options: StartDaemonOptions): Promise<RunningDaemon> {
  return startDaemonWithAgent(options, options.agentChat === true ? {} : false);
}

/** {@link startDaemon}, with the built-in agent's parts replaceable; `false` starts the daemon without one. */
export async function startDaemonWithAgent(options: StartDaemonOptions, agentOptions: AgentOptions | false): Promise<RunningDaemon> {
  const store = await openFeedbackStore(options.projectRoot, options.now ? { now: options.now } : {});
  if (agentOptions === false) await releaseBarFeedback(store).catch(async (error: unknown) => { await store.close(); throw error; });
  const slots = new SlotRegistry();
  const statusChanges = new KeyedSerializer();
  const controls = new ControlPages(options.controlTimeoutMs === undefined ? {} : { timeoutMs: options.controlTimeoutMs });
  const controlRuns = new ControlRunLog(store.paths.directory, store.paths.tmpDirectory, {
    projectRoot: store.paths.projectRoot,
    ...(options.now ? { now: options.now } : {}),
    onError: reportSafely(options.onError),
    assertHeld: () => store.assertHeld(),
  });
  const events = new EventHub({ onClient: (client, request) => controls.attach(client, request) });
  const announcement = new UpdateAnnouncement({
    ...(options.now ? { now: options.now } : {}),
    ...(options.elapsed ? { elapsed: options.elapsed } : {}),
    onChange: (current) => events.publish({ schemaVersion: SCHEMA_VERSION, type: "update.announced", announcement: current }),
  });

  // The built-in agent is an addition: a daemon whose agent cannot be set up serves everything else as before.
  let agent: DaemonAgent | null = null;
  if (agentOptions !== false) {
    agent = await createDaemonAgent({
      store, statusChanges, publish: (event) => events.publish(event), onError: reportSafely(options.onError),
    }, agentOptions).catch((error: unknown) => {
      reportSafely(options.onError)(error);
      return null;
    });
  }
  const agentRoutes = agent ? composeRoutes<DaemonInfo>([agent.iteration.routes]) : null;
  const running = agent;
  // The item is gone whatever becomes of its conversation, so a failure here is reported, not answered.
  const onDeleted = running ? (feedbackIds: readonly string[]) => running.forget(feedbackIds).catch(reportSafely(options.onError)) : null;

  return startOwnedLocalDaemon<DaemonEndpointName | ComposedRoute<DaemonInfo>, DaemonInfo>({
    name: "iterbar",
    dataDirectory: store.paths.directory,
    describe: (info) => parseMessage(daemonInfoSchema, {
      schemaVersion: SCHEMA_VERSION,
      ...info,
      projectRoot: store.paths.projectRoot,
      features: [...DAEMON_FEATURES, ...(agent ? [AGENT_FEATURE] : [])],
    }, "daemon info"),
    schemaVersion: SCHEMA_VERSION,
    readToken: (request) => tokenFromAuthorization(request.headers.authorization),
    forbiddenOriginMessage: "Browser requests must come from an origin registered with POST /origins",
    mapError: toHttpError,
    onError: options.onError,
    // Run-log writes finish before the store lock is released.
    onClose: async () => {
      announcement.close();
      // Agent sessions stop, and what their last turns change in the feedback is written, before the store closes.
      await agent?.close().catch(reportSafely(options.onError));
      await controlRuns.close();
      await store.close();
    },
    routes: {
      // Iterbar's own routes first; the agent's are all under their own prefix.
      match(method, pathname) {
        const own = matchRoute(method, pathname, agent !== null);
        return own.kind === "not_found" && agentRoutes ? agentRoutes.match(method, pathname) : own;
      },
      handle: (name, context) => (typeof name === "string"
        ? handleRoute(name, { ...context, store, slots, events, statusChanges, controls, controlRuns, announcement, ...(onDeleted ? { onDeleted } : {}) })
        : agentRoutes?.handle(name, context)),
    },
    upgrade: {
      readToken: (request) => tokenFromWebSocketProtocols(request.headers["sec-websocket-protocol"]),
      accept(request, url, socket, head) {
        if (agent?.hub.upgrade.accept(request, url, socket, head)) return true;
        if (url.pathname !== daemonPath("events") || request.method !== "GET") return false;
        events.accept(request, socket, head);
        return true;
      },
      close: async () => {
        controls.close();
        await Promise.all([events.close(), agent?.hub.close()]);
      },
    },
  }, {
    async stage(data, mode) {
      const path = temporaryPath(store.paths.tmpDirectory, "daemon");
      await writeNewFile(path, data, mode);
      return { path, cleanup: () => removeFile(path) };
    },
    removeFile,
    syncDirectory,
    tokenFromInfo(json) {
      const current = safeParseMessage(daemonInfoSchema, json, "daemon info");
      return current.success ? current.data.token : undefined;
    },
  });
}
