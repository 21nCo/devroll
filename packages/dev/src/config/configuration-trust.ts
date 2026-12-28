import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { matchProjectDigests } from "./trust.js";
import { workspacePath, WorkspacePathError } from "./workspace-path.js";

export interface ConfigurationDigest {
  path: string;
  digest: string;
  commit?: string;
}

export async function readWorkspaceConfiguration(root: string, input: string, label: string): Promise<{ path: string; bytes: Buffer; digest: string }> {
  const filename = await workspacePath(root, input, label, { kind: "file" });
  try {
    const handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await handle.stat()).isFile()) throw new WorkspacePathError(`${label} must name a regular file.`);
      const bytes = await handle.readFile();
      if (await workspacePath(root, input, label, { kind: "file" }) !== filename) {
        throw new WorkspacePathError(`${label} changed while it was being checked.`);
      }
      return { path: filename, bytes, digest: createHash("sha256").update(bytes).digest("hex") };
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error instanceof WorkspacePathError) throw error;
    throw new WorkspacePathError(`${label} could not be read inside the MCP workspace.`);
  }
}

export function projectRelativePath(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join("/");
}

function shellPath(file: string): string {
  const argument = file.startsWith("-") ? `./${file}` : file;
  return /^[a-zA-Z0-9_./-]+$/.test(argument) ? argument : "'" + argument.replaceAll("'", "'\\''") + "'";
}

export function configurationTrustMessage(root: string, files: readonly Pick<ConfigurationDigest, "path" | "commit">[]): string {
  const paths = [...new Set(files.map(file => projectRelativePath(root, file.path)))];
  const list = paths.join(", ");
  const command = `devroll mcp trust ${paths.map(shellPath).join(" ")}`;
  const [commit, ...otherCommits] = new Set(files.flatMap(file => file.commit ? [file.commit.slice(0, 12)] : []));
  const pronoun = paths.length === 1 ? "it" : "them";
  const subject = paths.length === 1 ? "the file" : "the files";
  if (commit) {
    const revisions = [commit, ...otherCommits];
    return `Agent tools cannot use ${list} from ${revisions.length === 1 ? "commit" : "commits"} ${revisions.join(", ")}: ${paths.length === 1 ? "it is not the version" : "they are not the versions"} you trusted. Check out ${revisions.length === 1 ? "that commit" : "those commits"}, review ${subject}, then run in ${root}: ${command}`;
  }
  return `Agent tools cannot use ${list} until you trust ${pronoun}: project configuration can run code on this computer. Review ${subject}, then run in ${root}: ${command}`;
}

export async function untrustedConfiguration(root: string, files: readonly ConfigurationDigest[], stateDir: string): Promise<string | undefined> {
  const trusted = await matchProjectDigests(root, files, stateDir);
  const untrusted = files.filter((file, index) => !trusted[index]
    && files.findIndex(candidate => candidate.path === file.path && candidate.digest === file.digest) === index);
  if (untrusted.length) return configurationTrustMessage(root, untrusted);
}
