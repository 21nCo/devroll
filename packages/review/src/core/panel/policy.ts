import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import path from "node:path";

import { stableStringify } from "../canonical.js";
import { isCommitId } from "../change.js";
import { ReviewFnError } from "../errors.js";
import { LEGACY_REVIEW_DIRECTORY, REVIEW_DIRECTORY, readReviewTreeFile, resolveReviewCommit, reviewGit, resolveReviewDirectory, reviewTreePath, type ReviewDirectory } from "../review-directory.js";
import { safeRead } from "../safe-files.js";
import { gateWeakenings } from "./gate-policy.js";
import { PANEL_DEFAULT_MAX_CONCURRENT_SLOTS, type PanelPolicy, type PanelSlot } from "./types.js";
import { validatePanelPolicy } from "./validate.js";

/** Repository-relative location of the panel policy. */
export const PANEL_POLICY_PATH = `${REVIEW_DIRECTORY}/panel.json`;
const MAX_POLICY_BYTES = 1024 * 1024;

/** A valid panel policy, or `REVIEWFN_CONFIG_INVALID` naming the validation issues. */
export function parsePanelPolicy(input: unknown): PanelPolicy {
  const validation = validatePanelPolicy(input);
  if (!validation.valid) {
    const details = validation.issues.map(issue => `${issue.path || "/"} ${issue.message}`).join("; ");
    throw new ReviewFnError("REVIEWFN_CONFIG_INVALID", `Invalid panel policy: ${details}`, { issues: validation.issues });
  }
  return structuredClone(input) as PanelPolicy;
}

export function effectiveMaxConcurrentSlots(policy: PanelPolicy): number {
  return policy.maxConcurrentSlots ?? PANEL_DEFAULT_MAX_CONCURRENT_SLOTS;
}

/** Harness and model pair of a slot within its stage: what a repository may add lenses to. */
function pairKey(slot: PanelSlot): string {
  return stableStringify({ stage: slot.stage, harness: slot.harness, inference: slot.inference });
}

/**
 * Apply a repository copy of the panel policy to the trusted one. The copy may only tighten: raise quorums, add slots
 * with new lenses to a harness and model pair the trusted policy already has in that stage, lower budgets and
 * concurrency, or append gate declarations for isolated execution. Trusted slots and gates keep their order and
 * precede additions. `REVIEWFN_PANEL_POLICY_WEAKENED` lists the changes that violate these rules.
 */
export function applyRepositoryPanelPolicy(trustedInput: PanelPolicy, repositoryInput: unknown): PanelPolicy {
  return applyValidatedRepositoryPanelPolicy(parsePanelPolicy(trustedInput), parsePanelPolicy(repositoryInput));
}

function applyValidatedRepositoryPanelPolicy(trusted: PanelPolicy, repository: PanelPolicy): PanelPolicy {
  const reasons: string[] = [];
  for (const stage of ["stage1", "stage2"] as const) {
    if (repository.quorum[stage] < trusted.quorum[stage]) reasons.push(`lowers quorum.${stage} from ${trusted.quorum[stage]} to ${repository.quorum[stage]}`);
  }
  if (effectiveMaxConcurrentSlots(repository) > effectiveMaxConcurrentSlots(trusted)) reasons.push(`raises maxConcurrentSlots from ${effectiveMaxConcurrentSlots(trusted)} to ${effectiveMaxConcurrentSlots(repository)}`);
  if (repository.incremental !== trusted.incremental) reasons.push(`changes incremental from ${trusted.incremental} to ${repository.incremental}`);
  if (repository.requirementsSlot !== trusted.requirementsSlot) reasons.push(`changes requirementsSlot from ${String(trusted.requirementsSlot)} to ${String(repository.requirementsSlot)}`);
  // Harness profiles decide what runs on the host (argv, environment, model and sandbox reporting), so they come only
  // from trusted configuration: a repository copy may drop an unused one, but never add or change one.
  const trustedProfiles = trusted.profiles ?? {};
  for (const [name, profile] of Object.entries(repository.profiles ?? {})) {
    // An entry set to undefined declares no profile, in either copy, as the validator reads it.
    if (profile === undefined) continue;
    if (!Object.hasOwn(trustedProfiles, name) || trustedProfiles[name] === undefined) reasons.push(`adds harness profile ${name}`);
    else if (stableStringify(profile) !== stableStringify(trustedProfiles[name])) reasons.push(`changes harness profile ${name}`);
  }
  // Code-reference context rules come only from trusted configuration, like profiles.
  for (const key of ["contextPairs", "contextExcludeGlobs"] as const) {
    if (stableStringify(repository[key] ?? null) !== stableStringify(trusted[key] ?? null)) reasons.push(`changes ${key}`);
  }
  reasons.push(...gateWeakenings(trusted.gates ?? [], repository.gates ?? []));
  const repositoryIds = new Set(repository.slots.map(slot => slot.id));
  trusted.slots.forEach((slot, index) => {
    const candidate = repository.slots[index];
    if (!repositoryIds.has(slot.id)) return void reasons.push(`removes slot ${slot.id}`);
    if (candidate?.id !== slot.id) return void reasons.push(`moves slot ${slot.id} from position ${index}`);
    if (candidate.stage !== slot.stage) reasons.push(`changes slot ${slot.id} stage`);
    if (stableStringify(candidate.harness) !== stableStringify(slot.harness)) reasons.push(`changes slot ${slot.id} harness`);
    if (stableStringify(candidate.inference) !== stableStringify(slot.inference)) reasons.push(`changes slot ${slot.id} inference (provider, model, auth or credential)`);
    if (candidate.lens !== slot.lens) reasons.push(`changes slot ${slot.id} lens`);
    for (const key of ["timeoutMs", "maxOutputBytes"] as const) if (candidate.budget[key] > slot.budget[key]) reasons.push(`raises slot ${slot.id} budget.${key}`);
  });
  const lensesByPair = new Map<string, Set<string>>();
  for (const slot of trusted.slots) lensesByPair.set(pairKey(slot), (lensesByPair.get(pairKey(slot)) ?? new Set()).add(slot.lens));
  for (const added of repository.slots.slice(trusted.slots.length)) {
    if (trusted.slots.some(slot => slot.id === added.id)) continue;
    const pairs = trusted.slots.filter(slot => pairKey(slot) === pairKey(added));
    if (!pairs.length) { reasons.push(`adds slot ${added.id}, whose stage, harness and model pair the trusted policy does not have`); continue; }
    // An added slot brings a new lens to its pair: repeating a lens would only add a collapsed duplicate run.
    const lenses = lensesByPair.get(pairKey(added))!;
    if (lenses.has(added.lens)) reasons.push(`adds slot ${added.id} with lens ${added.lens}, which its stage, harness and model pair already has`);
    lenses.add(added.lens);
    for (const key of ["timeoutMs", "maxOutputBytes"] as const) if (added.budget[key] > Math.max(...pairs.map(slot => slot.budget[key]))) reasons.push(`adds slot ${added.id} with a larger budget.${key} than its trusted pair`);
  }
  if (reasons.length) throw new ReviewFnError("REVIEWFN_PANEL_POLICY_WEAKENED", `The repository panel policy weakens the trusted policy: it ${reasons.join("; ")}.`, { reasons });
  return repository;
}

