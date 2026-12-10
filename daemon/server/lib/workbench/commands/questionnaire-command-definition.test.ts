/*
 * No production exports. Tests protect the request_user_input input contract: uncapped options, written and reaction answers asked by
 * name rather than an empty list, repairable question identity, and strict rejection of unusable input.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { WorkbenchRequestUserInputSchema } from "./questionnaire-command-definition";

test("questionnaire input accepts more than three options", () => {
  const parsed = WorkbenchRequestUserInputSchema.parse({
    questions: [{
      id: "route",
      header: "route",
      question: "How should the agent proceed?",
      options: [
        { label: "approve", description: "" },
        { label: "revise", description: "" },
        { label: "more inspection", description: "" },
        { label: "another route", description: "" },
      ],
    }],
  });
  assert.deepEqual(parsed.questions[0]?.options, [
    { label: "approve", description: "" }, { label: "revise", description: "" },
    { label: "more inspection", description: "" }, { label: "another route", description: "" },
  ]);
});

test("written and reaction answers are asked by name; an empty list is refused with the way to ask for text", () => {
  for (const options of ["text", "reaction"] as const) {
    assert.equal(WorkbenchRequestUserInputSchema.parse({ questions: [{ question: "go?", options }] }).questions[0]?.options, options);
  }
  assert.throws(() => WorkbenchRequestUserInputSchema.parse({ questions: [{ question: "go?", options: [] }] }), /free text with \\"text\\"/u);
});

test("questionnaire input accepts missing question identity for repair", () => {
  const parsed = WorkbenchRequestUserInputSchema.parse({
    questions: [{ question: "How should the agent proceed?", options: "text" }],
  });
  assert.equal(parsed.questions[0]?.question, "How should the agent proceed?");
});

test("questionnaire input still rejects unusable or unknown fields", () => {
  assert.throws(() => WorkbenchRequestUserInputSchema.parse({ questions: [{ id: "a", header: "a", question: "  ", options: "text" }] }));
  assert.throws(() => WorkbenchRequestUserInputSchema.parse({ questions: [{ id: "a", header: "a", question: "go?", options: "text" }], summary: "nope" }));
  assert.throws(() => WorkbenchRequestUserInputSchema.parse({ questions: [] }));
});
