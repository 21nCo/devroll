import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROJECTS_FILE_ENV } from "@designplane/core/node";

// No test may write the owner's own list of projects: commands and daemons that are given no file use this one.
const directory = mkdtempSync(join(tmpdir(), "designplane-test-projects-"));
process.env[PROJECTS_FILE_ENV] = join(directory, "designplane-projects.json");
process.once("exit", () => rmSync(directory, { recursive: true, force: true }));
