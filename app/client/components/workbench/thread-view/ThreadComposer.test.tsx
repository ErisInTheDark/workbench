/*
 * No production exports. Protect settle/snooze/stop availability; Enter shortcuts live in thread-composer-controls.test.ts.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { getThreadComposerStopControlState } from "./thread-composer-controls";

test("snoozed questionnaires offer stop or dismissal instead of snoozing again", () => {
  for (const isActiveThread of [true, false]) {
    const state = getThreadComposerStopControlState({
      hasPendingUserInputRequest: true,
      isActiveThread,
      isCommentMode: false,
      isStopping: false,
      canSnooze: true,
      snoozed: true,
    });
    assert.equal(state.action, "stop");
    assert.equal(state.disabled, false);
  }
});

test("unsnoozed saved questionnaires can be snoozed without a live turn", () => {
  assert.deepEqual(getThreadComposerStopControlState({
    hasPendingUserInputRequest: true,
    isActiveThread: false,
    isCommentMode: false,
    isStopping: false,
    canSnooze: true,
    snoozed: false,
  }), { action: "snooze", actions: ["snooze", "stop"], disabled: false, visible: true });
});

test("qualifying shift intent swaps questionnaire snooze for stop", () => {
  assert.deepEqual(getThreadComposerStopControlState({
    hasPendingUserInputRequest: true,
    isActiveThread: true,
    isCommentMode: false,
    isStopping: false,
    canSnooze: true,
    shiftKey: true,
    snoozed: false,
  }), { action: "stop", actions: ["snooze", "stop"], disabled: false, visible: true });
});

test("ordinary working and idle composers offer snooze without a questionnaire", () => {
  for (const isActiveThread of [true, false]) {
    assert.deepEqual(getThreadComposerStopControlState({
      hasPendingUserInputRequest: false,
      isActiveThread,
      isCommentMode: false,
      isStopping: false,
      canSnooze: true,
    }), { action: "snooze", actions: isActiveThread ? ["snooze", "stop"] : ["snooze"], disabled: false, visible: true });
  }
});

test("without Shift, a working turn whose button snoozes still offers stopping it from the control's menu", () => {
  const working = { hasPendingUserInputRequest: false, isActiveThread: true, isCommentMode: false, isStopping: false, canSnooze: true };
  const state = getThreadComposerStopControlState(working);
  assert.equal(state.action, "snooze");
  assert.ok(state.actions.includes("stop"));
  assert.deepEqual(getThreadComposerStopControlState({ ...working, isActiveThread: false, canSettle: true }).actions, ["settle", "snooze"]);
});

test("idle composers without questionnaires do not show stop", () => {
  assert.deepEqual(getThreadComposerStopControlState({
    hasPendingUserInputRequest: false,
    isActiveThread: false,
    isCommentMode: false,
    isStopping: false,
  }), { action: "stop", actions: [], disabled: true, visible: false });
});

test("completed composers prefer settlement and shift selects available snooze", () => {
  const completed = {
    hasPendingUserInputRequest: false, isActiveThread: false, isCommentMode: false,
    isStopping: false, canSettle: true, canSnooze: true, shiftKey: false,
  };
  assert.deepEqual(getThreadComposerStopControlState(completed),
    { action: "settle", actions: ["settle", "snooze"], disabled: false, visible: true });
  assert.deepEqual(getThreadComposerStopControlState({ ...completed, shiftKey: true }),
    { action: "snooze", actions: ["settle", "snooze"], disabled: false, visible: true });
  for (const unavailable of [{ canSnooze: false }, { snoozed: true }]) {
    assert.equal(getThreadComposerStopControlState({ ...completed, ...unavailable, shiftKey: true }).action, "settle");
  }
  assert.equal(getThreadComposerStopControlState({ ...completed, canSettle: false }).action, "snooze");
  assert.equal(getThreadComposerStopControlState({ ...completed, canSettle: false, canSnooze: false }).visible, false);
  assert.equal(getThreadComposerStopControlState({ ...completed, isStopping: true }).disabled, true);
  assert.equal(getThreadComposerStopControlState({ ...completed, isCommentMode: true }).visible, false);
});

test("idle snooze never becomes stop through shift and unavailable snooze stays hidden", () => {
  const idle = { hasPendingUserInputRequest: false, isActiveThread: false, isCommentMode: false, isStopping: false, shiftKey: true };
  assert.deepEqual(getThreadComposerStopControlState({ ...idle, canSnooze: true }),
    { action: "snooze", actions: ["snooze"], disabled: false, visible: true });
  for (const unavailable of [{ canSnooze: false }, { canSnooze: true, snoozed: true }]) {
    assert.equal(getThreadComposerStopControlState({ ...idle, ...unavailable }).visible, false);
  }
  assert.equal(getThreadComposerStopControlState({
    ...idle, isActiveThread: true, shiftKey: false, canSnooze: true, isApprovalBlocked: true,
  }).action, "stop");
});
