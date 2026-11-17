/* No exports. Protect keyed observation deltas: exact round trips, minimal size, validation and log-safe summaries. */
import assert from "node:assert/strict";
import test from "node:test";
import { z } from "workbench-shared/schema";
import {
  applyObservationDelta, describeObservationDelta, diffObservationValue, observationDeltaSubjects, observationShape, observationWire,
  type HeldObservation, type ObservationConformance, type ObservationDelta, type ObservationShape,
} from "./observation-patch";

const Row = z.object({ id: z.string(), title: z.string(), activityAt: z.number(), tags: z.array(z.string()).optional() }).strict();
type Row = z.infer<typeof Row>;
const Project = z.object({ projectId: z.string(), phase: z.string(), rows: z.array(Row) }).strict();
const Value = z.object({
  phase: z.string(), projects: z.array(Project), summaries: z.record(z.string(), z.object({ count: z.number() }).strict()),
}).strict();
type Value = z.infer<typeof Value>;
const shape: ObservationShape = {
  schema: Value,
  fields: {
    projects: observationShape.keyed((project: z.infer<typeof Project>) => project.projectId, Project, {
      schema: Project, fields: { rows: observationShape.keyed((row: Row) => row.id, Row) },
    }),
    summaries: observationShape.record(z.object({ count: z.number() }).strict()),
  },
};
const rows = (count: number) => Array.from({ length: count }, (_, index): Row => ({
  id: `codex:${String(index).padStart(8, "0")}-thread`, title: `Thread ${index} with a long enough title`, activityAt: index,
}));
const value = (projectRows: Row[]): Value => ({
  phase: "current", projects: [{ projectId: "p1", phase: "current", rows: projectRows }], summaries: { p1: { count: 1 } },
});

const held = <View extends object>(view: View): HeldObservation<View> => ({ wire: observationWire(view), view });
/** A receiver following a sender's deltas from the value it last read. */
const follow = <View extends object>(view: View, delta: ObservationDelta, followed: ObservationShape) =>
  applyObservationDelta(held(view), delta, followed).view;
const conforming = () => {
  const report: ObservationConformance = { repairedPaths: [], discardedPaths: [] };
  return { report, onConform: (next: ObservationConformance) => {
    report.repairedPaths.push(...next.repairedPaths);
    report.discardedPaths.push(...next.discardedPaths);
  } };
};

test("applying a delta reproduces the next value across adds, removals, reorders, nested and record changes", () => {
  const before = value(rows(6));
  const [a, b, c, d, e, f] = before.projects[0]!.rows as [Row, Row, Row, Row, Row, Row];
  const after: Value = {
    phase: "stale",
    projects: [
      { projectId: "p2", phase: "pending", rows: [] },
      { projectId: "p1", phase: "current", rows: [f, { ...c, title: "renamed", tags: ["x"] }, a, { id: "new", title: "n", activityAt: 9 }, e] },
    ],
    summaries: { p2: { count: 0 } },
  };
  void b; void d;
  const delta = diffObservationValue(before, after, shape);
  assert.ok(delta);
  assert.deepEqual(follow(before, delta, shape), after);
  assert.equal(diffObservationValue(after, structuredClone(after), shape), null);
});

test("one changed field in a 1,000-row collection costs one small field update", () => {
  const before = value(rows(1_000));
  const changed = before.projects[0]!.rows.map((row, index) => index === 500 ? { ...row, activityAt: 9_999 } : row);
  const after: Value = { ...before, projects: [{ ...before.projects[0]!, rows: changed }] };
  const delta = diffObservationValue(before, after, shape)!;
  assert.ok(JSON.stringify(delta).length < 200, JSON.stringify(delta));
  assert.deepEqual(follow(before, delta, shape), after);
  // Reordering one row to the front is one move, not a resend of the order.
  const reordered: Value = { ...before, projects: [{ ...before.projects[0]!, rows: [changed[500]!, ...changed.filter((_, index) => index !== 500)] }] };
  const moved = diffObservationValue(before, reordered, shape)!;
  assert.ok(JSON.stringify(moved).length < 300, JSON.stringify(moved));
  assert.deepEqual(follow(before, moved, shape), reordered);
});

test("a bookkeeping counter alone produces no delta but rides along with a real change", () => {
  const Counted = z.object({ revision: z.number(), title: z.string() }).strict();
  const countedShape: ObservationShape = { schema: Counted, incidental: ["revision"] };
  assert.equal(diffObservationValue({ revision: 1, title: "a" }, { revision: 2, title: "a" }, countedShape), null);
  const delta = diffObservationValue({ revision: 1, title: "a" }, { revision: 3, title: "b" }, countedShape)!;
  assert.deepEqual(follow({ revision: 1, title: "a" }, delta, countedShape), { revision: 3, title: "b" });
});

