import { streamPageVideo } from '../browser-runner/index.js';
import { settleAction } from '../browser-runner/action-settlement.js';
import { limitLocalFiles, type LocalFileCheck } from '../browser-runner/local-files.js';
import { canReopenAddress, verifyWorkspaceAddress } from './workspace-address.js';
import { readEventSinkFamily, readEventSinkPage, type EventPageOptions, assertArtifactIdentifier, childArtifactIdentifier, MAX_ARTIFACT_IDENTIFIER_LENGTH } from '../storage/index.js';
import { createServer, type Server as NetServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { Writable, type Readable } from 'node:stream';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { createReadStream, realpathSync } from 'node:fs';
import { z, type ZodType } from 'zod';
import { defaultStateDir, readWorkspaceConfiguration, untrustedConfiguration } from '@devroll/dev/config';
import YAML from 'yaml';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { CallToolResult, JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import {
  McpFnRegistry,
  createMcpFnServer,
  type McpFnManifest,
  type McpFnObjectSchema,
} from '@mcpfn/core';

import {
  auditDesignBundle,
  extractDesignTokenMap,
  loadCheckpointAuditBundle,
} from '../analyzers/index.js';
import {
  BrowserRunner,
  createPageCheckpointSource,
  performPageAction,
  resolveSemanticTarget,
} from '../browser-runner/index.js';
import {
  createSuccessEnvelope,
  createErrorEnvelope,
  parseBrowserFlow,
  type BrowserFlow,
  type FlowAssertion,
  createProbefnError,
  isProbefnError,
  ERROR_CODES,
  loadConfig,
  toErrorEnvelope,
  type RunManifest,
  type CheckpointManifest,
  type BrowserEngine,
  type ErrorCode,
  type JsonObject,
  type JsonValue,
  type ProbefnConfig,
  type SessionMode,
  type ProbefnEnvelope,
} from '../contracts/index.js';
import {
  captureEventDeltaBaseline,
  AuthProfileStore,
  checkpointSuccessEnvelope,
  createCheckpoint,
  diffEventDeltaSummary,
  SessionManager,
  type CreatedCheckpoint,
  type SessionState,
} from '../core/index.js';
import { DevServerManager } from '../dev-server/index.js';
import { stopRecordedDevServer } from '../dev-server/process-ownership.js';
import { ArtifactStore, SessionOwnership, type StorageCaps } from '../storage/index.js';
import { compareBaseline, DEFAULT_BASELINE_ROOT, recordBaseline } from '../visual-baselines/index.js';

export { strictObjectSchema } from './schema.js';
import { getBaselineTools } from './tools/baseline.js';
import { getAuthTools } from './tools/auth.js';
import { getCheckpointTools } from './tools/checkpoint.js';
import { getDesignTools } from './tools/design.js';
import { getPageTools } from './tools/page.js';
import { getReportTools } from './tools/report.js';
import { getSessionTools } from './tools/session.js';
import {
  captureFlowEventPositions,
  evaluateFlowCheck,
  formatFailedFlowAssertion,
  type CheckEventSink,
  type FlowEventPositions,
} from './flow-expect.js';
import { assertPageAction } from '../contracts/page-actions.js';
import { canonicalRepoRoot, isMissingPath, isWithinRoot, openContainedFile } from '../storage/contained-read.js';
import { loadIsolatedProbeConfig } from './config-loader.js';

const SERVER_VERSION = '0.0.0';
const MCP_SERVER_INFO = {
  name: 'probefn',
  version: SERVER_VERSION,
  instructions: 'Run deterministic browser probes and inspect their regression artifacts.',
};
const FALLBACK_ARTIFACT_ROOT = '.artifacts';

export interface ServeMcpServerOptions {
  repoRoot: string;
  transport: 'stdio' | 'tcp';
  tcpPort?: number;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  io?: { stdout: NodeJS.WritableStream; stderr: NodeJS.WritableStream };
}

export interface McpTextContent {
  type: 'text';
  text: string;
}

export interface McpToolResponse {
  content: McpTextContent[];
  structuredContent: ProbefnEnvelope<JsonValue>;
  isError: boolean;
}

export interface ToolContext {
  runtime: ProbefnRuntime;
}

export interface ToolDefinition<TArgs extends JsonObject = JsonObject> {
  name: string;
  description: string;
  inputSchema: JsonObject;
  schema: ZodType<TArgs>;
  execute(args: TArgs, context: ToolContext): Promise<ProbefnEnvelope<JsonValue>>;
}

interface RegisteredSessionScope {
  artifactRoot: string;
}

interface SessionScope {
  artifactRoot: string;
  artifactStore: ArtifactStore;
  sessionManager: SessionManager;
  devServerManager: DevServerManager;
}

interface SessionContext {
  scope: SessionScope;
  session: SessionState;
}

interface PlaybackSessionResult<TValue> {
  value: TValue;
  sinkPaths: {
    consoleSinkPath: string;
    pageErrorSinkPath: string;
    networkSinkPath: string;
  };
  storageStatePath: string;
}

type PlaybackInput = {
  page: Awaited<ReturnType<BrowserRunner['startSession']>>['page'];
  sinkPaths: Awaited<ReturnType<BrowserRunner['startSession']>>['sinkPaths'];
  flushEvents: () => Promise<void>;
};

interface FlowPlayback {
  sessionId: string;
  browser: Awaited<ReturnType<BrowserRunner['startSession']>>;
}

// In-flight operations retain this flag without a runtime-global history of closed connections.
export interface RuntimeTransportContext { closed: boolean }

interface RuntimeSessionOwner {
  sessionId: string;
  runId: string;
  artifactRoot: string;
  lease: SessionOwnership;
  transport: RuntimeTransportContext | undefined;
  persistent: boolean;
  operation?: { controller: AbortController; done: Promise<void> };
  closing: boolean;
  browser?: {
    runner: BrowserRunner;
    id: string;
    started: ReturnType<BrowserRunner['startSession']>;
    closed?: Awaited<ReturnType<BrowserRunner['stopSession']>>;
    closing?: Promise<void>;
  };
}

export interface ProbefnRuntimeOptions {
  cleanupTimeoutMs?: number;
  configuration?: 'command-line';
  env?: NodeJS.ProcessEnv;
}

export class ProbefnRuntime {
  private readonly cleanupTimeoutMs: number;
  private readonly env: NodeJS.ProcessEnv;
  private readonly configurationRoot: string | undefined;
  private readonly transportCleanup = new Map<RuntimeTransportContext, Promise<void>>();

  public async awaitCleanup<T>(task: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([task, new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(createProbefnError({ code: 'E_INTERNAL',
          message: 'Cleanup has not settled; ownership remains held until its work finishes.', retryable: true,
          details: { cleanupPending: true, cleanupTimeoutMs: this.cleanupTimeoutMs } })), this.cleanupTimeoutMs);
      })]);
    } finally { if (timer) clearTimeout(timer); }
  }

  private readonly transportScope = new AsyncLocalStorage<RuntimeTransportContext>();
  private readonly operationScope = new AsyncLocalStorage<RuntimeSessionOwner>();
  private readonly sessionOwners = new Map<string, RuntimeSessionOwner>();

  public operationSignal(): AbortSignal | undefined { return this.requestSignal.getStore(); }

  public withRequestSignal<T>(signal: AbortSignal | undefined, execute: () => Promise<T>): Promise<T> {
    return signal ? this.requestSignal.run(signal, execute) : execute();
  }

  public withTransport<T>(transport: RuntimeTransportContext, execute: () => Promise<T>): Promise<T> {
    return this.transportScope.run(transport, execute);
  }

  public isSessionOperation(sessionId: string): boolean {
    const owner = this.operationScope.getStore();
    if (owner?.sessionId !== sessionId) return false;
    owner.lease.assertOwned();
    return true;
  }

  public async withSessionOperation<T>(sessionId: string, execute: () => Promise<T>, initial?: { artifactRoot: string; runId: string; maxOwnershipSlots?: number }, resident = false): Promise<T> {
    if (this.isSessionOperation(sessionId)) return execute();
    const transport = this.transportScope.getStore();
    if (transport?.closed) throw new Error('MCP transport is closing.');
    let owner = this.sessionOwners.get(sessionId);
    if (owner && initial && (owner.runId !== initial.runId || owner.artifactRoot !== initial.artifactRoot)) {
      throw createProbefnError({ code: 'E_SESSION_ALREADY_RUNNING', message: 'Owned session identity differs from requested run or artifact root.', retryable: false });
    }
    if (owner && (owner.transport !== transport || owner.operation || owner.closing)) {
      throw createProbefnError({ code: 'E_SESSION_ALREADY_RUNNING', message: 'Another caller owns this session operation.', retryable: true });
    }
    if (!owner) {
      const context = initial ? undefined : await this.resolveSessionContext(sessionId);
      const artifactRoot = initial?.artifactRoot ?? context!.scope.artifactRoot;
      const runId = initial?.runId ?? context!.session.runId;
      if (initial) {
        await this.verifyWorkspacePath({ filename: this.createScope(artifactRoot).sessionManager.getStatePath(sessionId), kind: 'file' });
        await this.verifyWorkspacePath({ filename: path.posix.join(artifactRoot, 'runs', runId), kind: 'directory' });
      }
      const lease = await SessionOwnership.acquire({ repoRoot: this.repoRoot, artifactRoot, sessionId, runId,
        ...(initial?.maxOwnershipSlots !== undefined ? { maxOwnershipSlots: initial.maxOwnershipSlots } : {}) });
      if (transport?.closed) { lease.release(); throw new Error('MCP transport closed during ownership acquisition.'); }
      owner = { sessionId, runId, artifactRoot, lease, transport, persistent: Boolean(transport && (initial || resident)), closing: false };
      this.sessionOwners.set(sessionId, owner);
      if (!initial) {
        try {
          const current = await this.resolveSessionContext(sessionId);
          if (current.session.runId !== runId || current.scope.artifactRoot !== artifactRoot) throw new Error('Session identity changed during ownership acquisition.');
        } catch (error) { lease.release(); this.sessionOwners.delete(sessionId); throw error; }
      }
    }
    owner.lease.assertOwned();
    const controller = new AbortController();
    const parent = this.requestSignal.getStore();
    const abort = () => controller.abort(parent?.reason);
    parent?.addEventListener('abort', abort, { once: true });
    if (parent?.aborted) abort();
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    owner.operation = { controller, done };
    try {
      controller.signal.throwIfAborted();
      return await owner.lease.run(() => this.operationScope.run(owner, () => this.requestSignal.run(controller.signal, execute)));
    } finally {
      parent?.removeEventListener('abort', abort);
      delete owner.operation;
      if (!owner.persistent && !owner.browser) { owner.lease.release(); this.sessionOwners.delete(sessionId); }
      finish();
    }
  }

  public async cancelSessionOperation(sessionId: string): Promise<void> {
    const owner = this.sessionOwners.get(sessionId);
    if (!owner || this.isSessionOperation(sessionId)) return;
    if (owner.transport !== this.transportScope.getStore()) throw createProbefnError({ code: 'E_SESSION_ALREADY_RUNNING', message: 'Session belongs to another transport.', retryable: true });
    if (owner.operation) {
      owner.operation.controller.abort(new Error('Session stop requested.'));
      await this.awaitCleanup(owner.operation.done);
    }
  }

  /**
   * Keep the active owner's lease after the current operation returns. A
   * started dev server's output callbacks inherit this lease, so it stays valid
   * until stopSession releases it (or the process exits, which frees the lock).
   */
  public retainSessionOwner(sessionId: string): void {
    const owner = this.operationScope.getStore();
    if (owner?.sessionId !== sessionId) throw new Error('Only the active owner can retain a session.');
    owner.persistent = true;
  }

  /** The active owner's run and artifact root, for cleanup without persisted session state. */
  public activeOwnerRun(sessionId: string): { runId: string; artifactRoot: string; closing: boolean } | undefined {
    const owner = this.operationScope.getStore();
    return owner?.sessionId === sessionId ? { runId: owner.runId, artifactRoot: owner.artifactRoot, closing: owner.closing } : undefined;
  }

  public releaseSessionOwner(sessionId: string): void {
    const owner = this.operationScope.getStore();
    if (owner?.sessionId !== sessionId) throw new Error('Only the active owner can release a session.');
    owner.lease.release();
    this.sessionOwners.delete(sessionId);
  }

  public async closeTransport(transport: RuntimeTransportContext): Promise<void> {
    transport.closed = true;
    let task = this.transportCleanup.get(transport);
    if (!task) {
      const owners = [...this.sessionOwners.values()].filter(owner => owner.transport === transport);
      // Signal every owner first; one stalled cleanup cannot delay another client's session cancellation.
      for (const owner of owners) { owner.closing = true; owner.operation?.controller.abort(new Error('MCP transport closed.')); }
      task = (async () => {
        const results = await Promise.allSettled(owners.map(async owner => {
          await owner.operation?.done;
          if (this.sessionOwners.get(owner.sessionId) !== owner) return;
          await owner.lease.run(() => this.operationScope.run(owner, () => stopSession(this, owner.sessionId)));
        }));
        const errors = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map(result => result.reason as unknown);
        if (errors.length === 1) throw errors[0];
        if (errors.length > 1) throw new AggregateError(errors, 'MCP session cleanup failed.');
      })();
      this.transportCleanup.set(transport, task);
      void task.then(() => this.transportCleanup.delete(transport), () => this.transportCleanup.delete(transport));
    }
    await this.awaitCleanup(task);
  }

  private traceDestination(scope: SessionScope, runId: string): string {
    return path.posix.join(path.posix.dirname(scope.artifactStore.getRunPaths(runId).tracePath), `browser-${randomUUID()}.trace.zip`);
  }

  private async recordTrace(sessionId: string, tracePath: string): Promise<void> {
    const owner = this.operationScope.getStore();
    owner?.lease.assertOwned();
    const { scope, session } = await this.resolveSessionContext(sessionId);
    const patch = { artifacts: {
      tracePath, tracePaths: [...new Set([...(session.artifacts.tracePaths ?? []), ...(session.artifacts.tracePath ? [session.artifacts.tracePath] : []), tracePath])],
    } };
    const integrity = await scope.artifactStore.recoverEventWrites(session.runId);
    if (session.status === 'failed' || integrity.failed) await scope.sessionManager.markFailed(sessionId, patch);
    else if (session.status === 'completed') await scope.sessionManager.markCompleted(sessionId, patch);
    else await scope.sessionManager.markRunning(sessionId, patch);
    await scope.artifactStore.acknowledgeTraceScratch(session.runId, tracePath);
  }

  public async flushSessionTrace(sessionId: string): Promise<string | null> {
    const owner = this.operationScope.getStore();
    const transient = this.playbackScope.getStore();
    owner?.lease.assertOwned();
    let trace: string;
    if (owner?.sessionId === sessionId && owner.browser) {
      const scope = this.createScope(owner.artifactRoot);
      await owner.browser.started;
      trace = await owner.browser.runner.flushTrace(owner.browser.id, this.traceDestination(scope, owner.runId));
    } else if (transient?.sessionId === sessionId) {
      trace = await transient.runner.flushTrace(transient.id, this.traceDestination(transient.scope, transient.runId));
    } else return null;
    await this.recordTrace(sessionId, trace);
    return trace;
  }

  public hasActiveFlow(sessionId: string): boolean { return this.activeFlows.has(sessionId); }

  public async closeSessionBrowser(sessionId: string, saveTrace = true): Promise<void> {
    const owner = this.operationScope.getStore();
    if (owner?.sessionId !== sessionId || !owner.browser) return;
    const browser = owner.browser;
    browser.closing ??= (async () => {
      try {
        browser.closed ??= await browser.runner.stopSession(browser.id, { saveTrace });
        if (browser.closed.tracePath) await this.recordTrace(sessionId, browser.closed.tracePath);
        delete owner.browser;
      } catch (error) {
        if (!browser.runner.hasSession(browser.id) && !browser.closed) delete owner.browser;
        if (!browser.runner.hasSession(browser.id) && !browser.closed && error && typeof error === 'object' && 'code' in error && error.code === 'E_SESSION_NOT_FOUND') {
          delete owner.browser;
          return;
        }
        throw error;
      }
    })();
    try { await browser.closing; }
    finally { delete browser.closing; }
  }

  private async withResidentPlayback<T>(session: SessionState, execute: (input: PlaybackInput) => Promise<T>, options: { flow?: boolean; signal?: AbortSignal; video?: boolean }, storageStatePath?: string): Promise<PlaybackSessionResult<T>> {
    const owner = this.operationScope.getStore()!;
    if (options.video) throw createProbefnError({ code: 'E_CONFIG_INVALID', message: 'Video finalization closes its page; use an explicit ephemeral CLI capture instead of a resident session.', retryable: false });
    const scope = this.createScope(owner.artifactRoot);
    if (session.status === 'completed' || session.status === 'failed') throw createProbefnError({ code: 'E_SESSION_NOT_FOUND', message: 'Browser session has already ended.', retryable: false });
    const signal = options.signal ?? this.requestSignal.getStore();
    signal?.throwIfAborted();
    if (!owner.browser) {
      const runner = new BrowserRunner({ repoRoot: this.repoRoot, artifactStore: scope.artifactStore, now: this.now });
      const id = childArtifactIdentifier(session.sessionId, 'resident', randomUUID());
      const started = runner.startSession({ sessionId: id, runId: session.runId, browser: session.browser,
        deterministic: session.deterministic, initialUrl: session.resolvedUrl!, localFileCheck: this.localFileCheck(), ...(storageStatePath ? { storageStatePath } : {}),
        trace: { enabled: true, relativeTracePath: this.traceDestination(scope, session.runId) } });
      owner.browser = { runner, id, started };
    }
    const browser = owner.browser;
    const abort = () => { void owner.lease.run(() => this.operationScope.run(owner, () => this.closeSessionBrowser(session.sessionId))).catch(() => undefined); };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    let executionError: unknown;
    const finalizePlayback = async () => {
      signal?.removeEventListener('abort', abort);
      try {
        if (signal?.aborted) {
          await this.closeSessionBrowser(session.sessionId);
          await scope.sessionManager.markFailed(session.sessionId);
        } else if (owner.browser) await this.flushSessionTrace(session.sessionId);
      } catch (cleanupError) {
        try { await this.closeSessionBrowser(session.sessionId, false); }
        catch (closeError) {
          throw new AggregateError([executionError, cleanupError, closeError].filter(Boolean), 'Resident playback cleanup failed.', { cause: closeError });
        }
        await scope.sessionManager.markFailed(session.sessionId);
        if (executionError) {
          throw new AggregateError([executionError, cleanupError], 'Resident playback and trace finalization failed.', { cause: cleanupError });
        }
        throw cleanupError;
      }
    };
    try {
      const started = await browser.started;
      signal?.throwIfAborted();
      const invoke = () => execute({ page: started.page, sinkPaths: started.sinkPaths, flushEvents: () => started.eventCapture.flush() });
      const value = await (options.flow ? this.flowPlayback.run({ sessionId: session.sessionId, browser: started }, invoke) : invoke());
      signal?.throwIfAborted();
      const auth = new AuthProfileStore({ repoRoot: this.repoRoot, artifactStore: scope.artifactStore });
      return { value, sinkPaths: started.sinkPaths, storageStatePath: await auth.writeSessionStorageState({ runId: session.runId, storageState: await started.page.context().storageState() }) };
    } catch (error) { executionError = error; throw error; }
    finally { await finalizePlayback(); }
  }

  private readonly playbackScope = new AsyncLocalStorage<{ sessionId: string; runId: string; runner: BrowserRunner; id: string; scope: SessionScope }>();
  private readonly playbackOwners = new Set<string>();
  private readonly flowPlayback = new AsyncLocalStorage<FlowPlayback>();
  private readonly requestSignal = new AsyncLocalStorage<AbortSignal>();
  private readonly rejectedArguments = new AsyncLocalStorage<true>();
  private readonly activeFlows = new Map<string, { controller: AbortController; done: Promise<void>; cleanupError?: unknown }>();

  public async cancelFlow(sessionId: string): Promise<void> {
    const active = this.activeFlows.get(sessionId);
    if (active) {
      active.controller.abort(new Error('Flow cancelled by session stop.'));
      await active.done;
      if (active.cleanupError) throw active.cleanupError;
    }
  }

  public isInFlow(sessionId: string): boolean {
    return this.flowPlayback.getStore()?.sessionId === sessionId;
  }

  public async withFlow<T>(
    session: SessionState,
    execute: (playback: PlaybackInput, signal: AbortSignal) => Promise<T>,
    finalize: () => Promise<void>,
    prepare?: (signal: AbortSignal) => Promise<void>,
  ): Promise<T> {
    if (this.activeFlows.has(session.sessionId)) {
      throw createProbefnError({ code: 'E_SESSION_ALREADY_RUNNING', message: 'A flow already owns this session.', retryable: true });
    }
    const controller = new AbortController();
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    const parent = this.requestSignal.getStore();
    const abort = () => controller.abort(parent?.reason);
    parent?.addEventListener('abort', abort, { once: true });
    if (parent?.aborted) abort();
    this.activeFlows.set(session.sessionId, { controller, done });
    try {
      controller.signal.throwIfAborted();
      if (prepare) {
        const resident = this.operationScope.getStore()?.browser;
        if (resident) await (await resident.started).eventCapture.flush();
        await prepare(controller.signal);
        controller.signal.throwIfAborted();
      }
      const result = await this.withPlaybackSession(session,
        playback => execute(playback, controller.signal), { flow: true, signal: controller.signal });
      controller.signal.throwIfAborted();
      await finalize();
      controller.signal.throwIfAborted();
      return result.value;
    } finally {
      parent?.removeEventListener('abort', abort);
      this.activeFlows.delete(session.sessionId);
      finish();
    }
  }
  private readonly repoRoot: string;
  private readonly now: () => string;
  private readonly devServerManagers = new Map<string, DevServerManager>();
  private readonly sessionScopes = new Map<string, RegisteredSessionScope>();

  public constructor(repoRoot: string, now: () => string = () => new Date().toISOString(), options: ProbefnRuntimeOptions = {}) {
    const cleanupTimeoutMs = options.cleanupTimeoutMs ?? 30000;
    if (!Number.isSafeInteger(cleanupTimeoutMs) || cleanupTimeoutMs < 1 || cleanupTimeoutMs > 300000) throw new TypeError('cleanupTimeoutMs must be an integer from 1 through 300000.');
    this.cleanupTimeoutMs = cleanupTimeoutMs;
    this.repoRoot = repoRoot;
    this.env = { ...(options.env ?? process.env) };
    this.configurationRoot = options.configuration === 'command-line' ? undefined : realpathSync(repoRoot);
    this.now = now;
  }

  public listTools(): ToolDefinition[] {
    return [
      ...getSessionTools(),
      ...getAuthTools(),
      ...getPageTools(),
      ...getCheckpointTools(),
      ...getDesignTools(),
      ...getBaselineTools(),
      ...getReportTools(),
    ];
  }

  /** Preserve Probe's argument diagnostics without dispatching a rejected request. */
  public async handleInvalidToolArguments(name: string, args: unknown, signal?: AbortSignal): Promise<McpToolResponse> {
    return this.rejectedArguments.run(true, () => this.callTool(name, args, signal));
  }

  public async callTool(name: string, args: unknown, signal?: AbortSignal): Promise<McpToolResponse> {
    if (signal) return this.withRequestSignal(signal, () => this.callTool(name, args));
    const tool = this.listTools().find((candidate) => candidate.name === name);
    if (!tool) {
      return this.toToolResult(
        toErrorEnvelope(
          createProbefnError({
            code: 'E_INTERNAL',
            message: `Unknown tool ${name}.`,
            retryable: false,
          }),
        ),
      );
    }

    try {
      const parsedArgs = parseToolArgs(tool.schema, args);
      if (this.rejectedArguments.getStore()) throw createProbefnError({
        code: 'E_MCP_INVALID_ARGS',
        message: 'Invalid MCP tool arguments.',
        retryable: false,
      });
      const envelope = await tool.execute(parsedArgs, {
        runtime: this,
      });
      return this.toToolResult(envelope);
    } catch (error) {
      return this.toToolResult(toErrorEnvelope(error));
    }
  }

  public getRepoRoot(): string {
    return this.repoRoot;
  }

  public async loadConfiguration(filename: string): Promise<ProbefnConfig> {
    const root = this.configurationRoot;
    if (root === undefined) return loadConfig(filename, { cwd: this.repoRoot });
    const { path: canonical, digest } = await readWorkspaceConfiguration(root, filename, 'configPath').catch(error => {
      throw createProbefnError({ code: 'E_CONFIG_INVALID', message: error.message });
    });
    const message = await untrustedConfiguration(root, [{ path: canonical, digest }], defaultStateDir(this.env));
    if (message) throw createProbefnError({ code: 'E_CONFIG_UNTRUSTED', message });
    return loadIsolatedProbeConfig(root, canonical, digest, this.env, this.operationSignal());
  }

  public loadBrowserFlow(filename: string): Promise<BrowserFlow> {
    return loadFlow(this.repoRoot, filename);
  }

  /** The address to open. An MCP server limits it; plain commands do not. */
  public verifyNavigationUrl(url: string): Promise<string> {
    return this.configurationRoot === undefined ? Promise.resolve(url) : verifyWorkspaceAddress(this.configurationRoot, url);
  }

  /** The check for each local file a page loads. Undefined for plain commands, which set no limit. */
  public localFileCheck(): LocalFileCheck | undefined {
    return this.configurationRoot === undefined ? undefined : url => this.verifyNavigationUrl(url);
  }

  protected verifyWorkspacePath(entry: { filename: string; kind: 'file' | 'directory' }): Promise<string> {
    return Promise.resolve(entry.filename);
  }

  /** Checks the path of a login profile, whose files lie outside the run. */
  public async verifyAuthProfile(store: AuthProfileStore, profileId: string): Promise<void> {
    await this.verifyWorkspacePath({ filename: store.getProfileStorageStatePath(profileId), kind: 'file' });
  }

  protected readSession(manager: SessionManager, sessionId: string): Promise<SessionState> {
    return manager.read(sessionId);
  }

  public nowIso(): string {
    return this.now();
  }

  public rememberSession(sessionId: string, artifactRoot: string): void {
    this.sessionScopes.set(sessionId, {
      artifactRoot,
    });
  }

  /**
   * Bind a session ID to the artifact root it was listed from, so that later operations reach that session. A session
   * this runtime already owns stays bound; the result then names the root of the owned one when it is another.
   */
  public bindListedSession(sessionId: string, artifactRoot: string): string | undefined {
    const owned = this.sessionOwners.get(sessionId)?.artifactRoot;
    if (owned === undefined) this.rememberSession(sessionId, artifactRoot);
    else if (path.resolve(this.repoRoot, owned) !== path.resolve(this.repoRoot, artifactRoot)) return owned;
    return undefined;
  }

  /** The artifact root an operation on this session uses: the owned session's, else the last one listed or started, else the default. */
  public sessionRoot(sessionId: string): string {
    return this.sessionOwners.get(sessionId)?.artifactRoot ?? this.sessionScopes.get(sessionId)?.artifactRoot ?? FALLBACK_ARTIFACT_ROOT;
  }

  public createScope(artifactRoot = FALLBACK_ARTIFACT_ROOT, caps?: Partial<StorageCaps>): SessionScope {
    const normalizedArtifactRoot = artifactRoot || FALLBACK_ARTIFACT_ROOT;
    const artifactStore = new ArtifactStore({
      repoRoot: this.repoRoot,
      artifactRoot: normalizedArtifactRoot,
      ...(caps ? { caps } : {}),
    });
    const sessionManager = new SessionManager({
      repoRoot: this.repoRoot,
      artifactStore,
      now: this.now,
    });
    let devServerManager = this.devServerManagers.get(normalizedArtifactRoot);
    if (!devServerManager) {
      devServerManager = new DevServerManager({
        repoRoot: this.repoRoot,
        artifactStore: new ArtifactStore({ repoRoot: this.repoRoot, artifactRoot: normalizedArtifactRoot }),
        now: this.now,
      });
      this.devServerManagers.set(normalizedArtifactRoot, devServerManager);
    }

    return {
      artifactRoot: normalizedArtifactRoot,
      artifactStore,
      sessionManager,
      devServerManager,
    };
  }

  public async resolveSessionContext(sessionId: string): Promise<SessionContext> {
    // Only one root is searched, because the same ID in another root is another session. Reading does not change which.
    const scope = this.createScope(this.sessionRoot(sessionId));
    try {
      return { scope, session: await this.readSession(scope.sessionManager, sessionId) };
    } catch (error) {
      if (toErrorEnvelope(error).error.code !== 'E_SESSION_NOT_FOUND') throw error;
    }

    throw createProbefnError({
      code: 'E_SESSION_NOT_FOUND',
      message: `Session ${sessionId} was not found.`,
      retryable: false,
      details: {
        sessionId,
      },
    });
  }

  public async readEventPage(relativePath: string | undefined, options: EventPageOptions = {}) {
    if (!relativePath) {
      if (options.cursor) throw createProbefnError({ code: 'E_MCP_INVALID_ARGS', message: 'No sink exists for this cursor.', retryable: false });
      return { events: [], provenance: [], nextCursor: null };
    }
    try { return await readEventSinkPage(this.repoRoot, relativePath, options); }
    catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') throw createProbefnError({ code: 'E_STORAGE_WRITE_FAILED', message: 'Requested event sink does not exist.', retryable: false });
      throw error;
    }
  }

  public async readEventSink(relativePath: string | undefined): Promise<Array<Record<string, JsonValue>>> {
    if (!relativePath) {
      return [];
    }

    try {
      return (await readEventSinkFamily(this.repoRoot, relativePath)).map(record => record.payload as Record<string, JsonValue>);
    } catch (error) {
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        (error as { code?: string }).code === 'ENOENT'
      ) {
        throw createProbefnError({
          code: 'E_STORAGE_WRITE_FAILED',
          message: 'Requested event sink does not exist.',
          retryable: false,
          details: {
            path: relativePath,
          },
        });
      }

      throw error;
    }
  }

  public async withPlaybackSession<TValue>(
    session: SessionState,
    execute: (input: PlaybackInput) => Promise<TValue>,
    options: { video?: boolean; flow?: boolean; signal?: AbortSignal } = {},
  ): Promise<PlaybackSessionResult<TValue>> {
    if (this.isInFlow(session.sessionId)) return this.executePlaybackSession(session, execute, options);
    if (this.playbackOwners.has(session.sessionId)) {
      throw createProbefnError({ code: 'E_SESSION_ALREADY_RUNNING', message: 'A playback operation already owns this session.', retryable: true });
    }
    this.playbackOwners.add(session.sessionId);
    try { return await this.executePlaybackSession(session, execute, options); }
    finally { this.playbackOwners.delete(session.sessionId); }
  }

  private async executePlaybackSession<TValue>(
    session: SessionState,
    execute: (input: PlaybackInput) => Promise<TValue>,
    options: { video?: boolean; flow?: boolean; signal?: AbortSignal } = {},
  ): Promise<PlaybackSessionResult<TValue>> {
    if (!session.resolvedUrl) {
      throw createProbefnError({
        code: 'E_INTERNAL',
        message: `Session ${session.sessionId} does not have a resolvedUrl.`,
        retryable: false,
        details: {
          sessionId: session.sessionId,
        },
      });
    }

    const scope = this.createScope(this.sessionRoot(session.sessionId));
    const authProfileStore = new AuthProfileStore({
      repoRoot: this.repoRoot,
      artifactStore: scope.artifactStore,
    });
    const existingStorageStatePath =
      await authProfileStore.hasStorageStatePath(session.artifacts.storageStatePath)
        ? session.artifacts.storageStatePath
        : undefined;
    const currentFlow = this.flowPlayback.getStore();
    if (currentFlow?.sessionId === session.sessionId) {
      const browser = currentFlow.browser;
      const value = await execute({ page: browser.page, sinkPaths: browser.sinkPaths, flushEvents: () => browser.eventCapture.flush() });
      return { value, sinkPaths: browser.sinkPaths, storageStatePath: await authProfileStore.writeSessionStorageState({
        runId: session.runId, storageState: await browser.page.context().storageState(),
      }) };
    }
    if (this.operationScope.getStore()?.persistent) {
      return this.withResidentPlayback(session, execute, options, existingStorageStatePath);
    }
    if (this.activeFlows.has(session.sessionId) && !options.flow) {
      throw createProbefnError({ code: 'E_SESSION_ALREADY_RUNNING', message: 'A flow owns this session.', retryable: true });
    }
    const browserRunner = new BrowserRunner({
      repoRoot: this.repoRoot,
      artifactStore: scope.artifactStore,
      now: this.now,
    });
    const playbackSessionId = childArtifactIdentifier(session.sessionId, 'mcp', randomUUID());
    options = { ...options, ...(options.signal ?? this.requestSignal.getStore() ? { signal: options.signal ?? this.requestSignal.getStore()! } : {}) };
    options.signal?.throwIfAborted();
    const playbackOwner = this.operationScope.getStore();
    if (playbackOwner?.browser) throw createProbefnError({ code: 'E_SESSION_ALREADY_RUNNING', message: 'Browser cleanup is pending; retry session.stop before another playback.', retryable: true });
    const startingBrowser = browserRunner.startSession({
      sessionId: playbackSessionId,
      runId: session.runId,
      browser: session.browser,
      deterministic: session.deterministic,
      ...(existingStorageStatePath ? { storageStatePath: existingStorageStatePath } : {}),
      initialUrl: session.resolvedUrl,
      localFileCheck: this.localFileCheck(),
      ...(options.video ? { video: { enabled: true } } : {}),
      trace: {
        enabled: true,
        relativeTracePath: this.traceDestination(scope, session.runId),
      },
    });

    if (playbackOwner) playbackOwner.browser = { runner: browserRunner, id: playbackSessionId, started: startingBrowser };
    let closing: Promise<void> | undefined;
    const close = () => closing ??= (async () => {
      if (playbackOwner) await playbackOwner.lease.run(() => this.operationScope.run(playbackOwner, () => this.closeSessionBrowser(session.sessionId)));
      else {
        const closed = await browserRunner.stopSession(playbackSessionId);
        if (closed.tracePath) await this.recordTrace(session.sessionId, closed.tracePath);
      }
    })();
    const abort = () => { void close().catch(() => undefined); };
    options.signal?.addEventListener('abort', abort, { once: true });
    if (options.signal?.aborted) abort();
    let executionError: unknown;
    const finalizePlayback = async () => {
      try {
        // Join startup, including failures that retained scratch ownership, before releasing the native owner.
        await (closing ?? startingBrowser.then(close, async () => {
          if (browserRunner.hasSession(playbackSessionId)) await close();
          else if (playbackOwner) delete playbackOwner.browser;
        }));
      } catch (cleanupError) {
        const active = this.activeFlows.get(session.sessionId);
        if (active && options.flow) active.cleanupError = cleanupError;
        if (executionError) {
          throw new AggregateError([executionError, cleanupError], 'Playback and browser cleanup failed', { cause: cleanupError });
        }
        throw cleanupError;
      } finally { options.signal?.removeEventListener('abort', abort); }
    };
    try {
      const startedBrowser = await startingBrowser;
      options.signal?.throwIfAborted();
      const invoke = () => execute({
        page: startedBrowser.page,
        sinkPaths: startedBrowser.sinkPaths,
        flushEvents: () => startedBrowser.eventCapture.flush(),
      });
      const value = await this.playbackScope.run({ sessionId: session.sessionId, runId: session.runId, runner: browserRunner, id: playbackSessionId, scope }, () => options.flow
        ? this.flowPlayback.run({ sessionId: session.sessionId, browser: startedBrowser }, invoke)
        : invoke());
      return {
        value,
        sinkPaths: startedBrowser.sinkPaths,
        storageStatePath: await authProfileStore.writeSessionStorageState({
          runId: session.runId,
          storageState: await startedBrowser.page.context().storageState(),
        }),
      };
    } catch (error) {
      executionError = error;
      throw error;
    } finally { await finalizePlayback(); }
  }

  public toToolResult(envelope: ProbefnEnvelope<JsonValue>): McpToolResponse {
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(envelope, null, 2),
        },
      ],
      structuredContent: envelope,
      isError: !envelope.ok,
    };
  }
}

