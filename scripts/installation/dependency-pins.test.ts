/*
 * No production exports. Tests which dependency specs count as floating and which overrides pin them.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { floatingDependencies, overriddenPackages } from "./dependency-pins.mjs";

test("dist-tags and git specs without a commit float; ranges, wildcards and local protocols do not", () => {
  const manifest = {
    dependencies: {
      tagged: "latest",
      beta: "next",
      aliasTagged: "npm:other@latest",
      gitBranch: "git+https://example.com/a/b.git#main",
      shorthand: "owner/repo",
      gitCommit: "github:owner/repo#0123456789abcdef0123456789abcdef01234567",
      exact: "1.2.3",
      range: "^4.0.0 || >=5 <6",
      wildcard: "*",
      xRange: "x",
      alias: "npm:other@^2",
      workspace: "workspace:*",
      catalog: "catalog:",
      tarball: "https://example.com/a.tgz",
    },
    optionalDependencies: { optionalTag: "canary" },
  };
  assert.deepEqual(floatingDependencies(manifest, new Set()).map(({ name }) => name).sort(),
    ["aliasTagged", "beta", "gitBranch", "optionalTag", "shorthand", "tagged"]);
});

test("an override pins a floating spec only when it covers every version", () => {
  const pinned = overriddenPackages([
    "packages:",
    "  - app",
    "overrides:",
    "  react-doctor: 0.9.18",
    "  'react-scan>react-grab': 0.2.0",
    "  \"@scope/tool\": 1.0.0",
    "  esbuild@>=0.27.3 <0.28.1: '>=0.28.1'",
    "  \"@scope/ranged@<2\": 2.0.0",
    "",
    "patchedDependencies:",
    "  zod@4.3.6: patches/zod@4.3.6.patch",
  ].join("\n"));
  assert.deepEqual([...pinned].sort(), ["@scope/tool", "react-doctor", "react-grab"]);

  const manifest = { dependencies: { "react-doctor": "latest", "react-grab": "latest", esbuild: "latest" } };
  assert.deepEqual(floatingDependencies(manifest, pinned), [{ name: "esbuild", spec: "latest" }]);
});
