// Copies the designplane agent skill (products/designplane/skills/designplane) into this package's skills/ folder, so
// the packed package carries it and `designplane init` can install it without a Devroll checkout.
import { cp, rm } from "node:fs/promises";

const source = new URL("../../skills/designplane/", import.meta.url);
const target = new URL("../skills/designplane/", import.meta.url);
await rm(target, { recursive: true, force: true });
await cp(source, target, { recursive: true });
