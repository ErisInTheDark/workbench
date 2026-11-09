/* No production exports. Protects typecheck output staying readable without losing what locates and explains each error. */
import assert from "node:assert/strict";
import test from "node:test";
import { boundTypecheckOutput } from "./typecheck.mjs";

const essay = `Type '{ ${"field: string; ".repeat(200)}}'`;

test("a pretty diagnostic keeps its header, chain ends, code frame and related location while essays are trimmed", () => {
  const output = [
    `shared/a.ts:10:5 - error TS2322: ${essay} is not assignable to type 'Row'.`,
    `  ${essay} is not assignable to type 'Row'.`,
    `    Types of property 'gitArc' are incompatible.`,
    `      ${essay} is missing the following properties.`,
    `        Type 'Arc' is not assignable to type 'LeanArc'.`,
    `          Property 'claimCount' is missing in type 'Arc' but required in type 'LeanArc'.`,
    "",
    "\x1b[7m10\x1b[0m   const row: Row = entry;",
    "\x1b[7m  \x1b[0m     ~~~",
    "",
    "  shared/b.ts:4:3 - 'claimCount' is declared here.",
    "",
  ].join("\n");
  const bounded = boundTypecheckOutput(output);
  const lines = bounded.split("\n");
  assert.ok(lines.every(line => line.length < 400), "no line carries a whole inferred type");
  assert.match(lines[0]!, /^shared\/a\.ts:10:5 - error TS2322: Type '\{ field/u);
  assert.match(lines[0]!, /is not assignable to type 'Row'\.$/u, "the end of a cut line survives");
  assert.match(bounded, /… 1 more elaboration line/u);
  assert.match(bounded, /Property 'claimCount' is missing in type 'Arc' but required in type 'LeanArc'\./u);
  assert.match(bounded, /const row: Row = entry;/u);
  assert.match(bounded, /shared\/b\.ts:4:3 - 'claimCount' is declared here\./u);
});

test("plain-format diagnostics bound the same way and each keeps its location", () => {
  const lines = boundTypecheckOutput([
    `shared/a.ts(10,5): error TS2322: ${essay}.`,
    "shared/b.ts(3,1): error TS2305: Module has no exported member 'gone'.",
  ].join("\n")).split("\n");
  assert.match(lines[0]!, /^shared\/a\.ts\(10,5\): error TS2322: /u);
  assert.equal(lines[1], "shared/b.ts(3,1): error TS2305: Module has no exported member 'gone'.");
});
