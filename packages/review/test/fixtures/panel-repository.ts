import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

export async function panelRepository(cwd: string): Promise<{ base: string; head: string }> {
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main", ...args], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5_000,
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  }).trim();
  git("init", "--quiet");
  await mkdir(path.join(cwd, "src"));
  const source = path.join(cwd, "src", "index.ts");
  await writeFile(source, "export const value = 0;\n");
  git("add", "--all");
  git("commit", "--quiet", "-m", "base");
  const base = git("rev-parse", "HEAD");
  await writeFile(source, "export function parse(body) {\n  return body.length;\n}\n");
  git("commit", "--quiet", "-am", "head");
  return { base, head: git("rev-parse", "HEAD") };
}
