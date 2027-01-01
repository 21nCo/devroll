import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { packageVersion } from "./paths.js";
import { main } from "./program.js";
import { cleanUp, startTestDaemon, temporaryDirectory, temporaryProject } from "./test-support.js";

afterEach(cleanUp);

async function run(argv: string[], cwd?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const code = await main(argv, {
    stdout: (text) => { stdout += text; },
    stderr: (text) => { stderr += text; },
    cwd: cwd ?? await temporaryDirectory("cwd"),
  });
  return { code, stdout, stderr };
}

const SETTLED = { "package.json": JSON.stringify({ name: "sample-shop" }), "src/design/landing/hero.frame.svelte": "<h1>Hero</h1>\n" };
const UNDECIDED = {
  "src/design/landing/hero.frame.tsx": "import { Variants } from \"@iterbar/react\";\nexport default function Hero() {\n  return <Variants slot=\"hero\" variants={{ calm: <p />, bold: <b /> }} default=\"calm\" />;\n}\n",
};

describe("the designplane command", () => {
  it("answers --version and --help with exit code 0", async () => {
    expect(await run(["--version"])).toMatchObject({ code: 0, stdout: `${packageVersion()}\n` });
    const help = await run(["--help"]);
    expect(help.code).toBe(0);
    for (const command of ["dev", "new", "init", "projects", "plugin", "agents", "mcp", "check", "tool", "frames", "screenshot", "promote"]) expect(help.stdout, command).toMatch(new RegExp(`^  ${command}\\b`, "m"));
    const tools = await run(["tool", "--help"]);
    for (const tool of ["list-frames", "write-frame", "screenshot-frame", "wait-for-thread"]) expect(tools.stdout, tool).toContain(tool);
  });

  it("exits with 2 for a mistake in how it was called", async () => {
    for (const argv of [["nonsense"], ["new"], ["dev", "--port", "abc"], ["check", "--unknown"], ["screenshot", "landing/hero", "--widths", "1"], ["check", "--project", "does/not/exist"], ["new", "Bad Name"]]) {
      const result = await run(argv);
      expect(result.code, argv.join(" ")).toBe(2);
      expect(result.stderr, argv.join(" ")).not.toBe("");
    }
  });

  it("checks a project: 0 when clean, 1 with problems, as text or one JSON document", async () => {
    const clean = await temporaryProject(SETTLED);
    expect(await run(["check"], clean)).toMatchObject({ code: 0, stdout: "Designplane check passed.\n" });

    const undecided = await temporaryProject(UNDECIDED);
    const text = await run(["check", "--project", undecided]);
    expect(text.code).toBe(1);
    expect(text.stdout).toContain("open_variants");

    const json = await run(["--json", "check", "--project", undecided]);
    expect(json.code).toBe(1);
    expect(JSON.stringify(JSON.parse(json.stdout))).toContain("\"open_variants\"");
  });

  it("plans init and scaffolds new from the command line", async () => {
    const project = await temporaryProject({ "package.json": "{}", "vite.config.ts": "export default { plugins: [] };\n" });
    const planned = await run(["init", "--dry-run"], project);
    expect(planned.code).toBe(0);
    expect(planned.stdout).toContain("[would write] vite.config.ts");
    expect(await readFile(join(project, "vite.config.ts"), "utf8")).toBe("export default { plugins: [] };\n");

    const cwd = await temporaryDirectory("cwd");
    const created = await run(["new", "shop", "--dir", "shop", "--react"], cwd);
    expect(created.code).toBe(0);
    expect(await readdir(join(cwd, "shop", "src/design/landing"))).toEqual(["hero.frame.tsx"]);
  });

  it("lists the projects it created, set up or started, in text and as JSON", async () => {
    const cwd = await temporaryDirectory("cwd");
    expect((await run(["new", "listed-shop", "--dir", "listed-shop"], cwd)).code).toBe(0);
    const test = await startTestDaemon(SETTLED, { projectsFile: process.env.DESIGNPLANE_PROJECTS_FILE! });

    const text = await run(["projects"], test.projectRoot);
    expect(text.code).toBe(0);
    const lines = text.stdout.trimEnd().split("\n");
    // The project the command runs in comes first.
    expect(lines[0]).toMatch(new RegExp(`^sample-shop\\s+\\S+\\s+running  file://.*/\\.designplane/open\\.html$`));
    expect(lines.some((line) => /^listed-shop\s+\S+listed-shop\s+stopped$/.test(line))).toBe(true);

    const json = JSON.parse((await run(["projects", "--json"], test.projectRoot)).stdout) as Record<string, unknown>;
    expect(JSON.stringify(json)).toContain(join(cwd, "listed-shop"));
    expect(JSON.stringify(json)).not.toContain(test.daemon.info.token);

    const tool = await run(["tool", "list-projects", "--json", "--project", test.projectRoot]);
    expect(tool.code).toBe(0);
    expect(tool.stdout).toContain("listed-shop");
  });

  it("runs tools against the project's daemon, by name and through the short commands", async () => {
    const test = await startTestDaemon(SETTLED);
    const frames = await run(["frames"], test.projectRoot);
    expect(frames).toMatchObject({ code: 0, stdout: "landing/hero\tsvelte\tsrc/design/landing/hero.frame.svelte\n" });

    const generated = await run(["tool", "read-frame", "--id", "landing/hero", "--json", "--project", test.projectRoot]);
    expect(generated.code).toBe(0);
    expect(JSON.stringify(JSON.parse(generated.stdout))).toContain("<h1>Hero</h1>");

    const promoted = await run(["promote", "landing/hero", "src/lib/Hero.svelte"], test.projectRoot);
    expect(promoted).toMatchObject({ code: 0 });
    expect(await readFile(join(test.projectRoot, "src/lib/Hero.svelte"), "utf8")).toBe("<h1>Hero</h1>\n");
    expect((await run(["promote", "landing/hero", "src/lib/Again.svelte"], test.projectRoot)).code).toBe(1);
  });

  it("writes screenshots to files", async () => {
    const test = await startTestDaemon(SETTLED);
    const out = await temporaryDirectory("shots");
    expect((await run(["screenshot", "landing/hero", "--out", out], test.projectRoot)).code).toBe(1);

    await test.call("POST", "/origins", { origins: [], devServerOrigin: "http://localhost:5173" });
    const taken = await run(["screenshot", "landing/hero", "--widths", "390,1440", "--variant", "hero:bold", "--out", out], test.projectRoot);
    expect(taken.code).toBe(0);
    expect((await readdir(out)).sort()).toEqual(["landing-hero-1440.png", "landing-hero-390.png"]);
    expect(await readFile(join(out, "landing-hero-390.png"), "utf8")).toBe("png-390");
    expect(test.screenshots.calls.at(-1)).toMatchObject({ variants: { hero: "bold" }, widths: [390, 1440] });
  });

  it("fails with exit code 1 and a hint when no daemon runs", async () => {
    const result = await run(["frames"], await temporaryProject(SETTLED));
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("designplane dev");
  });
});
