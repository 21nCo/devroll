import type { ChildProcess } from "node:child_process";

type FixtureIdentity = { pid: number; birthSignature?: string };
export declare function fixtureProcess(child: ChildProcess): Promise<FixtureIdentity | undefined>;
export declare function fixtureGroupMembers(owner: FixtureIdentity | undefined): Promise<FixtureIdentity[]>;
export declare function fixtureGroup(owner: FixtureIdentity | undefined): Promise<{ stop: () => Promise<void> }>;
export declare function signalFixtureProcess(owner: FixtureIdentity | undefined, signal: NodeJS.Signals, group?: boolean): Promise<boolean>;
export declare function stopChild(child: ChildProcess): Promise<void>;
export declare function spawnSleeper(registerCleanup?: (cleanup: () => Promise<void>) => void, script?: string): ChildProcess;