export async function serveMcpServer(options: ServeMcpServerOptions): Promise<void> {
  const runtime = new ProbefnRuntime(await canonicalRepoRoot(options.repoRoot), undefined, { env: options.env ?? process.env });
  const server = new ProbefnMcpServer(runtime);
  const toolNames = server.listTools().map((tool) => tool.name);
  const stderr = options.io?.stderr ?? process.stderr;

  if (options.transport === 'stdio') {
    const stdout = options.io?.stdout ?? process.stdout;
    const output = stdout instanceof Writable ? stdout : new Writable({
      write(chunk, _encoding, callback) { stdout.write(chunk, callback); },
    });
    stderr.write(`devroll probe mcp stdio ready: ${toolNames.join(', ')}\n`);
    await server.serveTransport(new StdioServerTransport(process.stdin, output), options.signal, process.stdin);
    return;
  }

  const port = options.tcpPort ?? 7007;
  const netServer = await new Promise<NetServer>((resolve, reject) => {
    const listeningServer = createServer((socket) => {
      const transport = createStreamTransport(socket, socket);
      // One connection's cleanup failing (for example trace finalization over
      // the artifact cap) must not take down the shared server and its other
      // clients: report it and keep serving.
      server.serveTransport(transport, options.signal, socket).catch((error: unknown) => {
        const envelope = toErrorEnvelope(error);
        stderr.write(`devroll probe mcp tcp connection cleanup failed: ${envelope.ok ? String(error) : `${envelope.error.code} ${envelope.error.message}`}\n`);
      });
    });
    listeningServer.once('error', reject);
    listeningServer.listen(port, '127.0.0.1', () => resolve(listeningServer));
  });
  const address = netServer.address() as AddressInfo;
  stderr.write(
    `devroll probe mcp tcp ready on 127.0.0.1:${address.port}: ${toolNames.join(', ')}\n`,
  );

  await new Promise<void>((resolve) => {
    const cleanup = () => {
      netServer.close(() => resolve());
    };
    if (options.signal) {
      if (options.signal.aborted) {
        cleanup();
      } else {
        options.signal.addEventListener('abort', cleanup, { once: true });
        netServer.once('close', () => options.signal?.removeEventListener('abort', cleanup));
      }
    }
  });
}

