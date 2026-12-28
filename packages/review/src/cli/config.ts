import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { safeDirectory, DEFAULT_CONFIG, DEFAULT_POLICY, parsePanelPolicy, validateConfig, validatePolicy, type PanelPolicy, type ReviewFnConfig, type ReviewPolicy } from "../core/index.js";

import { isCommitId } from "../core/change.js";
import { readReviewConfiguration, type ReviewConfigurationFile } from "../core/panel/policy.js";
import { LEGACY_REVIEW_DIRECTORY, REVIEW_DIRECTORY, REVIEW_FILES, readReviewTreeFile, resolveReviewCommit, resolveReviewDirectory, reviewPathExists } from "../core/review-directory.js";

export async function loadConfig(file: string): Promise<ReviewFnConfig> {
  return validateConfig(JSON.parse(await readFile(file, "utf8")));
}

export async function loadPolicy(file: string): Promise<ReviewPolicy> {
  return validatePolicy(JSON.parse(await readFile(file, "utf8")));
}

async function trustedJson(root: string, revision: string, name: string, relative?: string, signal?: AbortSignal): Promise<unknown> {
  const commit = isCommitId(revision) ? revision : await resolveReviewCommit(root, revision, signal);
  const file = relative ?? `${await resolveReviewDirectory(root, commit, signal)}/${name}`;
  const text = await readReviewTreeFile(root, commit, file, 5_000_000, signal);
  if (text === undefined) throw new Error(`Trusted base configuration is missing ${file}.`);
  return JSON.parse(text);
}

export async function loadTrustedConfigFromBase(root: string, commit: string, relative?: string, signal?: AbortSignal): Promise<ReviewFnConfig> {
  return validateConfig(await trustedJson(root, commit, "config.json", relative, signal));
}

export async function loadTrustedPolicyFromBase(root: string, commit: string, relative?: string, signal?: AbortSignal): Promise<ReviewPolicy> {
  return validatePolicy(await trustedJson(root, commit, "policy.json", relative, signal));
}

export async function readRunConfigurationFile(root: string, file: string, commit?: string, signal?: AbortSignal): Promise<ReviewConfigurationFile> {
  const relative = commit === undefined ? path.relative(root, path.resolve(root, file)).split(path.sep).join("/") : file;
  const source = await readReviewConfiguration(root, relative, 5_000_000, commit, signal);
  if (!source) throw new Error(`Trusted base configuration is missing ${file}.`);
  return source;
}

async function refuseExisting(root: string, names: string[]): Promise<void> {
  for (const directory of [REVIEW_DIRECTORY, LEGACY_REVIEW_DIRECTORY]) {
    for (const name of names) {
      const relative = `${directory}/${name}`;
      if (await reviewPathExists(path.join(root, relative))) throw new Error(`Refusing to overwrite ${relative}.`);
    }
  }
}

/** One folder is read at a time, so a file in the current folder would hide the settings in the earlier one. */
async function refuseLegacyDirectory(root: string, names: string[]): Promise<void> {
  if (await resolveReviewDirectory(root) !== LEGACY_REVIEW_DIRECTORY) return;
  const list = (directory: string, files: readonly string[], word: string) => files.map(name => `${directory}/${name}`).join(` ${word} `);
  throw new Error(`Refusing to write ${list(REVIEW_DIRECTORY, names, "and")} beside an existing ${list(LEGACY_REVIEW_DIRECTORY, REVIEW_FILES.filter(name => !names.includes(name)), "or")}. Move ${LEGACY_REVIEW_DIRECTORY} to ${REVIEW_DIRECTORY}, or add ${list(LEGACY_REVIEW_DIRECTORY, names, "and")} by hand.`);
}

export async function initializeConfiguration(root: string): Promise<string[]> {
  const directory = path.join(root, REVIEW_DIRECTORY);
  const names = ["config.json", "policy.json"];
  await refuseExisting(root, names);
  await refuseLegacyDirectory(root, names);
  await safeDirectory(directory);
  const files = names.map(name => path.join(directory, name));
  await writeFile(files[0], `${JSON.stringify(DEFAULT_CONFIG, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  await writeFile(files[1], `${JSON.stringify(DEFAULT_POLICY, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  return files;
}

/**
 * The panel initialization template: one general stage-1 slot that also extracts requirements, and one general
 * stage-2 slot, both on the Codex harness with the default inference. `harness.version` is the exact version the
 * harness reports (`codex --version`) and must be updated to the installed Codex before a run can complete.
 */
export const PANEL_POLICY_TEMPLATE: PanelPolicy = parsePanelPolicy({
  version: 1,
  slots: [
    { id: "codex-general", stage: 1, harness: { adapter: "codex", version: "codex-cli 0.154.0" }, inference: { ...DEFAULT_CONFIG.inference }, lens: "general", budget: { timeoutMs: 20 * 60_000, maxOutputBytes: 10_000_000 } },
    { id: "codex-second-pass", stage: 2, harness: { adapter: "codex", version: "codex-cli 0.154.0" }, inference: { ...DEFAULT_CONFIG.inference }, lens: "general", budget: { timeoutMs: 20 * 60_000, maxOutputBytes: 10_000_000 } },
  ],
  quorum: { stage1: 1, stage2: 1 },
  requirementsSlot: "codex-general",
  maxConcurrentSlots: 2,
  incremental: "full",
});

/** Write the panel policy template without replacing an existing file. */
export async function initializePanelPolicy(root: string): Promise<string> {
  await refuseExisting(root, ["panel.json"]);
  await refuseLegacyDirectory(root, ["panel.json"]);
  const directory = path.join(root, REVIEW_DIRECTORY);
  await safeDirectory(directory);
  const file = path.join(directory, "panel.json");
  await writeFile(file, `${JSON.stringify(PANEL_POLICY_TEMPLATE, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  return file;
}
