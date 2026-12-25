/*
 * No production exports. Tests protect renamed events: listings show only the current name, and a former name resolves to its source
 * until its expiry date, then is unknown.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createTestEventEnvironment } from "./workbench-event-test-environment";
import WorkbenchEventSources from "./WorkbenchEventSources";

const DAY_MS = 86_400_000;

test("a former event name resolves until its expiry date and never lists", async () => {
  const fixture = createTestEventEnvironment();
  const sources = new WorkbenchEventSources(fixture.environment);
  const names = (await sources.port("project-a").list() ?? []).map(type => type.name);
  assert.ok(names.includes("feedback"));
  assert.ok(!names.includes("feedback.accumulated"));

  assert.deepEqual(sources.accept("feedback.accumulated", { threshold: 2 }, { threadId: "me" }), { threshold: 2, channel: "project" },
    "a subscription stored under the former name still resolves to the renamed source");
  fixture.advance(Date.parse("2027-01-25") - fixture.environment.now() + DAY_MS);
  assert.throws(() => sources.accept("feedback.accumulated", { threshold: 2 }, { threadId: "me" }), /no event named feedback\.accumulated/u);
  assert.deepEqual(sources.accept("feedback", { threshold: 2 }, { threadId: "me" }), { threshold: 2, channel: "project" });
});