export class ProbefnMcpServer {
  private readonly runtime: ProbefnRuntime;
  private readonly tools: ToolDefinition[];
  readonly registry: McpFnRegistry;

  public constructor(runtime: ProbefnRuntime) {
    this.runtime = runtime;
    this.tools = runtime.listTools();
    this.registry = this.createRegistry();
  }

  private createRegistry(
    dispatch: (signal: AbortSignal, execute: (signal: AbortSignal) => Promise<McpToolResponse>) => Promise<McpToolResponse>
      = (signal, execute) => execute(signal),
  ): McpFnRegistry {
    const registry = new McpFnRegistry();
    for (const tool of this.tools) {
      registry.register({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema as unknown as McpFnObjectSchema,
        annotations: { openWorldHint: false },
        metadata: { 'mcpfn/source': 'probefn' },
        handler: async (args, _context, extra) => {
          return await dispatch(extra.signal, signal => this.runtime.callTool(tool.name, args, signal)) as unknown as CallToolResult;
        },
        handleInvalidArguments: async (args, _issues, _context, extra) => {
          return await dispatch(extra.signal, signal => this.runtime.handleInvalidToolArguments(tool.name, args, signal)) as unknown as CallToolResult;
        },
      });
    }
    return registry;
  }

  public listTools(): ToolDefinition[] {
    return [...this.tools];
  }

