import { executeCli } from '@devroll/probe/cli';
import { runMcpCli } from '@devroll/probe/mcp-server';
import { loadConfig } from '@devroll/probe/contracts/config';
import { ArtifactStore } from '@devroll/probe/storage';

const store = new ArtifactStore({ repoRoot: '.' });
const health: Promise<{ failed: boolean }> = store.recoverEventWrites('run');
const scratch = store.recoverTraceScratch('run');
const reconcile: Promise<string> = store.reconcileTraceScratch('run', 'id');
const ack: Promise<void> = store.acknowledgeTraceScratch('run', '.artifacts/runs/run/trace.zip');
void [executeCli, runMcpCli, loadConfig, health, scratch, reconcile, ack];
