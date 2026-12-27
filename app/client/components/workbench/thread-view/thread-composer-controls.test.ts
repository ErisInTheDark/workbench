/* Exports: none. Tests protect which Enter sends, holds, nudges or keeps editing in the composer and questionnaire answers, per confirm mode. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { getQuestionnaireEnterAction, getThreadComposerEnterAction } from "./thread-composer-controls";

const composer = { key: "Enter", shiftKey: false, ctrlKey: false, modifier: false, isComposing: false, isMobile: false };
const questionnaire = {
  key: "Enter", modified: false, modifier: false, lastAnswer: true, isComposing: false, isMobile: false, holdsToCompact: false, modifierConfirms: false,
};

test("enter shortcuts distinguish sending, alt-sending and inserting a newline", () => {
  assert.equal(getThreadComposerEnterAction(composer), "send");
  assert.equal(getThreadComposerEnterAction({ ...composer, ctrlKey: true }), "send");
  assert.equal(getThreadComposerEnterAction({ ...composer, shiftKey: true }), null);
  assert.equal(getThreadComposerEnterAction({ ...composer, shiftKey: true, ctrlKey: true }), "alt");
  for (const blocked of [{ isComposing: true }, { isMobile: true }, { key: "Escape" }]) {
    assert.equal(getThreadComposerEnterAction({ ...composer, ...blocked }), null);
    assert.equal(getThreadComposerEnterAction({ ...composer, ...blocked, shiftKey: true, ctrlKey: true }), null);
    assert.equal(getThreadComposerEnterAction({ ...composer, ...blocked, holdsToCompact: true, modifierConfirms: true }), null);
  }
});

test("a compact-first send holds Enter, or in modifier mode takes modifier+Enter and nudges a plain one", () => {
  const compacting = { ...composer, holdsToCompact: true };
  assert.equal(getThreadComposerEnterAction(compacting), "compactHold");
  assert.equal(getThreadComposerEnterAction({ ...compacting, ctrlKey: true, modifier: true }), "compactHold");
  assert.equal(getThreadComposerEnterAction({ ...compacting, modifierConfirms: true }), "nudge");
  assert.equal(getThreadComposerEnterAction({ ...compacting, ctrlKey: true, modifier: true, modifierConfirms: true }), "send");
});

test("newline and the compaction-skipping alt-send stay immediate in every mode", () => {
  for (const modifierConfirms of [false, true]) {
    const compacting = { ...composer, holdsToCompact: true, modifierConfirms };
    assert.equal(getThreadComposerEnterAction({ ...compacting, shiftKey: true }), null);
    assert.equal(getThreadComposerEnterAction({ ...compacting, shiftKey: true, ctrlKey: true, modifier: true }), "alt");
  }
  assert.equal(getThreadComposerEnterAction({ ...composer, modifierConfirms: true }), "send");
});

test("a compact-first questionnaire answer confirms like a compact-first send", () => {
  assert.equal(getQuestionnaireEnterAction(questionnaire), "submit");
  assert.equal(getQuestionnaireEnterAction({ ...questionnaire, holdsToCompact: true }), "compactHold");
  assert.equal(getQuestionnaireEnterAction({ ...questionnaire, holdsToCompact: true, modifierConfirms: true }), "nudge");
  assert.equal(getQuestionnaireEnterAction({ ...questionnaire, modifier: true, holdsToCompact: true, modifierConfirms: true }), "submit");
});

test("modifier+Enter submits the questionnaire from any answer, confirming a compact-first one like the composer", () => {
  for (const lastAnswer of [true, false]) {
    const answer = { ...questionnaire, lastAnswer, modifier: true };
    assert.equal(getQuestionnaireEnterAction(answer), "submit");
    assert.equal(getQuestionnaireEnterAction({ ...answer, holdsToCompact: true }), "compactHold");
    assert.equal(getQuestionnaireEnterAction({ ...answer, holdsToCompact: true, modifierConfirms: true }), "submit");
  }
});

test("plain Enter in an earlier answer keeps its newline, even when a compact-first answer would nudge", () => {
  const earlier = { ...questionnaire, lastAnswer: false };
  assert.equal(getQuestionnaireEnterAction(earlier), null);
  assert.equal(getQuestionnaireEnterAction({ ...earlier, holdsToCompact: true }), null);
  assert.equal(getQuestionnaireEnterAction({ ...earlier, holdsToCompact: true, modifierConfirms: true }), null);
});

test("other modified questionnaire Enters keep their editing meaning", () => {
  for (const blocked of [{ modified: true }, { isComposing: true }, { isMobile: true }, { key: "a" }]) {
    assert.equal(getQuestionnaireEnterAction({ ...questionnaire, ...blocked }), null);
    assert.equal(getQuestionnaireEnterAction({ ...questionnaire, ...blocked, modifier: true, holdsToCompact: true, modifierConfirms: true }), null);
  }
});