  public async serveTransport(
    transport: Transport,
    signal?: AbortSignal,
    input?: Readable,
  ): Promise<void> {
    const owner: RuntimeTransportContext = { closed: false };
    const connection = new AbortController();
    const active = new Set<Promise<McpToolResponse>>();
    const server = createMcpFnServer({
      info: MCP_SERVER_INFO,
      registry: this.createRegistry(async (request, execute) => {
        const signal = AbortSignal.any([request, connection.signal]);
        signal.throwIfAborted();
        const call = this.runtime.withTransport(owner, () => execute(signal));
        active.add(call);
        try { return await call; }
        finally { active.delete(call); }
      }),
      transports: ['stdio'],
    });
    let inputError: Error | undefined;
    const disconnect = () => connection.abort(new Error('MCP connection closed.'));
    const onError = (error: Error) => { inputError ??= error; disconnect(); };
    const onClose = transport.onclose;
    transport.onclose = () => { onClose?.(); disconnect(); };
    const send = transport.send.bind(transport);
    transport.send = (message, options) => connection.signal.aborted ? Promise.resolve() : send(message, options);
    const disconnected = new Promise<void>(resolve => connection.signal.addEventListener('abort', () => resolve(), { once: true }));
    input?.once('end', disconnect);
    input?.once('close', disconnect);
    input?.on('error', onError);
    signal?.addEventListener('abort', disconnect, { once: true });
    const failures: unknown[] = [];
    try {
      if (input?.errored) onError(input.errored);
      else if (signal?.aborted || input?.readableEnded || input?.destroyed) disconnect();
      if (!connection.signal.aborted) await server.connect(transport);
      await disconnected;
    } catch (error) {
      failures.push(error);
    } finally {
      disconnect();
      await Promise.allSettled(active);
      try { await this.runtime.closeTransport(owner); }
      catch (error) { failures.push(error); }
      try { await server.close(); }
      catch (error) { failures.push(error); }
      input?.off('end', disconnect);
      input?.off('close', disconnect);
      input?.off('error', onError);
      signal?.removeEventListener('abort', disconnect);
    }
    if (inputError) failures.unshift(inputError);
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, 'Probe MCP shutdown failed.');
  }

  public manifest(): McpFnManifest {
    return createMcpFnServer({
      info: MCP_SERVER_INFO,
      registry: this.registry,
      transports: ['stdio'],
    }).manifest();
  }
}

export function defineTool<TArgs extends JsonObject>(
  tool: ToolDefinition<TArgs>,
): ToolDefinition<TArgs> {
  return tool;
}

export function jsonToolSchema(input: {
  required?: string[];
  properties: JsonObject;
}): JsonObject {
  return {
    type: 'object',
    properties: input.properties,
    additionalProperties: false,
    ...(input.required && input.required.length > 0 ? { required: input.required } : {}),
  };
}

export function parseToolArgs<TArgs extends JsonObject>(
  schema: ZodType<TArgs>,
  input: unknown,
): TArgs {
  // Input is inspected only to preserve missing-field diagnostics; never expose it.
  const parsed = schema.safeParse(input ?? {}, { reportInput: true });
  if (parsed.success) {
    return parsed.data;
  }

  const firstIssue = parsed.error.issues[0];
  const issuePath = firstIssue?.path.join('.') ?? '';
  const missing = firstIssue?.code === 'invalid_type' && firstIssue.input === undefined && issuePath.length > 0;
  const message = missing
      ? `Missing required field ${issuePath}.`
      : firstIssue?.message ?? 'Invalid MCP tool arguments.';

  throw createProbefnError({
    code: 'E_MCP_INVALID_ARGS',
    message,
    retryable: false,
    details: {
      issues: firstIssue
        ? [
            {
              path: firstIssue.path.join('.'),
              message: missing ? 'Required' : firstIssue.message,
            },
          ]
        : [],
    },
  });
}

interface ConfiguredSessionInput {
  configPath: string;
  mode?: SessionMode;
  browser?: BrowserEngine;
  devServerName?: string;
  url?: string;
  authProfileId?: string;
  sessionId?: string;
  runId?: string;
}

export async function startSessionFromConfig(runtime: ProbefnRuntime, input: ConfiguredSessionInput): Promise<ProbefnEnvelope<JsonValue>> {
  if (input.sessionId !== undefined) assertArtifactIdentifier(input.sessionId, 'Session id');
  if (input.runId !== undefined) assertArtifactIdentifier(input.runId, 'Run id');
  const config = await runtime.loadConfiguration(input.configPath);
  const artifactRoot = config.artifactRoot;
  const derivedSuffix = deriveSessionSuffix(config.projectName);
  const sessionId = input.sessionId ?? (derivedSuffix ? `sess_${derivedSuffix}` : `sess_${Date.now()}`);
  const runId = input.runId ?? (derivedSuffix ? `run_${derivedSuffix}` : `run_${Date.now()}`);
  assertArtifactIdentifier(sessionId, 'Session id');
  assertArtifactIdentifier(runId, 'Run id');
  return runtime.withSessionOperation(sessionId, () => startConfiguredSession(runtime, input, config, sessionId, runId), {
    artifactRoot, runId, ...(config.storageCaps?.maxOwnershipSlots !== undefined ? { maxOwnershipSlots: config.storageCaps.maxOwnershipSlots } : {}),
  });
}

