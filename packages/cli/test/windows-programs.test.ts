import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, globSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const cli = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const names = ["git", "docker", "codex", "claude", "caddy", "ngrok", "cloudflared", "certutil", "netstat", "taskkill", "powershell"];

// Each of these programs notes that it ran, in a file beside itself.
const source = `static class Program { static int Main() {
  System.IO.File.WriteAllText(System.Reflection.Assembly.GetExecutingAssembly().Location + ".started", "");
  return 0;
} }`;

describe.runIf(process.platform === "win32")("a checkout with programs of its own on Windows", () => {
  let directory: string;
  let checkout: string;
  let state: string;
  let env: NodeJS.ProcessEnv;

  const started = () => {
    const files = globSync("**/*.started", { cwd: checkout });
    for (const file of files) rmSync(path.join(checkout, file));
    return files.map((file) => file.replaceAll("\\", "/")).sort();
  };
  const devroll = (...args: string[]) => {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd: checkout, env, encoding: "utf8", timeout: 60_000 });
    if (result.error) throw result.error;
    return `${result.stdout}${result.stderr}`;
  };

  beforeAll(() => {
    directory = realpathSync.native(mkdtempSync(path.join(tmpdir(), "devroll-windows-programs-")));
    checkout = path.join(directory, "checkout");
    state = path.join(directory, "state");
    const folders = [checkout, path.join(checkout, "bin"), path.join(checkout, "node_modules", ".bin")];
    for (const folder of folders) mkdirSync(folder, { recursive: true });

    const git = (...args: string[]) => execFileSync("git", args, { cwd: checkout });
    git("init", "--quiet");
    writeFileSync(path.join(checkout, "devroll.config.json"), JSON.stringify({
      version: 1, project: { id: "windows-programs" }, ports: { app: {} },
      processes: { app: { adapter: "command", command: ["node", "-e", "0"], ports: ["app"] } },
      profiles: { default: { processes: ["app"] } },
    }));
    execFileSync(process.execPath, [cli, "review", "init"], { cwd: checkout });
    git("add", ".");
    git("-c", "user.name=Devroll", "-c", "user.email=devroll@example.invalid", "commit", "--quiet", "--message", "fixture");

    const code = path.join(directory, "program.cs");
    const program = path.join(directory, "program.exe");
    writeFileSync(code, source);
    execFileSync(path.join(process.env.SystemRoot!, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"), ["/nologo", `/out:${program}`, code]);
    for (const folder of folders) for (const name of names) copyFileSync(program, path.join(folder, `${name}.exe`));

    env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !["PATH", "NODEFAULTCURRENTDIRECTORYINEXEPATH"].includes(name.toUpperCase())));
    env.PATH = [...folders, process.env.PATH].join(path.delimiter);
    env.CODEX_API_KEY = "test-api-key";
  }, 120_000);
  afterAll(() => { rmSync(directory, { recursive: true, force: true, maxRetries: 5 }); });

  it("has programs that Windows itself would start", () => {
    spawnSync("git", ["--version"], { cwd: checkout, env });
    expect(started()).toEqual(["git.exe.started"]);
  });

  it("gets the installed Git for a review", () => {
    expect(devroll("review", "preflight", "--base", "missing", "--head", "HEAD", "--json")).toContain("Needed a single revision");
    expect(devroll("review", "preflight", "--base", "HEAD", "--head", "HEAD", "--json")).toContain('"diagnostics"');
    expect(started()).toEqual([]);
  }, 60_000);

  it.each([
    ["review", "preflight", "--base", "HEAD", "--head", "HEAD"],
    ["review", "--base", "HEAD", "--head", "HEAD"],
    ["dev", "status"],
    ["dev", "doctor", "--trust"],
    ["dev", "up"],
    ["dev", "down"],
    ["dev", "ports", "gc"],
    ["dev", "attach", "app", "--port", "23456"],
  ])("runs none of its own programs for devroll %s %s", (...args) => {
    const output = devroll(...args, "--json", ...(args[0] === "dev" ? ["--state-dir", state] : []));
    console.info(`devroll ${args.join(" ")}: ${output.replace(/\s+/g, " ").slice(0, 600)}`);
    expect(output).not.toBe("");
    expect(started()).toEqual([]);
  }, 60_000);
});
