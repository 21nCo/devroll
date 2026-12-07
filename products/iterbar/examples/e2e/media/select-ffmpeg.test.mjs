import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  return { preinstalled, installedDir, installed: join(installedDir, "ffmpeg"), install, installRan };
}

test("keeps the FFmpeg on PATH when it encodes VP9", posix, async (t) => {
  const { preinstalled, installed, install, installRan } = await fixture(t);
  await fakeFfmpeg(preinstalled, vp9);
  assert.equal(await selectFfmpeg(installed, install(vp9), { path: preinstalled }), preinstalled);
  assert.equal(await installRan(), false);
});

test("installs FFmpeg when the one on PATH lacks libvpx-vp9", posix, async (t) => {
  const { preinstalled, installedDir, installed, install, installRan } = await fixture(t);
  await fakeFfmpeg(preinstalled, noVp9);
  assert.equal(await selectFfmpeg(installed, install(vp9), { path: preinstalled }), installedDir);
  assert.equal(await installRan(), true);
});

test("installs FFmpeg when none is on PATH", posix, async (t) => {
  const { preinstalled, installedDir, installed, install } = await fixture(t);
  assert.equal(await selectFfmpeg(installed, install(vp9), { path: preinstalled }), installedDir);
});

test("fails when the installed FFmpeg also lacks libvpx-vp9", posix, async (t) => {
  const { preinstalled, installed, install } = await fixture(t);
  await fakeFfmpeg(preinstalled, noVp9);
  await assert.rejects(selectFfmpeg(installed, install(noVp9), { path: preinstalled }), /does not provide libvpx-vp9/);
});

test("fails when the install command fails", posix, async (t) => {
  const { preinstalled, installed } = await fixture(t);
  await assert.rejects(selectFfmpeg(installed, "exit 3", { path: preinstalled }), /install command exited with 3/);
});

test("rejects a relative installed path or a missing install command", async () => {
  await assert.rejects(selectFfmpeg("ffmpeg", "true"), /Usage/);
  await assert.rejects(selectFfmpeg("/usr/bin/ffmpeg", ""), /Usage/);
});