async function startConfiguredSession(
  runtime: ProbefnRuntime,
  input: ConfiguredSessionInput,
  config: ProbefnConfig,
  sessionId: string,
  runId: string,
): Promise<ProbefnEnvelope<JsonValue>> {
  const artifactRoot = config.artifactRoot;
  const storageCaps: Partial<StorageCaps> = {
    ...(config.storageCaps?.maxOwnershipSlots !== undefined ? { maxOwnershipSlots: config.storageCaps.maxOwnershipSlots } : {}),
    ...(config.storageCaps?.maxArtifactBytes !== undefined ? { maxArtifactBytes: config.storageCaps.maxArtifactBytes } : {}),
    ...(config.storageCaps?.maxEventsPerSink !== undefined ? { maxEventsPerSink: config.storageCaps.maxEventsPerSink } : {}),
    ...(config.storageCaps?.maxAccountingDatabaseBytes !== undefined ? { maxAccountingDatabaseBytes: config.storageCaps.maxAccountingDatabaseBytes } : {}),
  };
  const scope = runtime.createScope(artifactRoot, storageCaps);
  const priorBytes = await readFile(path.resolve(runtime.getRepoRoot(), scope.sessionManager.getStatePath(sessionId)), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (priorBytes) {
    const prior = JSON.parse(priorBytes) as SessionState;
    if (prior.status === 'running' || prior.status === 'starting') throw createProbefnError({ code: 'E_SESSION_ALREADY_RUNNING', message: 'Session already has an active persisted run.', retryable: false });
  }
  const mode = input.mode ?? config.defaultMode;
  const browser = input.browser ?? config.defaultBrowser;
  const authProfileStore = new AuthProfileStore({
    repoRoot: runtime.getRepoRoot(),
    artifactStore: scope.artifactStore,
  });
  if (input.authProfileId) await runtime.verifyAuthProfile(authProfileStore, input.authProfileId);
  const storageStatePath = input.authProfileId
    ? (
        await authProfileStore.initializeSessionStorageFromProfile({
          profileId: input.authProfileId,
          runId,
        })
      ).storageStatePath
    : undefined;

  const selectedDevServer =
    input.url
      ? {
          mode: 'attach' as const,
          name: input.devServerName ?? 'adhoc',
          url: input.url,
          timeoutMs: 120000,
          envAllowlist: [],
        }
      : input.devServerName
        ? config.devServers[input.devServerName]
        : Object.values(config.devServers)[0];

  if (!selectedDevServer) {
    throw createProbefnError({
      code: 'E_CONFIG_INVALID',
      message: 'No dev server found in devroll.probe.config.ts.',
      retryable: false,
    });
  }

  const signal = runtime.operationSignal();
  signal?.throwIfAborted();
  const startingSession = scope.devServerManager.startSession({
    sessionId,
    runId,
    mode,
    browser,
    deterministic: config.deterministicDefaults,
    devServer: selectedDevServer,
    storageCaps,
  });
  let stopping: Promise<unknown> | undefined;
  const cancelStart = () => { stopping ??= scope.devServerManager.stopSession(sessionId); void stopping.catch(() => undefined); };
  signal?.addEventListener('abort', cancelStart, { once: true });
  if (signal?.aborted) cancelStart();
  let startedSession: Awaited<typeof startingSession>;
  try {
    try { startedSession = await startingSession; signal?.throwIfAborted(); }
    finally {
      signal?.removeEventListener('abort', cancelStart);
      if (stopping) await stopping.catch(error => { if (toErrorEnvelope(error).error.code !== 'E_SESSION_NOT_FOUND') throw error; });
    }
  } catch (error) {
    if (scope.devServerManager.hasSession(sessionId)) runtime.retainSessionOwner(sessionId);
    throw error;
  }
  let stateInitialized = false;
  try {
  await scope.sessionManager.initialize({
    sessionId,
    runId,
    mode,
    browser,
    deterministic: config.deterministicDefaults,
    artifactRoot: startedSession.artifactRoot,
    startedAt: startedSession.startedAt,
    manifestPath: startedSession.manifestPath,
    resolvedUrl: startedSession.resolvedUrl,
    artifacts: {
      ...(storageStatePath ? { storageStatePath } : {}),
      ...(startedSession.stdoutSinkPath
        ? { devServerStdoutSinkPath: startedSession.stdoutSinkPath }
        : {}),
      ...(startedSession.stderrSinkPath
        ? { devServerStderrSinkPath: startedSession.stderrSinkPath }
        : {}),
    },
  });
  stateInitialized = true;
  await scope.sessionManager.markRunning(sessionId, {
    resolvedUrl: startedSession.resolvedUrl,
    artifacts: {
      ...(storageStatePath ? { storageStatePath } : {}),
      ...(startedSession.stdoutSinkPath
        ? { devServerStdoutSinkPath: startedSession.stdoutSinkPath }
        : {}),
      ...(startedSession.stderrSinkPath
        ? { devServerStderrSinkPath: startedSession.stderrSinkPath }
        : {}),
    },
  });
  } catch (error) {
    // Session state could not be recorded (for example a run cap rejected
    // it), so nothing could find and stop this server later: stop it now.
    // Record the run and session as failed so a retry with the same id is
    // allowed and a later stop does not target the stopped server.
    await runtime.closeSessionBrowser(sessionId).catch(() => undefined);
    let stopFailure: unknown;
    try {
      await scope.devServerManager.stopSession(sessionId, { failed: true });
    } catch (stopError) {
      if (!devServerStopped(stopError)) stopFailure = stopError;
    }
    if (stopFailure !== undefined) {
      // The server may still be running: keep the owner (even without a
      // transport) so a later stop or transport close can retry, and report
      // the cleanup failure with the original error.
      runtime.retainSessionOwner(sessionId);
      throw withCleanupFailure(error, stopFailure);
    }
    if (stateInitialized) await scope.sessionManager.markFailed(sessionId).catch(() => undefined);
    // The server is stopped and nothing is left to own: release the lease and
    // slot now rather than when the transport closes.
    runtime.releaseSessionOwner(sessionId);
    throw error;
  }
  runtime.rememberSession(sessionId, artifactRoot);
  // A spawned dev server keeps writing output through this session's lease.
  if (selectedDevServer.mode === 'spawn') runtime.retainSessionOwner(sessionId);

  return createSuccessEnvelope({
    sessionId,
    runId,
    artifactRoot: startedSession.artifactRoot,
    startedAt: startedSession.startedAt,
    resolvedUrl: startedSession.resolvedUrl,
    deterministic: config.deterministicDefaults,
  });
}

/** The dev server exited even though stopping it reported an error. */
function processCleanupCompleted(error: unknown): boolean {
  return (error as { details?: { processCleanupComplete?: unknown } } | undefined)?.details?.processCleanupComplete === true;
}

/** Stopping succeeded, found nothing to stop, or exited despite a manifest write failure. */
function devServerStopped(error: unknown): boolean {
  if (processCleanupCompleted(error)) return true;
  const envelope = toErrorEnvelope(error);
  return !envelope.ok && envelope.error.code === 'E_SESSION_NOT_FOUND';
}

/** Keep the original error's code and message, and attach a cleanup failure. */
function withCleanupFailure(original: unknown, cleanup: unknown): Error {
  const originalEnvelope = toErrorEnvelope(original);
  const cleanupEnvelope = toErrorEnvelope(cleanup);
  const originalMessage = originalEnvelope.ok ? String(original) : originalEnvelope.error.message;
  const cleanupMessage = cleanupEnvelope.ok ? String(cleanup) : cleanupEnvelope.error.message;
  const failure = createProbefnError({
    code: originalEnvelope.ok ? 'E_INTERNAL' : originalEnvelope.error.code as ErrorCode,
    message: `${originalMessage} (stopping the dev server also failed: ${cleanupMessage})`,
    retryable: true,
    details: { cleanupFailure: { code: cleanupEnvelope.ok ? 'E_INTERNAL' : cleanupEnvelope.error.code, message: cleanupMessage } },
  });
  return Object.assign(failure, { cause: original });
}

function aggregateCleanupError(errors: unknown[]): Error {
  const envelopes = errors.map(error => toErrorEnvelope(error));
  const first = envelopes[0];
  return createProbefnError({
    code: first && !first.ok ? first.error.code as ErrorCode : 'E_INTERNAL',
    message: `Session stop failed in ${errors.length} cleanup stages: ${envelopes.map(envelope => envelope.ok ? 'unknown' : envelope.error.message).join('; ')}`,
    retryable: true,
    details: { errors: envelopes.map(envelope => envelope.ok ? null : { code: envelope.error.code, message: envelope.error.message }) },
  });
}

export async function stopSession(
  runtime: ProbefnRuntime,
  sessionId: string,
): Promise<ProbefnEnvelope<JsonValue>> {
  if (!runtime.isSessionOperation(sessionId)) {
    return runtime.awaitCleanup((async () => {
      await runtime.cancelSessionOperation(sessionId);
      return runtime.withSessionOperation(sessionId, () => stopSession(runtime, sessionId));
    })());
  }
  // Attempt every cleanup stage even when an earlier one fails (for example
  // trace finalization exceeding the artifact cap), so a failed browser close
  // never leaves the detached dev server running; then report the failures.
  const cleanupErrors: unknown[] = [];
  await runtime.cancelFlow(sessionId).catch(error => { cleanupErrors.push(error); });
  await runtime.closeSessionBrowser(sessionId).catch(error => { cleanupErrors.push(error); });
  let context: SessionContext;
  try {
    context = await runtime.resolveSessionContext(sessionId);
  } catch (error) {
    const owned = runtime.activeOwnerRun(sessionId);
    if (!owned) throw error;
    try {
      await runtime.createScope(owned.artifactRoot).devServerManager.stopSession(sessionId, { failed: true });
    } catch (stopError) {
      if (!devServerStopped(stopError)) throw withCleanupFailure(error, stopError);
      if (processCleanupCompleted(stopError)) cleanupErrors.push(stopError);
    }
    runtime.releaseSessionOwner(sessionId);
    // An explicit stop can retry a failed start that never wrote a record.
    if (!owned.closing && toErrorEnvelope(error).error.code === 'E_SESSION_NOT_FOUND' && !cleanupErrors.length) {
      return createSuccessEnvelope({ sessionId, status: 'failed', endedAt: null });
    }
    if (cleanupErrors.length) throw aggregateCleanupError([error, ...cleanupErrors]);
    throw error;
  }
  const { scope, session } = context;
  // Set when the server exited but stopping reported a failure (its output or
  // manifest write was cut short): the run then ends as failed.
  let stoppedWithFailure = false;
  let persistedManifest: RunManifest | undefined;
  try {
    await scope.devServerManager.stopSession(sessionId, { failed: session.status === 'starting' });
  } catch (error) {
    const envelope = toErrorEnvelope(error);
    if (processCleanupCompleted(error)) {
      stoppedWithFailure = true;
    } else if (!envelope.ok && envelope.error.code === 'E_SESSION_NOT_FOUND') {
      try { persistedManifest = await stopPersistedSpawnedDevServer(scope, sessionId, session); }
      catch (stopError) { cleanupErrors.push(stopError); }
    } else if (!envelope.ok) {
      cleanupErrors.push(error);
    }
  }
  if (cleanupErrors.length === 1) throw cleanupErrors[0];
  if (cleanupErrors.length > 1) throw aggregateCleanupError(cleanupErrors);

  const integrity = await scope.artifactStore.recoverEventWrites(session.runId);
  let nextState: SessionState;
  try {
    // A session still 'starting' never ran (its start failed and its cleanup is
    // being retried), so it ends as failed.
    nextState = integrity.failed || stoppedWithFailure || session.status === 'starting'
      ? await scope.sessionManager.markFailed(sessionId)
      : session.status === 'completed' || session.status === 'failed'
        ? session
        : await scope.sessionManager.markCompleted(sessionId);

    const manifest = persistedManifest ?? JSON.parse(await readFile(path.resolve(runtime.getRepoRoot(), nextState.artifacts.manifestPath), 'utf8')) as RunManifest;
    await scope.artifactStore.writeRunManifest(nextState.runId, { ...manifest,
      status: nextState.status === 'failed' ? 'failed' : 'completed', ...(nextState.endedAt ? { endedAt: nextState.endedAt } : {}) });
  } catch (error) {
    // The dev server is stopped; recording that it ended failed. Release the
    // owner anyway so the session id is not stranded, and report the failure.
    runtime.releaseSessionOwner(sessionId);
    const envelope = toErrorEnvelope(error);
    throw createProbefnError({
      code: envelope.ok ? 'E_INTERNAL' : envelope.error.code as ErrorCode,
      message: `Session stopped, but recording its final state failed: ${envelope.ok ? String(error) : envelope.error.message}`,
      retryable: false,
      details: { processCleanupComplete: true, metadataFinalized: false },
      cause: error,
    });
  }
  runtime.releaseSessionOwner(sessionId);
  return createSuccessEnvelope({
    sessionId: nextState.sessionId,
    status: nextState.status,
    endedAt: nextState.endedAt ?? null,
  });
}

export async function openPage(
  runtime: ProbefnRuntime,
  input: {
    sessionId: string;
    url: string;
  },
  settle = false,
): Promise<ProbefnEnvelope<JsonValue>> {
  if (!runtime.isSessionOperation(input.sessionId)) return runtime.withSessionOperation(input.sessionId, () => openPage(runtime, input, settle), undefined, true);
  const { scope, session } = await runtime.resolveSessionContext(input.sessionId);
  const targetUrl = await runtime.verifyNavigationUrl(session.resolvedUrl
    ? new URL(input.url, session.resolvedUrl).toString()
    : new URL(input.url).toString());

  const playback = await runtime.withPlaybackSession(session, async ({ page, flushEvents }) => {
    await limitLocalFiles(page.context(), targetUrl, runtime.localFileCheck());
    const navigate = async () => { await page.goto(targetUrl, { waitUntil: 'load' }); };
    if (settle) {
      await settleAction(page, {
        flushEvents,
        networkIdleMs: session.deterministic.networkIdleMs,
        settleTimeoutMs: Math.max(5000, session.deterministic.networkIdleMs + 1000),
      }, navigate);
    } else {
      await navigate();
      if (session.deterministic.enabled) await page.waitForTimeout(session.deterministic.networkIdleMs);
    }

    return page.url();
  });

  await scope.sessionManager.markRunning(session.sessionId, {
    resolvedUrl: canReopenAddress(playback.value) ? playback.value : targetUrl,
    artifacts: {
      ...playback.sinkPaths,
      storageStatePath: playback.storageStatePath,
    },
  });

  return createSuccessEnvelope({
    sessionId: session.sessionId,
    resolvedUrl: playback.value,
  });
}

export async function findPageElement(
  runtime: ProbefnRuntime,
  input: {
    sessionId: string;
    query: string;
  },
): Promise<ProbefnEnvelope<JsonValue>> {
  if (!runtime.isSessionOperation(input.sessionId)) return runtime.withSessionOperation(input.sessionId, () => findPageElement(runtime, input), undefined, true);
  const { session } = await runtime.resolveSessionContext(input.sessionId);
  const playback = await runtime.withPlaybackSession(session, async ({ page }) =>
    resolveSemanticTarget(page, input.query),
  );

  return createSuccessEnvelope({
    elements: [
      {
        elementId: playback.value.element.elementId,
        role: playback.value.element.role,
        name: playback.value.element.name,
        text: playback.value.element.text,
        bounds: playback.value.element.bounds as unknown as JsonValue,
        selectorHints: playback.value.element.selectorHints as unknown as JsonValue,
      },
    ],
  });
}

export async function actOnPage(
  runtime: ProbefnRuntime,
  input: {
    sessionId: string;
    action: 'click' | 'fill' | 'select' | 'hover' | 'press';
    query?: string;
    selector?: string;
    value?: string;
    key?: string;
    requireDomConfirmation?: boolean;
  },
): Promise<ProbefnEnvelope<JsonValue>> {
  assertPageAction(input.action);
  if (!runtime.isSessionOperation(input.sessionId)) return runtime.withSessionOperation(input.sessionId, () => actOnPage(runtime, input), undefined, true);
  const { scope, session } = await runtime.resolveSessionContext(input.sessionId);
  const playback = await runtime.withPlaybackSession(session, async ({ page, sinkPaths, flushEvents }) =>
    performPageAction({
      flushEvents,
      networkIdleMs: session.deterministic.networkIdleMs,
      settleTimeoutMs: Math.max(5000, session.deterministic.networkIdleMs + 1000),
      repoRoot: runtime.getRepoRoot(),
      page,
      action: {
        kind: input.action,
        target: {
          ...(input.query
            ? {
                query: input.query,
                requireDomConfirmation: input.requireDomConfirmation ?? true,
              }
            : {}),
          ...(input.selector ? { selector: input.selector } : {}),
        },
        ...(input.value !== undefined ? { value: input.value } : {}),
        ...(input.key !== undefined ? { key: input.key } : {}),
      },
      eventPaths: sinkPaths,
    }),
  );

  await scope.sessionManager.markRunning(session.sessionId, {
    artifacts: {
      ...playback.sinkPaths,
      storageStatePath: playback.storageStatePath,
    },
  });

  return createSuccessEnvelope(playback.value as unknown as JsonValue);
}

export async function createCheckpointFromSession(
  runtime: ProbefnRuntime,
  input: {
    sessionId: string;
    name: string;
    artifactCapBytes?: number;
    includeTrace?: boolean;
    includeStyles?: boolean;
    includeVideo?: boolean;
  },
): Promise<ProbefnEnvelope<JsonValue>> {
  if (!runtime.isSessionOperation(input.sessionId)) return runtime.withSessionOperation(input.sessionId, () => createCheckpointFromSession(runtime, input), undefined, true);
  const { scope, session } = await runtime.resolveSessionContext(input.sessionId);
  const checkpoint = await runtime.withPlaybackSession(session, async ({ page, sinkPaths }) => {
    const tracePath = input.includeTrace && !runtime.isInFlow(session.sessionId)
      ? await runtime.flushSessionTrace(session.sessionId) ?? session.artifacts.tracePath ?? null
      : session.artifacts.tracePath ?? null;
    const before = await captureEventDeltaBaseline(runtime.getRepoRoot(), sinkPaths);
    const createdCheckpoint = await createCheckpoint({
      repoRoot: runtime.getRepoRoot(),
      artifactStore: scope.artifactStore,
      sessionId: session.sessionId,
      runId: session.runId,
      browser: session.browser,
      name: input.name,
      ...(input.artifactCapBytes !== undefined ? { artifactCapBytes: input.artifactCapBytes } : {}),
      ...(input.includeVideo ? { includeVideo: true } : {}),
      ...(input.includeTrace !== undefined ? { includeTrace: input.includeTrace && !runtime.isInFlow(session.sessionId) } : {}),
      ...(input.includeStyles !== undefined ? { includeStyles: input.includeStyles } : {}),
      tracePath,
      delta: diffEventDeltaSummary(
        before,
        await captureEventDeltaBaseline(runtime.getRepoRoot(), sinkPaths),
      ),
      source: {
        ...(input.includeVideo ? { videoCaptureStream: (consume) => streamPageVideo(page, consume) } : {}),
        ...createPageCheckpointSource(page, { ariaMode: 'ai', includeStyles: input.includeStyles ?? false }),
      },
    });
    return createdCheckpoint;
  }, { video: input.includeVideo ?? false });

  await scope.sessionManager.markRunning(session.sessionId, {
    artifacts: {
      ...checkpoint.sinkPaths,
      storageStatePath: checkpoint.storageStatePath,
    },
  });

  return checkpointSuccessEnvelope(checkpoint.value as CreatedCheckpoint) as ProbefnEnvelope<JsonValue>;
}

export async function getConsoleEvents(runtime: ProbefnRuntime, sessionId: string, options: EventPageOptions = {}): Promise<ProbefnEnvelope<JsonValue>> {
  const { session } = await runtime.resolveSessionContext(sessionId);
  return createSuccessEnvelope(await runtime.readEventPage(session.artifacts.consoleSinkPath, options) as unknown as JsonValue);
}

export async function getNetworkEvents(runtime: ProbefnRuntime, sessionId: string, options: EventPageOptions = {}): Promise<ProbefnEnvelope<JsonValue>> {
  const { session } = await runtime.resolveSessionContext(sessionId);
  return createSuccessEnvelope(await runtime.readEventPage(session.artifacts.networkSinkPath, options) as unknown as JsonValue);
}

export async function getPageErrors(runtime: ProbefnRuntime, sessionId: string, options: EventPageOptions = {}): Promise<ProbefnEnvelope<JsonValue>> {
  const { session } = await runtime.resolveSessionContext(sessionId);
  return createSuccessEnvelope(await runtime.readEventPage(session.artifacts.pageErrorSinkPath, options) as unknown as JsonValue);
}

export async function getLayoutReport(
  runtime: ProbefnRuntime,
  input: {
    sessionId: string;
    checkpointId: string;
  },
): Promise<ProbefnEnvelope<JsonValue>> {
  const { session } = await runtime.resolveSessionContext(input.sessionId);
  const bundle = await loadCheckpointAuditBundle({
    repoRoot: runtime.getRepoRoot(),
    artifactRoot: session.artifactRoot,
    checkpointId: input.checkpointId,
  });

  return createSuccessEnvelope({
    checkpointId: bundle.checkpointId,
    checkpointPath: bundle.checkpointPath,
    layoutPath: bundle.layoutPath,
    viewport: bundle.viewport as unknown as JsonValue,
    layout: bundle.layout as unknown as JsonValue,
  });
}

export async function auditDesign(
  runtime: ProbefnRuntime,
  input: {
    sessionId: string;
    checkpointId: string;
    configPath?: string;
  },
): Promise<ProbefnEnvelope<JsonValue>> {
  const { session } = await runtime.resolveSessionContext(input.sessionId);
  const bundle = await loadCheckpointAuditBundle({
    repoRoot: runtime.getRepoRoot(),
    artifactRoot: session.artifactRoot,
    checkpointId: input.checkpointId,
  });

  let tokenMap;
  if (input.configPath) {
    const config = await runtime.loadConfiguration(input.configPath);
    tokenMap = extractDesignTokenMap(config.analyzers);
  }

  const result = auditDesignBundle(bundle, {
    ...(tokenMap ? { tokenMap } : {}),
    warnOnMissingTokenMap: false,
  });
  return createSuccessEnvelope({
    findings: result.findings as unknown as JsonValue,
  }, result.warnings);
}

export async function recordVisualBaseline(
  runtime: ProbefnRuntime,
  input: {
    sessionId: string;
    checkpointId: string;
    key: string;
    configPath?: string;
  },
): Promise<ProbefnEnvelope<JsonValue>> {
  if (!runtime.isSessionOperation(input.sessionId)) return runtime.withSessionOperation(input.sessionId, () => recordVisualBaseline(runtime, input));
  const { session } = await runtime.resolveSessionContext(input.sessionId);
  const baselineRoot = input.configPath
    ? (await runtime.loadConfiguration(input.configPath)).baselineRoot
    : DEFAULT_BASELINE_ROOT;
  const result = await recordBaseline({
    repoRoot: runtime.getRepoRoot(),
    artifactRoot: session.artifactRoot,
    baselineRoot,
    checkpointId: input.checkpointId,
    baselineKey: input.key,
    sessionId: session.sessionId,
    runId: session.runId,
    deterministic: session.deterministic,
  });

  return createSuccessEnvelope({
    baselineKey: result.baselineKey,
    registryPath: result.registryPath,
    sourceCheckpointId: result.sourceCheckpointId,
  }, result.warnings);
}

export async function compareVisualBaseline(
  runtime: ProbefnRuntime,
  input: {
    sessionId: string;
    checkpointId: string;
    key: string;
    configPath?: string;
  },
): Promise<ProbefnEnvelope<JsonValue>> {
  if (!runtime.isSessionOperation(input.sessionId)) return runtime.withSessionOperation(input.sessionId, () => compareVisualBaseline(runtime, input));
  const { session } = await runtime.resolveSessionContext(input.sessionId);
  const baselineRoot = input.configPath
    ? (await runtime.loadConfiguration(input.configPath)).baselineRoot
    : DEFAULT_BASELINE_ROOT;
  const result = await compareBaseline({
    repoRoot: runtime.getRepoRoot(),
    artifactRoot: session.artifactRoot,
    baselineRoot,
    checkpointId: input.checkpointId,
    baselineKey: input.key,
    runId: session.runId,
  });

  return createSuccessEnvelope({
    baselineKey: result.baselineKey,
    status: result.status,
    pixelDiffPercent: result.pixelDiffPercent,
    findings: result.findings as unknown as JsonValue,
  });
}

export async function saveAuthProfile(
  runtime: ProbefnRuntime,
  input: {
    sessionId: string;
    profileId: string;
  },
): Promise<ProbefnEnvelope<JsonValue>> {
  if (!runtime.isSessionOperation(input.sessionId)) return runtime.withSessionOperation(input.sessionId, () => saveAuthProfile(runtime, input));
  const { scope, session } = await runtime.resolveSessionContext(input.sessionId);
  const authProfileStore = new AuthProfileStore({
    repoRoot: runtime.getRepoRoot(),
    artifactStore: scope.artifactStore,
  });

  await runtime.verifyAuthProfile(authProfileStore, input.profileId);

  let sourceStorageStatePath = session.artifacts.storageStatePath;
  if (!(await authProfileStore.hasStorageStatePath(sourceStorageStatePath))) {
    const playback = await runtime.withPlaybackSession(session, async () => null);
    sourceStorageStatePath = playback.storageStatePath;
    await scope.sessionManager.markRunning(session.sessionId, {
      artifacts: {
        ...playback.sinkPaths,
        storageStatePath: playback.storageStatePath,
      },
    });
  }

  const savedProfile = await authProfileStore.saveProfileFromPath({
    profileId: input.profileId,
    sourceStorageStatePath: sourceStorageStatePath!,
  });
  return createSuccessEnvelope({
    profileId: savedProfile.profileId,
    storageStatePath: savedProfile.storageStatePath,
  });
}

export async function exportSessionReport(
  runtime: ProbefnRuntime,
  input: {
    sessionId: string;
    format: 'json' | 'markdown';
    artifactOnly?: boolean;
  },
): Promise<ProbefnEnvelope<JsonValue>> {
  if (!runtime.isSessionOperation(input.sessionId)) return runtime.withSessionOperation(input.sessionId, () => exportSessionReport(runtime, input));
  if (!runtime.hasActiveFlow(input.sessionId)) await runtime.flushSessionTrace(input.sessionId);
  const { scope } = await runtime.resolveSessionContext(input.sessionId);
  if (input.artifactOnly) {
    const exported = await scope.sessionManager.exportReportArtifact({ sessionId: input.sessionId, format: input.format });
    return createSuccessEnvelope({ reportPath: exported.reportPath, tracePath: exported.tracePath, includes: exported.includes as unknown as JsonValue }, exported.warnings);
  }
  const exportedReport = await scope.sessionManager.exportReport({
    sessionId: input.sessionId,
    format: input.format,
  });

  return createSuccessEnvelope({
    reportPath: exportedReport.reportPath,
    tracePath: exportedReport.tracePath,
    includes: exportedReport.includes as unknown as JsonValue,
    ...(input.format === 'json'
      ? {
          runMetadata: exportedReport.reportData.runMetadata as unknown as JsonValue,
          checkpointIndex: exportedReport.reportData.checkpointIndex as unknown as JsonValue,
          eventIndex: exportedReport.reportData.eventIndex as unknown as JsonValue,
          networkSummary: exportedReport.reportData.networkSummary,
          findings: exportedReport.reportData.findings as unknown as JsonValue,
          regressions: exportedReport.reportData.regressions as unknown as JsonValue,
          hypotheses: exportedReport.reportData.hypotheses as unknown as JsonValue,
          ...(exportedReport.reportData.unresolvedReason
            ? {
                unresolvedReason: exportedReport.reportData.unresolvedReason,
              }
            : {}),
          artifactReferences: exportedReport.reportData.artifactReferences as unknown as JsonValue,
          ...(exportedReport.reportData.assertions ? { assertions: exportedReport.reportData.assertions } : {}),
        }
      : {}),
  }, exportedReport.warnings);
}

function deriveSessionSuffix(projectName: string | undefined): string | null {
  if (!projectName) {
    return null;
  }

  const normalized = projectName
    .trim()
    .replace(/^vite[-_]/i, '')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase()
    // Leave room for the sess_/run_ prefix within the identifier limit.
    .slice(0, MAX_ARTIFACT_IDENTIFIER_LENGTH - 'sess_'.length)
    .replace(/_+$/g, '');

  return normalized.length > 0 ? normalized : null;
}

async function stopPersistedSpawnedDevServer(
  scope: SessionScope,
  sessionId: string,
  session: SessionState,
): Promise<RunManifest> {
  const manifest = await scope.sessionManager.readStopManifest(sessionId, session);
  const server = manifest.devServer;
  // A finalized run (for example a failed start that already stopped its
  // server) must not be signalled: the recorded pid may have been reused.
  // A terminal session state counts too, in case its manifest could not be
  // rewritten after the process exited.
  if (manifest.status !== 'running' || session.status === 'failed' || session.status === 'completed') {
    return manifest;
  }
  if (manifest.endedAt !== undefined) {
    throw createProbefnError({ code: 'E_STORAGE_WRITE_FAILED', message: 'The running manifest has an end time.', retryable: false });
  }
  if (server === undefined || server.mode === 'attach') return manifest;
  if (server?.mode !== 'spawn' || typeof server.pid !== 'number') {
    throw createProbefnError({ code: 'E_STORAGE_WRITE_FAILED', message: 'The run manifest lacks a usable dev server PID.', retryable: false });
  }
  await stopRecordedDevServer(server.pid, server.birthSignature, 1000);
  return manifest;
}

export async function runFlow(
  runtime: ProbefnRuntime,
  input: { sessionId: string; file: string },
): Promise<ProbefnEnvelope<JsonValue>> {
  const flow = await runtime.loadBrowserFlow(input.file);
  return runtime.withSessionOperation(input.sessionId, () => runBrowserFlow(runtime, input, flow), undefined, true);
}

async function runBrowserFlow(
  runtime: ProbefnRuntime,
  input: { sessionId: string; file: string },
  flow: BrowserFlow,
): Promise<ProbefnEnvelope<JsonValue>> {
  const { scope, session: initial } = await runtime.resolveSessionContext(input.sessionId);
  const executedSteps: string[] = [];
  const traceCheckpoints: string[] = [];
  const assertions: FlowAssertion[] = [];
  let failureMessage: string | undefined;
  let lastCheckpointId: string | null = null;
  let lastReportPath: string | null = null;
  let redactedValues = 0;

  const eventKinds = new Set<CheckEventSink>();
  for (const step of flow.steps) {
    if (step.command === 'expect.network') eventKinds.add('network');
    if (step.command === 'expect.noConsoleErrors') {
      eventKinds.add('console');
      eventKinds.add('page-errors');
    }
  }
  const sinks = Object.fromEntries([...eventKinds].map(kind => [
    kind, scope.artifactStore.createEventSink(initial.runId, kind, 'events').getCurrentRelativePath(),
  ])) as Partial<Record<CheckEventSink, string>>;
  let repoRoot = runtime.getRepoRoot();
  let flowStart: FlowEventPositions = {};

  await runtime.withFlow(initial, async ({ page, sinkPaths, flushEvents }, signal) => {
    const flushCheckedEvents = async () => {
      await flushEvents();
      signal.throwIfAborted();
      await assertEventIntegrity(scope.artifactStore, initial.runId);
    };
    let previousStepStart: FlowEventPositions | undefined;
    let stepWindowStart = flowStart;
    for (const [stepIndex, step] of flow.steps.entries()) {
      signal.throwIfAborted();
      executedSteps.push(step.command);
      const next = flow.steps[stepIndex + 1];
      let thisStepStart: FlowEventPositions | undefined;
      if (next?.command === 'expect.noConsoleErrors' && next.since === 'step') {
        await flushCheckedEvents();
        stepWindowStart = await captureFlowEventPositions(repoRoot, {
          ...(sinks.console ? { console: sinks.console } : {}),
          ...(sinks['page-errors'] ? { 'page-errors': sinks['page-errors'] } : {}),
        }, signal, stepWindowStart);
        thisStepStart = stepWindowStart;
        signal.throwIfAborted();
      }

      switch (step.command) {
        case 'page.open':
          await openPage(runtime, { sessionId: input.sessionId, url: step.url }, eventKinds.size > 0);
          break;
        case 'page.act':
          try {
            await actOnPage(runtime, {
              sessionId: input.sessionId,
              action: step.action,
              ...(step.query ? { query: step.query } : {}),
              ...(step.selector ? { selector: step.selector } : {}),
              ...(step.value !== undefined ? { value: step.value } : {}),
              ...(step.key !== undefined ? { key: step.key } : {}),
            });
          } catch (error) {
            signal.throwIfAborted();
            if (!step.selector || isProbefnError(error)) throw error;
            throw createProbefnError({ code: 'E_ASSERTION_FAILED', message: `Step ${stepIndex + 1} (${step.command}) failed: could not perform the action with its selector.`, cause: error });
          }
          break;
        case 'checkpoint.create': {
          const checkpoint = expectSuccess(await createCheckpointFromSession(runtime, {
            sessionId: input.sessionId,
            name: step.name,
            ...(step.includeTrace ? { includeTrace: true } : {}),
            ...(step.includeStyles ? { includeStyles: true } : {}),
          })).data as { checkpointId: string };
          lastCheckpointId = checkpoint.checkpointId;
          if (step.includeTrace) traceCheckpoints.push(step.name);
          break;
        }
        case 'report.export':
          // Export after trace finalization.
          break;
        default: {
          const { diagnostic, ...assertion } = await evaluateFlowCheck(step, stepIndex, {
            page, signal, repoRoot, sinks, flowStart, flushEvents: flushCheckedEvents,
            ...(previousStepStart ? { previousStepStart } : {}),
          });
          signal.throwIfAborted();
          if (!assertion.passed) {
            const name = await unusedFailureCheckpointName(scope.artifactStore, repoRoot, initial.runId, stepIndex + 1);
            signal.throwIfAborted();
            failureMessage = formatFailedFlowAssertion(assertion, diagnostic);
            try {
              const checkpoint = expectSuccess(await createCheckpointFromSession(runtime, { sessionId: input.sessionId, name }))
                .data as { checkpointId: string };
              lastCheckpointId = checkpoint.checkpointId;
              assertion.evidence.checkpointId = lastCheckpointId;
            } catch (error) {
              signal.throwIfAborted();
              if (!isProbefnError(error) || error.code !== 'E_CHECKPOINT_CAPTURE_FAILED') throw error;
              // A page that cannot be masked safely has no checkpoint. The failed check is still the result.
              lastCheckpointId = null;
              failureMessage += ` No checkpoint was saved: ${error.message}`;
            }
          }
          await scope.sessionManager.recordFlowAssertion(initial, assertion);
          assertions.push(assertion);
          break;
        }
      }
      if (failureMessage) break;
      previousStepStart = thisStepStart;
    }
    if (assertions.length && !failureMessage) {
      await scope.sessionManager.markRunning(input.sessionId, { artifacts: sinkPaths });
    }
  }, async () => {
    const { session } = await runtime.resolveSessionContext(input.sessionId);
    const tracePath = session.artifacts.tracePath;
    if (!tracePath) throw createProbefnError({ code: 'E_CHECKPOINT_CAPTURE_FAILED', message: 'Flow trace was not finalized.', retryable: true });
    if (traceCheckpoints.length) {
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(path.resolve(repoRoot, tracePath))) hash.update(chunk);
      const traceHash = hash.digest('hex');
      for (const name of traceCheckpoints) {
        const manifestPath = scope.artifactStore.getCheckpointPaths(session.runId, name).manifestPath;
        const manifest = JSON.parse(await readFile(path.resolve(repoRoot, manifestPath), 'utf8')) as CheckpointManifest;
        manifest.artifacts = [...manifest.artifacts.filter(artifact => artifact.kind !== 'trace'), { kind: 'trace', path: tracePath, sha256: traceHash }];
        await scope.artifactStore.writeCheckpointManifest(session.runId, name, manifest);
      }
    }
    for (const step of flow.steps) {
      if (step.command !== 'report.export') continue;
      const format = step.format ?? 'json';
      const report = expectSuccess(await exportSessionReport(runtime, { sessionId: input.sessionId, format })).data as { reportPath: string };
      lastReportPath = report.reportPath;
      redactedValues = countRedactedPlaceholders(await readFile(path.resolve(repoRoot, report.reportPath), 'utf8'));
    }
  }, eventKinds.size ? async signal => {
    repoRoot = await canonicalRepoRoot(repoRoot);
    await assertEventIntegrity(scope.artifactStore, initial.runId);
    flowStart = await captureFlowEventPositions(repoRoot, sinks, signal);
  } : undefined);

  if (failureMessage) return createErrorEnvelope({
    code: 'E_ASSERTION_FAILED',
    message: failureMessage,
    retryable: false,
    details: { checkpointId: lastCheckpointId, reportPath: lastReportPath, assertions },
  });
  const { session } = await runtime.resolveSessionContext(input.sessionId);
  return createSuccessEnvelope({
    file: input.file,
    steps: executedSteps,
    assertions,
    checkpointId: lastCheckpointId,
    reportPath: lastReportPath,
    redactedValues,
    consoleSink: session.artifacts.consoleSinkPath ?? null,
    pageErrorSink: session.artifacts.pageErrorSinkPath ?? null,
    networkSink: session.artifacts.networkSinkPath ?? null,
    devServerStdoutSink: session.artifacts.devServerStdoutSinkPath ?? null,
    devServerStderrSink: session.artifacts.devServerStderrSinkPath ?? null,
  });
}

