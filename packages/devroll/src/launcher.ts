import { createLauncher } from "@devroll/front-door-launcher";

const cliPackage = "@devroll/cli";

export const { run } = createLauncher({ cliPackage, cliBin: "devroll" });
export const { run: runDevfn } = createLauncher({ cliPackage, cliBin: "devfn" });
