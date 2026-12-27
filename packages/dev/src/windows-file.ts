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

const cliFnVersion = "0.13.2";
let openNative: OpenWindowsFile | undefined;

export async function prepareWindowsFile(): Promise<void> {
  if (process.platform !== "win32" || openNative) return;
  try {
    const entry = new URL(import.meta.resolve("@clifn/core"));
    const manifest = JSON.parse(await readFile(new URL("../package.json", entry), "utf8")) as {
      name?: string;
      version?: string;
    };
    const helper = new URL("./windows-file.mjs", entry);
    if (entry.protocol !== "file:" || !entry.pathname.endsWith("/dist/index.js")
      || manifest.name !== "@clifn/core" || manifest.version !== cliFnVersion
      || !(await lstat(helper)).isFile()) {
      throw new Error("Unexpected CliFn package layout.");
    }
    const module = await import(helper.href) as { openWindowsFile?: OpenWindowsFile };
    if (typeof module.openWindowsFile !== "function") throw new Error("Missing Windows file opener.");
    openNative = module.openWindowsFile;
  } catch (cause) {
    throw new Error("Dev requires the Windows file helper from @clifn/core@0.13.2. Reinstall @devroll/cli and its dependencies.", { cause });
  }
}

export const openWindowsFile: OpenWindowsFile = (path, mode) => {
  if (!openNative) throw new Error("The Windows file helper has not been initialized.");
  return openNative(path, mode);
};