async function assertEventIntegrity(store: ArtifactStore, runId: string) {
  const { failed } = await store.recoverEventWrites(runId);
  if (failed) throw createProbefnError({ code: 'E_STORAGE_WRITE_FAILED', message: 'Flow event capture has a recorded write failure.' });
}

async function unusedFailureCheckpointName(store: ArtifactStore, repoRoot: string, runId: string, stepNumber: number): Promise<string> {
  const base = `failure-step-${stepNumber}`;
  for (let suffix = 1; ; suffix++) {
    const name = suffix === 1 ? base : `${base}-${suffix}`;
    const directory = store.getCheckpointPaths(runId, name).root;
    try { await lstat(path.resolve(repoRoot, directory)); }
    catch (error) {
      if (isMissingPath(error)) return name;
      throw error;
    }
  }
}

/** Read a flow as a plain file of the repository. A link may lead to one. A missing file keeps its own error. */
async function readFlowFile(root: string, relative: string): Promise<string> {
  try {
    const target = await realpath(path.join(root, relative));
    if (!isWithinRoot(root, target)) throw new Error('The flow file is outside the repository.');
    const handle = await openContainedFile(root, target);
    try { return await handle.readFile('utf8'); }
    finally { await handle.close(); }
  } catch (error) {
    if (isMissingPath(error)) throw error;
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    let message = 'Flow files must be regular files within the repository root, or links to one.';
    if (code === 'EACCES' || code === 'EPERM') message = `Flow file ${relative} cannot be opened: permission denied.`;
    if (code === 'ELOOP') message = `Flow file ${relative} cannot be opened: symbolic links form a loop.`;
    throw createProbefnError({
      code: 'E_CONFIG_INVALID',
      message,
      retryable: false,
      cause: error,
    });
  }
}

