/* No exports. Protect the Git version gate: vendor suffixes never confuse it and versions compare numerically. */
import assert from "node:assert/strict";
import { test } from "node:test";

import { GIT_MINIMUM_VERSION, GitVersion } from "./git-runtime";

test("reads the version from git's own output, including Git for Windows suffixes", () => {
  assert.equal(GitVersion.parse("git version 2.47.1.windows.1\n"), "2.47.1.windows.1");
  assert.equal(GitVersion.parse("git version 2.50.1"), "2.50.1");
  assert.equal(GitVersion.parse("fatal: not a git command"), null);
});

test("admits the minimum and newer, numerically, and refuses older or unreadable versions", () => {
  assert.equal(GitVersion.supported(GIT_MINIMUM_VERSION), true);
  for (const version of ["2.50.1.windows.1", "2.100.0", "3.0.0", "2.49.1"]) assert.equal(GitVersion.supported(version), true, version);
  for (const version of ["2.47.1.windows.1", "2.48.9", "1.99.99", "2.9.0", "nonsense"]) assert.equal(GitVersion.supported(version), false, version);
});
