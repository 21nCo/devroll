import { createLauncher } from "@devroll/front-door-launcher";

const config = {
  cliPackage: "@devroll/cli",
  launchedEnv: "DEVROLL_LAUNCHER_VERSION",
  cwdEnv: "DEVROLL_LAUNCHER_CWD",
};

export const { run } = createLauncher({ ...config, cliBin: "devroll" });
export const { run: runDevfn } = createLauncher({ ...config, cliBin: "devfn" });