async function loadFlow(repoRoot: string, file: string): Promise<BrowserFlow> {
  if (path.isAbsolute(file) || file.startsWith('..')) {
    throw createProbefnError({
      code: 'E_CONFIG_INVALID',
      message: 'Flow files must use repository-relative paths.',
      retryable: false,
    });
  }

  const normalizedFile = path.normalize(file);
  const absolutePath = path.resolve(repoRoot, normalizedFile);
  const relativeToRoot = path.relative(repoRoot, absolutePath);
  if (relativeToRoot === '..' || relativeToRoot.startsWith(`..${path.sep}`) || path.isAbsolute(relativeToRoot)) {
    throw createProbefnError({
      code: 'E_CONFIG_INVALID',
      message: 'Flow files must stay within the repository root.',
      retryable: false,
    });
  }
  const contents = await readFlowFile(await canonicalRepoRoot(repoRoot), relativeToRoot);
  let parsed: unknown;
  try {
    parsed = YAML.parse(contents);
  } catch {
    throw createProbefnError({ code: 'E_CONFIG_INVALID', message: 'Flow file is not valid YAML.', retryable: false });
  }
  return parseBrowserFlow(parsed);
}

function expectSuccess(envelope: ProbefnEnvelope<JsonValue>) {
  if (!envelope.ok) {
    throw createProbefnError({
      code: envelope.error.code as never,
      message: envelope.error.message,
      retryable: envelope.error.retryable,
      ...(envelope.error.details ? { details: envelope.error.details } : {}),
    });
  }

  return envelope;
}

