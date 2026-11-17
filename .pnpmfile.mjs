/*
 * Exports:
 * - hooks: pnpm install hooks; readPackage refuses dependency specs that float (dist-tags, unpinned git) unless an override pins them.
 */
import { readFileSync } from "node:fs";

import { floatingDependencies, floatingDependencyError, overriddenPackages } from "./scripts/installation/dependency-pins.mjs";

const pinned = overriddenPackages(readFileSync(new URL("./pnpm-workspace.yaml", import.meta.url), "utf8"));

export const hooks = {
  readPackage(manifest) {
    const floating = floatingDependencies(manifest, pinned);
    if (floating.length) throw floatingDependencyError(manifest, floating);
    return manifest;
  },
};
