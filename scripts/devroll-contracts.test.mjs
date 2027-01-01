import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { load } from "js-yaml";
import { assertNativeArchive } from "./verify-devroll-consumer.mjs";

const root = new URL("../", import.meta.url);
const read = (file) => readFile(new URL(file, root), "utf8");
const manifest = async (id) => JSON.parse(await read(`packages/${id}/package.json`));

const exportsByPackage = {
  devroll: { ".": "index" },
  cli: { ".": "index", "./catalog": "catalog", "./package.json": null },
  tools: { ".": "index" },
  harness: {
    ".": "index", "./claude-code": "claude-code", "./codex": "codex", "./kit": "kit",
    "./protocol": "protocol", "./owned": "owned", "./example": "example-adapter", "./testing": "testing",
  },
  dev: {
    ".": "core/index", "./core": "core/index", "./config": "config/index", "./host-programs": "config/host-programs",
    "./compose": "compose/index", "./processes": "processes/index", "./ports": "ports/index", "./proxy": "proxy/index", "./proxy/attach": "proxy/attach",
    "./proxy/forward-443": "proxy/bundled/forward-443", "./proxy/oauth-relay": "proxy/oauth-relay/index",
    "./proxy/tunnel": "proxy/tunnel/index", "./testing": "testing/index", "./testing/networking": "testing/networking/index",
    "./cli": "cli/index",
  },
  probe: {
    ".": "core/index", "./core": "core/index", "./contracts": "contracts/index", "./contracts/config": "contracts/config",
    "./contracts/envelopes": "contracts/envelopes", "./contracts/errors": "contracts/errors",
    "./contracts/flow": "contracts/flow", "./contracts/manifests": "contracts/manifests", "./storage": "storage/index",
    "./analyzers": "analyzers/index", "./browser-runner": "browser-runner/index", "./dev-server": "dev-server/index",
    "./mcp-server": "mcp-server/index", "./session-reporter": "session-reporter/index",
    "./visual-baselines": "visual-baselines/index", "./cli": "cli/index",
  },
  review: {
    ".": "core/index", "./core": "core/index", "./cli": "cli/index", "./github": "github/index",
    "./context-composio": "context-composio/index", "./harness-cli": "harness-cli/index",
    "./harness-claude-code": "harness-claude-code/index", "./harness-codex": "harness-codex/index",
    "./testing": "testing/index", "./gate": "gate", "./diffpanel": "diffpanel",
  },
};

test("the seven ESM packages expose the frozen runtime and declaration entry points", async () => {
  for (const [id, entries] of Object.entries(exportsByPackage)) {
    const pkg = await manifest(id);
    const expected = Object.fromEntries(Object.entries(entries).map(([name, path]) => [name, path === null
      ? "./package.json"
      : { types: `./dist/${path}.d.ts`, import: `./dist/${path}.js`, default: `./dist/${path}.js` },
    ]));
    assert.deepEqual(pkg.exports, expected, pkg.name);
    for (const [name, entry] of Object.entries(pkg.exports)) {
      if (typeof entry === "object") assert.deepEqual(Object.keys(entry), ["types", "import", "default"], `${pkg.name} ${name}`);
    }
    assert.equal(pkg.type, "module", pkg.name);
    assert.equal(pkg.engines.node, ">=22.13.0", pkg.name);
    assert.equal(pkg.publishConfig.access, "public", pkg.name);
    if (id !== "cli" && id !== "devroll") assert.equal(pkg.bin, undefined, pkg.name);
  }
});

test("Dev's optional peers are supplied by the CLI, with native bindings owned by CliFn", async () => {
  const dev = await manifest("dev");
  const cli = await manifest("cli");
  assert.deepEqual(dev.dependencies, { "@runfn/core": "0.0.1", "@runfn/ssh": "0.0.2", yaml: "^2.9.1" });
  assert.deepEqual(dev.peerDependencies, { "@clifn/core": "0.13.2 || 0.15.0", typescript: "^5.8.3" });
  assert.deepEqual(dev.peerDependenciesMeta, { "@clifn/core": { optional: true }, typescript: { optional: true } });
  assert.equal(cli.dependencies["@clifn/core"], "0.15.0");
  assert.equal(dev.devDependencies["@clifn/core"], cli.dependencies["@clifn/core"]);
  assert.equal(cli.dependencies.typescript, dev.peerDependencies.typescript);
  for (const id of Object.keys(exportsByPackage)) {
    const pkg = await manifest(id);
    for (const field of ["dependencies", "optionalDependencies", "peerDependencies", "devDependencies"]) {
      assert(!Object.hasOwn(pkg[field] ?? {}, "koffi"), `${pkg.name} ${field} directly declares Koffi`);
    }
  }
});

