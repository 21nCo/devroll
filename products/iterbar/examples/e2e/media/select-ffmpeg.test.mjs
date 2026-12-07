import { chmod, mkdir, mkdtemp, readdir, readFile, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";
import { selectFfmpeg } from "./select-ffmpeg.mjs";

const posix = { skip: !["darwin", "linux"].includes(process.platform) };
const vp9 = 'echo "Encoder libvpx-vp9 [libvpx VP9]:"';
const noVp9 = `echo "Codec 'libvpx-vp9' is not recognized by FFmpeg."`;

async function fakeFfmpeg(directory, body) {
  await mkdir(directory, { recursive: true });
  const binary = join(directory, "ffmpeg");
  await writeFile(binary, `#!/bin/sh\n${body}\n`);
  await chmod(binary, 0o755);
  return binary;
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "iterbar-select-ffmpeg-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const preinstalled = join(root, "preinstalled");
  const installedDir = join(root, "installed");
  const marker = join(root, "install-ran");
  // The install command writes the binary it would install, then a marker.
  const install = (body) => `mkdir -p '${installedDir}' && printf '#!/bin/sh\\n%s\\n' '${body.replaceAll("'", "'\\''")}' > '${installedDir}/ffmpeg' && chmod 755 '${installedDir}/ffmpeg' && touch '${marker}'`;
  const installRan = () => stat(marker).then(() => true, () => false);
  return { root, preinstalled, installed: join(installedDir, "ffmpeg"), linkDir: join(root, "link"), install, installRan };
}

async function assertLinked(linkDir, installed) {
  assert.deepEqual(await readdir(linkDir), ["ffmpeg"]);
  assert.equal(await readlink(join(linkDir, "ffmpeg")), installed);
}

test("keeps the FFmpeg on PATH when it encodes VP9, adding nothing to PATH", posix, async (t) => {
  const { preinstalled, installed, linkDir, install, installRan } = await fixture(t);
  await fakeFfmpeg(preinstalled, vp9);
  assert.equal(await selectFfmpeg(installed, install(vp9), linkDir, { path: preinstalled }), undefined);
  assert.equal(await installRan(), false);
});

test("installs FFmpeg when the one on PATH lacks libvpx-vp9, and links only it", posix, async (t) => {
  const { preinstalled, installed, linkDir, install, installRan } = await fixture(t);
  await fakeFfmpeg(preinstalled, noVp9);
  assert.equal(await selectFfmpeg(installed, install(vp9), linkDir, { path: preinstalled }), linkDir);
  assert.equal(await installRan(), true);
  await assertLinked(linkDir, installed);
});

test("installs FFmpeg when none is on PATH", posix, async (t) => {
  const { preinstalled, installed, linkDir, install } = await fixture(t);
  assert.equal(await selectFfmpeg(installed, install(vp9), linkDir, { path: preinstalled }), linkDir);
  await assertLinked(linkDir, installed);
});

test("finds FFmpeg through a relative PATH entry and skips a directory named ffmpeg", posix, async (t) => {
  const { root, installed, linkDir, install, installRan } = await fixture(t);
  await mkdir(join(root, "formula", "ffmpeg"), { recursive: true });
  await fakeFfmpeg(join(root, "bin"), vp9);
  const cwd = process.cwd();
  t.after(() => process.chdir(cwd));
  process.chdir(root);
  const path = [join(root, "formula"), "bin"].join(delimiter);
  assert.equal(await selectFfmpeg(installed, install(vp9), linkDir, { path }), undefined);
  assert.equal(await installRan(), false);
});

test("follows a symlink before '..' in a PATH entry, as command lookup does", posix, async (t) => {
  const { root, installed, linkDir, install, installRan } = await fixture(t);
  // real/a/b holds the only VP9 FFmpeg in reach of "alias/../b": alias is a
  // link to real/a, so the shell reaches real/b, not root/b.
  await fakeFfmpeg(join(root, "real", "b"), vp9);
  await mkdir(join(root, "real", "a"), { recursive: true });
  await symlink(join(root, "real", "a"), join(root, "alias"));
  await fakeFfmpeg(join(root, "b"), noVp9);
  const path = join(root, "alias") + "/../b";
  assert.equal(await selectFfmpeg(installed, install(vp9), linkDir, { path }), undefined);
  assert.equal(await installRan(), false);
});

test("fails when the installed FFmpeg also lacks libvpx-vp9", posix, async (t) => {
  const { preinstalled, installed, linkDir, install } = await fixture(t);
  await fakeFfmpeg(preinstalled, noVp9);
  await assert.rejects(selectFfmpeg(installed, install(noVp9), linkDir, { path: preinstalled }), /does not provide libvpx-vp9/);
});

test("fails when the install command fails", posix, async (t) => {
  const { preinstalled, installed, linkDir } = await fixture(t);
  await assert.rejects(selectFfmpeg(installed, "exit 3", linkDir, { path: preinstalled }), /install command exited with 3/);
});

test("an abort stops the install command and everything it started", posix, async (t) => {
  const { root, preinstalled, installed, linkDir } = await fixture(t);
  const pidFile = join(root, "sleep.pid");
  const controller = new AbortController();
  const install = `sleep 30 & echo $! > '${pidFile}'; wait`;
  const selecting = selectFfmpeg(installed, install, linkDir, { path: preinstalled, signal: controller.signal });
  let pid;
  for (let attempt = 0; !pid && attempt < 100; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    pid = Number(await readFile(pidFile, "utf8").catch(() => "")) || undefined;
  }
  assert.ok(pid, "the install command started");
  controller.abort(new Error("stopped by the test"));
  await assert.rejects(selecting, /stopped by the test/);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("replaces an existing link", posix, async (t) => {
  const { preinstalled, installed, linkDir, install } = await fixture(t);
  await selectFfmpeg(installed, install(vp9), linkDir, { path: preinstalled });
  assert.equal(await selectFfmpeg(installed, install(vp9), linkDir, { path: preinstalled }), linkDir);
  await assertLinked(linkDir, installed);
});

test("rejects relative paths or a missing install command", async () => {
  await assert.rejects(selectFfmpeg("ffmpeg", "true", "/tmp/link"), /Usage/);
  await assert.rejects(selectFfmpeg("/usr/bin/ffmpeg", "", "/tmp/link"), /Usage/);
  await assert.rejects(selectFfmpeg("/usr/bin/ffmpeg", "true", "link"), /Usage/);
});