test("objects validated as a whole apply keyed changes and keep their last reading when the result is unreadable", () => {
  const Catalogue = z.object({ data: z.array(z.object({ id: z.string(), name: z.string() }).strict()), rootPath: z.string() })
    .strict().transform(value => value);
  const shape: ObservationShape = { fields: { catalogue: observationShape.object({
    validate: Catalogue, fields: { data: observationShape.keyed((item: { id: string }) => item.id, z.object({ id: z.string(), name: z.string() }).strict()) },
  }) } };
  const before = { catalogue: { data: [{ id: "a", name: "A" }, { id: "b", name: "B" }], rootPath: "/" } };
  const after = { catalogue: { data: [{ id: "a", name: "A" }, { id: "b", name: "renamed" }], rootPath: "/" } };
  const delta = diffObservationValue(before, after, shape)!;
  assert.ok(JSON.stringify(delta).length < 120);
  assert.deepEqual(follow(before, delta, shape), after);
  const { report, onConform } = conforming();
  const drifted = applyObservationDelta(held(before), { objects: { catalogue: { set: { rootPath: 7 } } } }, shape, onConform);
  assert.equal(drifted.view.catalogue, before.catalogue);
  assert.deepEqual(drifted.wire.catalogue, { ...before.catalogue, rootPath: 7 });
  assert.ok(report.discardedPaths.length);
});

test("data this reader cannot read stays in the wire value and out of the view, and a later valid change reads it again", () => {
  const before = value(rows(2));
  const { report, onConform } = conforming();
  const surprised = applyObservationDelta(held(before), { set: { surprise: 1 } }, shape, onConform);
  assert.deepEqual(surprised.view, before);
  assert.equal(surprised.wire.surprise, 1);
  assert.ok(report.repairedPaths.some(path => path.at(-1) === "value.surprise"));
  const unreadable = applyObservationDelta(held(before), { collections: { projects: { update: [{ key: "p1", delta: {
    collections: { rows: { add: [{ key: "x", item: { id: "x", title: 3, activityAt: 1 } }] } },
  } }] } } }, shape, onConform);
  assert.deepEqual(unreadable.view.projects[0]?.rows.map(row => row.id), before.projects[0]?.rows.map(row => row.id));
  assert.ok(report.discardedPaths.length);
  const fixed = applyObservationDelta(unreadable, { collections: { projects: { update: [{ key: "p1", delta: {
    collections: { rows: { update: [{ key: "x", delta: { set: { title: "readable" } } }] } },
  } }] } } }, shape);
  assert.deepEqual(fixed.view.projects[0]?.rows.at(-1), { id: "x", title: "readable", activityAt: 1 });
  assert.throws(() => applyObservationDelta(held(before), { collections: { projects: { remove: ["missing"] } } }, shape), /missing/);
  assert.throws(() => applyObservationDelta(held(before), { objects: { phase: { set: { nested: 1 } } } }, shape), /missing object/);
});

test("delta item drift is repaired and discarded data is reported, never thrown", () => {
  const before = value([]);
  const { report, onConform } = conforming();
  const delta = { collections: { projects: { update: [{ key: "p1", delta: {
    collections: { rows: { add: [{ key: "a", item: { id: "a", title: "kept", activityAt: 1, future: true } }] } },
  } }] } } };
  const after = applyObservationDelta(held(before), delta, shape, onConform).view;
  assert.deepEqual(after.projects[0]?.rows, [{ id: "a", title: "kept", activityAt: 1 }]);
  assert.ok(report.repairedPaths.some(path => path.at(-1) === "future"));
  const tags = ["valid", 4];
  const lossy = applyObservationDelta(held(before), { collections: { projects: { update: [{ key: "p1", delta: {
    set: { rows: [{ id: "a", title: "kept", activityAt: 1, tags }] },
  } }] } } }, shape, onConform);
  assert.ok(report.discardedPaths.length);
  assert.ok(!JSON.stringify(lossy.view).includes("4"), "the unreadable tag never reaches the view");
  assert.deepEqual(before.projects[0]?.rows, []);
});

