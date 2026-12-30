import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export function assertDiffpanelStorageOwner(home: string): string {
  home = resolve(join(home, "."));
  if (process.platform === "win32") return home;
  for (const path of [home, join(home, "blobs"), join(home, "runs"), join(home, "exports"), ...[join(home, "assets")].filter(existsSync)]) {
    try {
      const folder = statSync(path, { throwIfNoEntry: false });
      if (folder?.isDirectory()) assertDiffpanelFolderOwner(path, folder.uid);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOTDIR") throw error;
    }
  }
  return home;
}

export function assertDiffpanelFolderOwner(path: string, uid: number): void {
  if (uid !== process.geteuid?.()) {
    throw new Error(`${path} belongs to another account. Set DIFFPANEL_HOME to a folder you own.`);
  }
}

export function defaultDiffpanelHome(
  environment = process.env,
  platform = process.platform,
  homeDirectory = homedir(),
): string {
  if (environment.DIFFPANEL_HOME) return environment.DIFFPANEL_HOME;
  if (environment.CONDUCTOR_HOME) return environment.CONDUCTOR_HOME;

  const current = platform === "darwin"
    ? join(homeDirectory, "Library", "Application Support", "Diffpanel")
    : platform === "win32"
      ? join(environment.APPDATA ?? join(homeDirectory, "AppData", "Roaming"), "Diffpanel")
      : join(environment.XDG_DATA_HOME ?? join(homeDirectory, ".local", "share"), "diffpanel");
  const legacy = platform === "darwin"
    ? join(homeDirectory, "Library", "Application Support", "Conductor")
    : platform === "win32"
      ? join(environment.APPDATA ?? join(homeDirectory, "AppData", "Roaming"), "Conductor")
      : join(environment.XDG_DATA_HOME ?? join(homeDirectory, ".local", "share"), "conductor");

  return !existsSync(current) && existsSync(legacy) ? legacy : current;
}