function countRedactedPlaceholders(value: string): number {
  return value.match(/\[REDACTED\]/g)?.length ?? 0;
}

export const errorCodeEnum = z.enum(ERROR_CODES);

function createStreamTransport(
  input: Readable,
  output: Writable,
): Transport {
  let buffer = Buffer.alloc(0);
  let started = false;
  let closed = false;

  const onData = (chunk: Buffer | string) => {
    buffer = Buffer.concat([
      buffer,
      typeof chunk === 'string' ? Buffer.from(chunk) : chunk,
    ]);
    while (true) {
      const headerEnd = buffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) {
        return;
      }

      const header = buffer.subarray(0, headerEnd).toString('utf8');
      // Only the headers of an MCP frame are accepted. Any other line ends the connection.
      const lines = header.split('\r\n');
      if (!lines.every(line => /^Content-(?:Length|Type):[^\r\n]*$/i.test(line))) {
        buffer = Buffer.alloc(0);
        transport.onerror?.(new Error('MCP TCP frame has an unknown header.'));
        void transport.close();
        return;
      }
      const lengths = lines.filter(line => /^Content-Length:/i.test(line));
      const lengthMatch = lengths.length === 1 ? lengths[0]!.match(/^Content-Length:\s*(\d+)\s*$/i) : null;
      if (!lengthMatch) {
        buffer = Buffer.alloc(0);
        transport.onerror?.(new Error('MCP TCP frame needs one Content-Length.'));
        void transport.close();
        return;
      }

      const contentLength = Number.parseInt(lengthMatch[1] ?? '0', 10);
      const bodyStart = headerEnd + 4;
      if (buffer.length < bodyStart + contentLength) {
        return;
      }

      const body = buffer.subarray(bodyStart, bodyStart + contentLength);
      buffer = buffer.subarray(bodyStart + contentLength);
      try {
        const message = JSON.parse(body.toString('utf8')) as JSONRPCMessage;
        transport.onmessage?.(message);
      } catch (error) {
        transport.onerror?.(error instanceof Error ? error : new Error(String(error)));
      }
    }
  };

  const onError = (error: Error) => transport.onerror?.(error);
  const onClose = () => {
    if (closed) return;
    closed = true;
    transport.onclose?.();
  };

  const transport: Transport = {
    async start(): Promise<void> {
      if (started) throw new Error('MCP TCP transport is already started.');
      started = true;
      input.on('data', onData);
      input.on('error', onError);
      input.on('end', onClose);
      input.on('close', onClose);
    },
    async close(): Promise<void> {
      input.off('data', onData);
      input.off('error', onError);
      input.off('end', onClose);
      input.off('close', onClose);
      if (!input.destroyed) input.destroy();
      if (!output.destroyed) output.end();
      onClose();
    },
    async send(message: JSONRPCMessage): Promise<void> {
      const payload = Buffer.from(JSON.stringify(message), 'utf8');
      const header = Buffer.from(`Content-Length: ${payload.byteLength}\r\n\r\n`, 'utf8');
      await new Promise<void>((resolve, reject) => {
        output.write(Buffer.concat([header, payload]), (error?: Error | null) => {
          if (error) {
            reject(error);
            return;
          }

          resolve();
        });
      });
    },
  };
  return transport;
}