function parseJson(text: string, origin: string): unknown {
  try { return JSON.parse(text); }
  catch (error) { throw new ReviewFnError("REVIEWFN_CONFIG_INVALID", `The panel policy at ${origin} is not JSON: ${error instanceof Error ? error.message : String(error)}`); }
}

/**
 * The panel policy JSON committed at `revision`, read from the object store without the working tree, filters or
 * text conversion. `undefined` when the revision has no file at that path.
 */
export async function readPanelPolicyAtRevision(root: string, revision: string, relative?: string, signal?: AbortSignal): Promise<unknown | undefined> {
  const commit = isCommitId(revision) ? revision : await resolveReviewCommit(root, revision, signal);
  const file = relative ?? `${await resolveReviewDirectory(root, commit, signal)}/panel.json`;
  const text = await readReviewTreeFile(root, commit, file, MAX_POLICY_BYTES, signal);
  return text === undefined ? undefined : parseJson(text, `${commit}:${file}`);
}

export interface PanelPolicyLoadOptions {
  root: string;
  base: string;
  head: string;
  /** In CI, or with `--trusted-config-from-base`: the base revision's copy is trusted and the head copy may only tighten it. */
  trustedFromBase: boolean;
  path?: string;
  directories?: { working: ReviewDirectory; base?: ReviewDirectory; head?: ReviewDirectory };
  onDirectory?: (directory: ReviewDirectory) => void;
  signal?: AbortSignal;
}

export interface LoadedPanelPolicy {
  policy: PanelPolicy;
  /** `base`: the trusted copy alone; `base+repository`: the head copy tightened it; `working-tree`: a local, untrusted run. */
  source: "base" | "base+repository" | "working-tree";
}

export interface ReviewConfigurationFile {
  path: string;
  text: string;
  bytes: Buffer;
  commit?: string;
  canonicalPath?: string;
}

export type ReviewConfigurationCheck = (
  file: ReviewConfigurationFile,
  files: readonly ReviewConfigurationFile[],
) => void | Promise<void>;