test("the Probe helper files and Review adapter Dockerfile are declared for packaging", async () => {
  const probe = await manifest("probe");
  const paths = ["arm64", "x64"].map((arch) => `macos-helper/${arch}/probefn-macos-helper`);
  assert.deepEqual(probe.publishConfig.executableFiles, paths);
  for (const path of paths) assert(probe.files.includes(path), path);
  const review = await manifest("review");
  assert(review.files.includes("docker/harness-codex/Dockerfile"));
});

test("Probe's release archive requires exactly one executable helper for each architecture", () => {
  const arm64 = "-rwxr-xr-x 0/0 100 2020-01-01 00:00 package/macos-helper/arm64/probefn-macos-helper";
  const x64 = arm64.replace("arm64", "x64");
  assert.doesNotThrow(() => assertNativeArchive(`${arm64}\n${x64}\n`));
  for (const line of [arm64, x64]) assert.throws(() => assertNativeArchive(line), /Expected one archive entry/);
  assert.throws(() => assertNativeArchive(`${arm64}\n${x64}\n${x64}\n`), /Expected one archive entry/);
  assert.throws(() => assertNativeArchive(`${arm64}\n${x64.replace("-rwxr-xr-x", "-rw-r--r--")}`), /mode 0755/);
});

test("Probe publishes the same archive that passed the native check", async () => {
  const { jobs } = load(await read(".github/workflows/publish-tag.yml"));
  assert.equal(jobs.build.needs, "probe-native");
  const step = (name) => jobs.build.steps.findIndex((item) => item.name === name);
  const stages = ["Stage native Probe helpers", "Pack package", "Verify clean external install", "Hand the package to the publish job"];
  const steps = stages.map(step);
  assert(steps.every((index, i) => index >= 0 && (i === 0 || index > steps[i - 1])));
  const archive = "${{ steps.pack.outputs.tarball }}";
  const verify = jobs.build.steps[steps[2]].run;
  assert.match(verify, /verify-devroll-consumer\.mjs" --release\s*\\\n\s*[^\n]+ "\$\{\{ steps\.pack\.outputs\.tarball \}\}"/);
  const upload = jobs.build.steps[steps[3]];
  assert.match(upload.uses, /^actions\/upload-artifact@/);
  assert.equal(upload.with.path, archive);
  assert.equal(jobs.publish.needs, "build");
  // Without its own condition, every tag that skips probe-native would build and never publish.
  assert.equal(jobs.publish.if, "${{ !cancelled() && needs.build.result == 'success' }}");
  const publishSteps = jobs.publish.steps;
  const download = publishSteps.find((item) => item.uses?.startsWith("actions/download-artifact@"));
  const publish = publishSteps.find((item) => item.run?.includes("npm publish "));
  assert(download && publish && publishSteps.indexOf(download) < publishSteps.indexOf(publish));
  assert(upload.with.name);
  assert.equal(download.with.name, upload.with.name);
  const destination = download.with.path.replace("${{ runner.temp }}", "${RUNNER_TEMP}");
  const commands = publish.run.split("\n").map((line) => line.trim());
  assert(commands.includes(`mapfile -t tarballs < <(find "${destination}" -maxdepth 1 -type f -name '*.tgz')`));
  assert.deepEqual(commands.filter((line) => line.startsWith("npm publish ")), [
    'npm publish "${tarballs[0]}" --access public --tag "${NPM_TAG}"',
  ]);
});

test("Probe tag installs Chromium before running the package tests", async () => {
  const { jobs } = load(await read(".github/workflows/publish-tag.yml"));
  const steps = jobs.build.steps;
  const install = steps.findIndex((step) => step.name === "Install Chromium for the Probe tests");
  const tests = steps.findIndex((step) => step.name === "Test package");
  assert(install >= 0 && install < tests);
  assert.equal(steps[install].if, "steps.resolve.outputs.pkg_name == '@devroll/probe'");
  assert.equal(steps[install].run, "pnpm --filter @devroll/probe exec playwright install --with-deps chromium");
});
