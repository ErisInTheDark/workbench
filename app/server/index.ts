/*
 * No exports. Load the app process through the same discoverable module graph as its reloadable nodes.
 */
import { createRequire } from "node:module";
// A no-op after the launcher; a directly spawned app still records its packages for reload dirt.
import "../../shared/process/loaded-packages.mjs";

const require = createRequire(import.meta.url);
require("tsx/cjs");
const { default: start } = require("./WorkbenchAppProcess.ts") as typeof import("./WorkbenchAppProcess.ts");
void start();
