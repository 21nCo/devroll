// Builds the standalone regression fixture under scripts/bare/dist.
import { chmod, readFile } from 'node:fs/promises';
import path from 'node:path';
import { build } from 'esbuild';

const packageDir = path.resolve(import.meta.dirname, '../..');
const output = path.join(import.meta.dirname, 'dist', 'bin.js');
const manifest = JSON.parse(await readFile(path.join(packageDir, 'package.json'), 'utf8'));

// Every other package an import names must be one of this package's own dependencies: the release installs only those,
// so an import that resolves here from another workspace's node_modules would build in the monorepo and fail at release.
const declared = new Set(Object.keys(manifest.dependencies));
const packageName = specifier => (specifier.startsWith('@') ? specifier.split('/').slice(0, 2) : specifier.split('/').slice(0, 1)).join('/');

const bundled = { name: 'probefn-workspaces', setup(b) {
  b.onResolve({ filter: /^[^./]/ }, args => {
    if (args.path.startsWith('node:') || args.kind === 'entry-point') return undefined;
    if (args.path.startsWith('/') || /^[A-Za-z]:/.test(args.path)) return undefined;
    if (!declared.has(packageName(args.path))) {
      return { errors: [{ text: `${args.path} is imported by ${args.importer} but ${packageName(args.path)} is not a dependency of @devroll/probe` }] };
    }
    return { path: args.path, external: true };
  });
} };

// The CLI and the MCP server run themselves when their file is the process entry point. In the bundle every module is
// the one entry file, so both checks would be true and run the commands a second time next to bin.ts; bin.ts is the
// one entry point, so those two checks are replaced with false.
const entryChecks = {
  'src/mcp-server/index.ts': /process\.argv\[1\] && process\.argv\[1\] === fileURLToPath\(import\.meta\.url\)/,
  'src/cli/index.ts': /process\.argv\[1\] !== undefined\s*&& path\.resolve\(process\.argv\[1\]\) === fileURLToPath\(import\.meta\.url\)/,
};
const withoutSelfRun = { name: 'probefn-no-self-run', setup(b) {
  for (const [file, check] of Object.entries(entryChecks)) {
    b.onLoad({ filter: new RegExp(`${file.replaceAll('/', '[\\\\/]')}$`) }, async args => {
      const source = await readFile(args.path, 'utf8');
      if (!check.test(source)) return { errors: [{ text: `${file}: the entry point check changed; update scripts/build.mjs` }] };
      return { contents: source.replace(check, 'false'), loader: 'ts' };
    });
  }
} };

await build({
  entryPoints: [path.join(packageDir, 'src/cli/bin.ts')],
  outfile: output,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  // The imports of everything this package declares as a dependency (and their subpaths) stay as imports.
  external: Object.keys(manifest.dependencies).flatMap(name => [name, `${name}/*`]),
  plugins: [bundled, withoutSelfRun],
  logLevel: 'warning',
});
await chmod(output, 0o755);
