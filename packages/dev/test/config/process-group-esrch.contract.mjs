import { test } from "node:test";

import { processGroupStatus } from "../../src/config/process-identity.js";
import { registerProcessGroupCases } from "./process-group-esrch.cases.mjs";

registerProcessGroupCases(test, processGroupStatus);