test("an item update re-reads retained fields only when the update touches them", () => {
  let heavyReads = 0;
  const Heavy = z.object({ paths: z.array(z.string()) }).strict().refine(() => { heavyReads += 1; return true; });
  const Item = z.object({ id: z.string(), title: z.string(), heavy: Heavy.optional() }).strict();
  const retainedShape: ObservationShape = { fields: {
    items: observationShape.keyed((item: { id: string }) => item.id, Item, { retained: ["heavy"] }),
  } };
  const before = { items: [{ id: "a", title: "a", heavy: { paths: ["x.ts"] } }] };
  heavyReads = 0;
  const renamed = applyObservationDelta(held(before), { collections: { items: { update: [{ key: "a", delta: { set: { title: "b" } } }] } } },
    retainedShape);
  assert.equal(heavyReads, 0, "an untouched retained field is not conformed again");
  assert.equal(renamed.view.items[0]?.heavy, before.items[0]!.heavy);
  assert.equal(renamed.view.items[0]?.title, "b");
  const { report, onConform } = conforming();
  const broken = applyObservationDelta(renamed, { collections: { items: { update: [{ key: "a", delta: {
    objects: { heavy: { set: { paths: [4] } } },
  } }] } } }, retainedShape, onConform);
  assert.ok(report.discardedPaths.length, "a touched retained field is conformed again");
  assert.ok(!JSON.stringify(broken.view).includes("4"));
});

test("summaries name collections, keys and changed fields without values", () => {
  const before = value(rows(3));
  const after: Value = { ...before, projects: [{ ...before.projects[0]!,
    rows: before.projects[0]!.rows.map((row, index) => index === 1 ? { ...row, title: "secret title", activityAt: 5 } : row) }] };
  const line = describeObservationDelta(diffObservationValue(before, after, shape)!);
  assert.match(line, /projects \+0 ~1 -0/);
  assert.match(line, /rows \+0 ~1 -0/);
  assert.match(line, /00000001/);
  assert.match(line, /title,activityAt/);
  assert.doesNotMatch(line, /secret/);
});

test("subjects name the deepest thread a delta touches, with the fields changed around it", () => {
  const project = "da2703a3-9145-47d7-a10a-21105e7a3db7";
  const thread = "claude:c6c7f1bd-961b-4832-9d6e-0cbbb147f59d";
  // A summary change: project counts plus one unsettled thread's status, and a git arc claim edit on the same thread.
  assert.deepEqual(observationDeltaSubjects({ collections: { projects: { update: [{ key: project, delta: {
    set: { counts: 1, revision: 2 },
    collections: { unsettledThreads: { update: [{ key: thread, delta: { set: { status: "working" }, unset: ["waitingFor"],
      objects: { gitArc: { collections: { claimedPaths: { remove: ["a.ts"] } } } } } }] } },
  } }] } } }), { subjects: ["c6c7f1bd"], fields: ["counts", "status", "-waitingFor", "gitArc"] });
  assert.deepEqual(observationDeltaSubjects({ set: { phase: "current" }, objects: { snapshot: { set: { tree: [] } } } }),
    { subjects: [], fields: ["phase", "tree"] }, "a delta about no thread has no subject");
  assert.deepEqual(observationDeltaSubjects({ collections: { pendingProjectIds: { remove: [project] } } }),
    { subjects: ["da2703a3"], fields: ["removed"] });
  assert.deepEqual(observationDeltaSubjects({ objects: { data: { collections: { rows: { update: [{
    key: `ad0de42c-aae0-482e-b423-a704ee9d6824/${project}/${thread}`, delta: { objects: { entry: { set: { activityAt: 1 } } } },
  }] } } } } }), { subjects: ["c6c7f1bd"], fields: ["activityAt"] }, "a composite row key names its thread, not its daemon");
});

test("record arrivals, replacements and removals identify subjects without reading payload values", () => {
  const id = "c6c7f1bd-961b-4832-9d6e-0cbbb147f59d";
  const secret = "5f6e4475-1234-4000-8000-000000000000";
  const item = z.object({ title: z.string() }).nullable();
  for (const field of ["summaries", "data"]) {
    const shape: ObservationShape = { fields: { [field]: observationShape.record(item) } };
    const empty = { [field]: {} };
    const present = { [field]: { [id]: { title: secret } } };
    const absent = { [field]: { [id]: null } };
    for (const [before, after] of [[empty, present], [present, absent], [absent, present]]) {
      const delta = diffObservationValue(before!, after!, shape)!;
      assert.deepEqual(observationDeltaSubjects(delta), { subjects: ["c6c7f1bd"], fields: ["set"] });
    }
    assert.deepEqual(observationDeltaSubjects(diffObservationValue(present, empty, shape)!),
      { subjects: ["c6c7f1bd"], fields: ["removed"] });
  }
});
