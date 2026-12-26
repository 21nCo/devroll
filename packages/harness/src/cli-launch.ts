import { assertDirectory, type Platform } from "./cli-home.js";
import { assertResume, assertScope, type ResumeProof, type ScopeKey } from "./cli-resume.js";
import { checkCliVersion, cliRange } from "./cli-version.js";
import { HarnessError } from "./errors.js";
import { assertNoBypassArgs } from "./safety.js";

export type Effort = "low" | "medium" | "high" | "xhigh";
export type LaunchInput = ScopeKey & {
  platform: Platform;
  cwd: string;
  version: string;
  prompt: string;
  model?: string;
  effort?: Effort;
  resume?: { token: string; prior: ResumeProof };
  delivery: "argv" | "stdin";
};
export type Launch = Readonly<{
  executable: "codex" | "claude";
  args: readonly string[];
  cwd: string;
  stdin: string | null;
  display: string;
}>;

const OPTIONS = new Set([
  "kind", "homeKey", "cwdKey", "permission", "platform", "cwd", "version", "prompt", "model", "delivery", "effort", "resume",
]);

function invalidLaunch(): never {
  throw new HarnessError("HARNESSFN_INVALID_OPTION", "Invalid one-shot CLI launch options.");
}

/** Returns a shell-free invocation. Only display is safe for a process summary. */
export function buildCliLaunch(input: LaunchInput): Launch {
  assertScope(input);
  if (Object.keys(input).some((name) => !OPTIONS.has(name))) invalidLaunch();
  const { kind, platform, cwd, permission, version, prompt, model = "", delivery, effort, resume } = input;
  if (platform === "win32") throw new HarnessError("HARNESSFN_UNSUPPORTED_PLATFORM", "Windows CLI launches are not qualified.");
  assertDirectory(platform, cwd);
  if (!checkCliVersion(version, cliRange(kind, "one-shot")).ok) invalidLaunch();
  const codex = kind === "codex";
  if (typeof prompt !== "string" || prompt.includes("\0")) invalidLaunch();
  if (delivery === "argv") {
    if (Buffer.byteLength(prompt) > 256 * 1024 || (codex && prompt === "-")) invalidLaunch();
  } else if (delivery !== "stdin" || !codex) invalidLaunch();
  if (typeof model !== "string") invalidLaunch();
  assertNoBypassArgs([cwd, model]);
  if (model && !/^[a-zA-Z0-9][a-zA-Z0-9._:/@+\[\]-]{0,199}$/.test(model)) invalidLaunch();
  const edit = permission === "edit";
  if (!codex && !edit && model.toLowerCase() === "haiku") invalidLaunch();
  const options = model ? ["--model", model] : [];
  if (effort !== undefined) {
    if (!["low", "medium", "high", "xhigh"].includes(effort)) invalidLaunch();
    if (codex) options.push("-c", "model_reasoning_effort=" + JSON.stringify(effort));
    else options.push("--effort", effort);
  }
  if (resume !== undefined) {
    if (!resume) invalidLaunch();
    assertResume(input, resume.token, resume.prior);
  }

  const mode = edit ? "workspace-write" : "read-only";
  const args: string[] = [];
  const positional: string[] = [];
  if (codex) {
    args.push("exec");
    if (resume) {
      args.push("resume", "--json", ...options, "-c", "sandbox_mode=" + JSON.stringify(mode));
      positional.push(resume.token);
    } else {
      args.push("--json", "-C", cwd, "--sandbox", mode, ...options);
    }
  } else {
    args.push("-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
      "--permission-prompts", "none", "--permission-mode", edit ? "acceptEdits" : "plan", ...options);
    if (resume) args.push("--resume", resume.token);
  }
  assertNoBypassArgs(args);
  args.push("--", ...positional, delivery === "stdin" ? "-" : prompt);
  return {
    executable: codex ? "codex" : "claude",
    args: Object.freeze(args),
    cwd,
    stdin: delivery === "stdin" ? prompt : null,
    display: codex ? "codex exec …" : "claude -p …",
  };
}
