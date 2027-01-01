import { lstat, readFile } from "node:fs/promises";

export interface WindowsFile {
  readonly identity: string;
  isCurrent(): boolean;
  read(): Buffer;
  write(bytes: Buffer): void;
  truncate(): void;
  close(): void;
  rollback(): void;
}

type OpenWindowsFile = (
  path: string,
  mode: "identify" | "read" | "replace" | "create" | "append",
) => WindowsFile;

const CLIFN_VERSIONS = ["0.13.2", "0.15.0"];
let openNative: OpenWindowsFile | undefined;

export async function prepareWindowsFile(): Promise<void> {
  if (process.platform !== "win32" || openNative) return;
  try {
    const entry = new URL(import.meta.resolve("@clifn/core"));
    if (entry.protocol !== "file:" || !entry.pathname.endsWith("/dist/index.js") || !(await lstat(entry)).isFile()) {
      throw new Error("Unexpected CliFn ESM entry point.");
    }
    const manifest = JSON.parse(await readFile(new URL("../package.json", entry), "utf8")) as {
      name?: string;
      version?: string;
    };
    // Both supported distributions ship this sibling without a public subpath export.
    const helper = new URL("./windows-file.mjs", entry);
    if (manifest.name !== "@clifn/core" || !manifest.version || !CLIFN_VERSIONS.includes(manifest.version) || !(await lstat(helper)).isFile()) {
      throw new Error("Unexpected CliFn package layout.");
    }
    const module = await import(helper.href) as { openWindowsFile?: OpenWindowsFile };
    if (typeof module.openWindowsFile !== "function") throw new Error("Missing Windows file opener.");
    openNative = module.openWindowsFile;
  } catch (cause) {
    throw new Error(`Dev requires the Windows file helper from @clifn/core ${CLIFN_VERSIONS.join(" or ")}. Reinstall @devroll/cli and its dependencies.`, { cause });
  }
}

export const openWindowsFile: OpenWindowsFile = (path, mode) => {
  if (!openNative) throw new Error("The Windows file helper has not been initialized.");
  return openNative(path, mode);
};
