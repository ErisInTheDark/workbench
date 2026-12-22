/* Exports: none. Protect where a thread compacts: its window from model, selection and provider report, and the pressure below the edge. */
import assert from "node:assert/strict";
import test from "node:test";
import { readCompactionEdge, readCompactionPressure, readCompactionWindow } from "./thread-compaction-window.ts";

const models = [
  { id: "wide", aliases: ["wide-alias"], maxContextWindowTokens: 1_000_000, contextWindow: { defaultTokens: 500_000, maximumTokens: 1_000_000 } },
  { id: "fixed", maxContextWindowTokens: 272_000, contextWindow: null },
  { id: "unknown-max", maxContextWindowTokens: null, contextWindow: null },
];

test("the selected window is the force edge, with one notice and 10k warning marks below it", () => {
  const selected = { fullTokens: 1_000_000, selectedTokens: 400_000 };
  assert.deepEqual(readCompactionPressure(349_999, selected), { kind: "none" });
  assert.deepEqual(readCompactionPressure(350_000, selected), {
    kind: "notice", mark: 0, usedTokens: 350_000, leftTokens: 50_000, edgeTokens: 400_000,
  });
  assert.equal(readCompactionPressure(369_999, selected).kind, "notice");
  const marks = [370_000, 379_999, 380_000, 399_999].map(tokens => {
    const pressure = readCompactionPressure(tokens, selected);
    return pressure.kind === "warning" ? pressure.mark : null;
  });
  assert.deepEqual(marks, [1, 1, 2, 3]);
  assert.deepEqual(readCompactionPressure(400_000, selected), { kind: "force" });
});

test("notice and warning distances are a share of the edge held inside their bands", () => {
  const small = { fullTokens: 1_000_000, selectedTokens: 200_000 };
  assert.equal(readCompactionPressure(149_999, small).kind, "none");
  assert.equal(readCompactionPressure(150_000, small).kind, "notice");
  assert.equal(readCompactionPressure(170_000, small).kind, "warning");
  const largest = { fullTokens: 1_000_000, selectedTokens: null };
  assert.equal(readCompactionPressure(872_999, largest).kind, "none");
  assert.equal(readCompactionPressure(873_000, largest).kind, "notice");
  assert.equal(readCompactionPressure(921_499, largest).kind, "notice");
  assert.equal(readCompactionPressure(921_500, largest).kind, "warning");
});

test("the edge keeps 30k below the full window for the compaction itself", () => {
  const whole = { fullTokens: 1_000_000, selectedTokens: 1_000_000 };
  assert.equal(readCompactionEdge(whole), 970_000);
  assert.equal(readCompactionPressure(969_999, whole).kind, "warning");
  assert.deepEqual(readCompactionPressure(970_000, whole), { kind: "force" });
  assert.deepEqual(readCompactionPressure(98_000, { fullTokens: 128_000, selectedTokens: null }), { kind: "force" });
  assert.deepEqual(readCompactionPressure(500_000, { fullTokens: 0, selectedTokens: null }), { kind: "none" });
});

test("an unselected window compacts at the model's default; no maximum and no report means no window", () => {
  assert.deepEqual(readCompactionWindow(models, { model: "wide", contextWindowTokens: null }, null), { fullTokens: 1_000_000, selectedTokens: 500_000 });
  assert.deepEqual(readCompactionWindow(models, { model: "wide-alias", contextWindowTokens: 800_000 }, null), { fullTokens: 1_000_000, selectedTokens: 800_000 });
  assert.deepEqual(readCompactionWindow(models, { model: "fixed" }, null), { fullTokens: 272_000, selectedTokens: null });
  assert.equal(readCompactionWindow(models, { model: "unknown-max", contextWindowTokens: 400_000 }, null), null);
  assert.equal(readCompactionWindow(models, null, null), null);
});

test("the provider's reported window caps the full window, and alone stands in for an unknown model", () => {
  const capped = readCompactionWindow(models, { model: "wide", contextWindowTokens: 800_000 }, 475_000);
  assert.deepEqual(capped, { fullTokens: 475_000, selectedTokens: 800_000 });
  assert.equal(readCompactionEdge(capped!), 445_000);
  assert.deepEqual(readCompactionWindow(models, { model: "wide", contextWindowTokens: 400_000 }, 1_000_000), { fullTokens: 1_000_000, selectedTokens: 400_000 });
  assert.deepEqual(readCompactionWindow(models, { model: "missing", contextWindowTokens: 400_000 }, 475_000), { fullTokens: 475_000, selectedTokens: null },
    "a selection is only a window for a model whose bounds are known");
  assert.deepEqual(readCompactionWindow(models, { model: "unknown-max", contextWindowTokens: 400_000 }, 475_000), { fullTokens: 475_000, selectedTokens: 400_000 });
  assert.equal(readCompactionWindow(models, null, 0), null);
});