export async function readReviewConfiguration(root: string, relative: string, maxBytes: number, commit?: string, signal?: AbortSignal): Promise<ReviewConfigurationFile | undefined> {
  if (commit !== undefined) {
    const text = await readReviewTreeFile(root, commit, relative, maxBytes, signal);
    if (text === undefined) return undefined;
    const bytes = Buffer.from(text);
    if (text.includes("\uFFFD")) {
      const blob = (await reviewGit(root, ["rev-parse", "--verify", "--end-of-options", `${commit}:${relative}`], signal)).trim();
      const hash = createHash(blob.length === 64 ? "sha256" : "sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
      if (hash !== blob) throw new ReviewFnError("REVIEWFN_CONFIG_INVALID", `The review file ${relative} at ${commit} is not UTF-8.`);
    }
    return { path: relative, text, bytes, commit };
  }
  const workspace = await realpath(root);
  const canonicalPath = await realpath(path.resolve(workspace, relative));
  const contained = path.relative(workspace, canonicalPath);
  if (contained === ".." || contained.startsWith(`..${path.sep}`) || path.isAbsolute(contained)) {
    throw new ReviewFnError("REVIEWFN_CONFIG_INVALID", "Review file must stay inside the MCP workspace.");
  }
  const bytes = await safeRead(canonicalPath, maxBytes);
  return { path: relative, text: bytes.toString("utf8"), bytes, canonicalPath };
}

/**
 * Load the panel policy. With `trustedFromBase` the base revision's copy is required, and a head copy that differs is
 * applied with `applyRepositoryPanelPolicy`, so a pull request cannot weaken the panel reviewing it. Otherwise the
 * working tree copy is used, as a local 0.1 run uses its working tree policy.
 */
export async function loadPanelPolicy(options: PanelPolicyLoadOptions): Promise<LoadedPanelPolicy> {
  return (await preparePanelPolicy(options)).parse();
}

export async function preparePanelPolicy(options: PanelPolicyLoadOptions, capture = false): Promise<{ files: ReviewConfigurationFile[]; parse(): Promise<LoadedPanelPolicy> }> {
  const { root, signal } = options;
  const explicit = options.path === undefined ? undefined : reviewTreePath(options.path);
  const pathIn = (directory: ReviewDirectory) => {
    const other = directory === REVIEW_DIRECTORY ? LEGACY_REVIEW_DIRECTORY : REVIEW_DIRECTORY;
    if (explicit?.startsWith(`${other}/`)) throw new ReviewFnError("REVIEWFN_CONFIG_INVALID", `--panel conflicts with the resolved review directory ${directory}.`);
    return explicit ?? `${directory}/panel.json`;
  };
  if (!options.trustedFromBase) {
    const directory = options.directories?.working ?? await resolveReviewDirectory(root, undefined, signal);
    options.onDirectory?.(directory);
    const relative = pathIn(directory);
    const file = capture ? await readReviewConfiguration(root, relative, MAX_POLICY_BYTES) : undefined;
    return { files: file ? [file] : [], async parse() {
      const text = file?.text ?? (await safeRead(path.resolve(root, relative), MAX_POLICY_BYTES)).toString("utf8");
      return { policy: parsePanelPolicy(parseJson(text, relative)), source: "working-tree" };
    } };
  }
  const base = isCommitId(options.base) ? options.base : await resolveReviewCommit(root, options.base, signal);
  const head = options.head === options.base ? base : isCommitId(options.head) ? options.head : await resolveReviewCommit(root, options.head, signal);
  const baseDirectory = options.directories?.base ?? await resolveReviewDirectory(root, base, signal);
  options.onDirectory?.(baseDirectory);
  const basePath = pathIn(baseDirectory);
  const headPolicyPath = async () => {
    const headDirectory = options.directories?.head ?? (base === head ? baseDirectory : await resolveReviewDirectory(root, head, signal));
    options.onDirectory?.(headDirectory);
    return basePath.startsWith(`${baseDirectory}/`)
      ? `${headDirectory}/${basePath.slice(baseDirectory.length + 1)}` : basePath;
  };
  const missingBase = () => new ReviewFnError("REVIEWFN_CONFIG_INVALID", `The trusted base revision has no panel policy at ${basePath}.`);
  const effective = (trusted: PanelPolicy, repositoryInput: unknown | undefined): LoadedPanelPolicy => {
    if (repositoryInput === undefined) return { policy: trusted, source: "base" };
    // Canonical equality is meaningful only after the repository copy passes the closed policy schema.
    const repository = parsePanelPolicy(repositoryInput);
    if (stableStringify(repository) === stableStringify(trusted)) return { policy: trusted, source: "base" };
    return { policy: applyValidatedRepositoryPanelPolicy(trusted, repository), source: "base+repository" };
  };
  if (!capture) {
    return { files: [], async parse() {
      const input = await readPanelPolicyAtRevision(root, base, basePath, signal);
      if (input === undefined) throw missingBase();
      const trusted = parsePanelPolicy(input);
      return effective(trusted, await readPanelPolicyAtRevision(root, head, await headPolicyPath(), signal));
    } };
  }
  const baseFile = await readReviewConfiguration(root, basePath, MAX_POLICY_BYTES, base, signal);
  if (!baseFile) throw missingBase();
  const headFile = head === base ? undefined : await readReviewConfiguration(root, await headPolicyPath(), MAX_POLICY_BYTES, head, signal);
  return { files: headFile ? [baseFile, headFile] : [baseFile], async parse() {
    return effective(parsePanelPolicy(parseJson(baseFile.text, `${base}:${basePath}`)),
      headFile && parseJson(headFile.text, `${head}:${headFile.path}`));
  } };
}
