/*
 * Exports:
 * - runProviderSwitch: a thread whose selection names another provider moves there at its next message: the old provider writes
 *   the handoff in a hidden compaction turn, the message runs on a fresh session of the new provider that received it, and the
 *   compaction item records both applied profiles.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import path from "node:path";
import Database from "better-sqlite3";
import type { WorkbenchComposerProfileTargetSelection } from "../../shared/types";
import type IsolatedWorkbench from "./IsolatedWorkbench";
import type FakeThreadModelServer from "./FakeThreadModelServer";
import ProviderThreadJourney from "./ProviderThreadJourney";
import { fakeCompactionTurn, fakeCompletedTurn } from "./provider-boundary-journey";

type Provider = "codex" | "opencode" | "claude";

interface Side {
  provider: Provider;
  selection: WorkbenchComposerProfileTargetSelection;
  fakeModel: FakeThreadModelServer;
}

export async function runProviderSwitch(input: {
  runtime: IsolatedWorkbench;
  projectId: string;
  from: Side;
  to: Side;
  signal: AbortSignal;
}) {
  const { runtime, projectId, from, to, signal } = input;
  const step = (label: string) => runtime.markPhase(`${from.provider} -> ${to.provider} switch: ${label}`);

  step("running a turn on the original provider");
  const firstProof = `switch-first-${randomUUID()}`;
  from.fakeModel.enqueue(fakeCompletedTurn(from.provider, firstProof));
  const threadId = await runtime.launchDraft(projectId, from.selection, `Reply with exactly ${firstProof}.`);
  const journey = new ProviderThreadJourney(runtime, from.provider, projectId, threadId, signal);
  await journey.subscribe();
  let primaryFailure: unknown = null;
  try {
    const firstTurn = (await runtime.daemon.threads.page({ threadId, cursor: null })).thread.turns.at(-1)?.id;
    assert.ok(firstTurn, "The launch must admit its first turn");
    await journey.waitTurn(firstTurn);
    await journey.waitProviderIdle();

    step("staging the other provider's profile");
    await runtime.request("profiles/target/set", { slot: { kind: "thread", projectId, threadId }, selection: to.selection });
    assert.equal((await runtime.daemon.threads.page({ threadId, cursor: null })).thread.harness, from.provider,
      "A staged pick never moves the thread before its next turn");

    step("sending the message that switches");
    const note = `switch-handoff-${randomUUID()}`;
    const secondProof = `switch-second-${randomUUID()}`;
    from.fakeModel.enqueue(fakeCompactionTurn(from.provider, note));
    // The new provider's fresh session opens with the handoff the old one wrote.
    to.fakeModel.expectNextConversationText(note);
    to.fakeModel.enqueue(fakeCompletedTurn(to.provider, secondProof));
    // A stuck switch fails with the thread's turns instead of running out the whole scenario's budget.
    const bounded = new ProviderThreadJourney(runtime, to.provider, projectId, threadId, AbortSignal.any([signal, AbortSignal.timeout(90_000)]));
    let secondTurn: string | null = null;
    try {
      const result = await runtime.daemon.threads.message({
        threadId, clientMessageId: randomUUID(), intent: "newTurn",
        input: [{ type: "text", text: `Reply with exactly ${secondProof}.`, text_elements: [] }], context: { workflowIds: [] },
      });
      assert.equal(result.kind, "queued");
      // The compaction queue delivers its messages merged, under a new client id, so the turn is found by its text.
      const carries = (turn: Awaited<ReturnType<typeof bounded.durable>>["turns"][number]) =>
        turn.items.some(item => item.type === "userMessage" && JSON.stringify(item.content).includes(secondProof));
      secondTurn = (await bounded.waitForFact(() => bounded.durable(), value => value.turns.some(carries))).turns.find(carries)!.id;
      await bounded.waitTurn(secondTurn);
      await bounded.waitProviderIdle();
    } catch (error) {
      const turns = (await journey.durable()).turns.map(turn => ({
        id: turn.id, status: turn.status, second: turn.id === secondTurn,
        items: turn.items.map(item => [item.type, "status" in item ? item.status : undefined, "tool" in item ? item.tool : undefined]),
      }));
      throw new Error(`The switch did not complete: ${JSON.stringify({
        turns, queued: { from: from.fakeModel.queuedActions, to: to.fakeModel.queuedActions },
        modelFailures: { from: from.fakeModel.lastFailure?.message, to: to.fakeModel.lastFailure?.message },
      })}`, { cause: error });
    }
    assert.equal(from.fakeModel.queuedActions, 0, "The old provider must run exactly the compaction");
    assert.equal(to.fakeModel.queuedActions, 0, "The new provider must run exactly the message");

    const compaction = (await journey.durable()).turns.flatMap(turn => turn.items)
      .findLast(item => item.type === "contextCompaction");
    assert.ok(compaction?.type === "contextCompaction" && compaction.status === "completed", "The switch compacts first");
    assert.ok(compaction.handoff?.text.includes(note), "The old provider's note must reach the handoff");
    assert.equal(compaction.providerSwitch?.from.harness, from.provider);
    assert.equal(compaction.providerSwitch?.to.harness, to.provider);
    assert.equal(compaction.providerSwitch?.to.model, to.selection.settings.model);
    const harness = new Database(path.join(runtime.dataRootPath, "daemon", "workbench.sqlite3"), { readonly: true, fileMustExist: true });
    try {
      assert.equal(harness.prepare("SELECT harness_id FROM thread_turns WHERE id = ?").pluck().get(secondTurn), to.provider,
        "The message must run on the new provider");
    } finally { harness.close(); }
    assert.equal((await runtime.daemon.threads.page({ threadId, cursor: null })).thread.harness, to.provider);
    step("verified");
  } catch (error) {
    primaryFailure = error;
    throw error;
  } finally {
    try {
      await journey.unsubscribe();
      await runtime.daemon.threads.stop({ threadId, intent: "stop" });
    } catch (cleanupError) {
      if (primaryFailure) throw new AggregateError([primaryFailure, cleanupError], `${from.provider} -> ${to.provider} switch cleanup failed.`);
      throw cleanupError;
    }
  }
}
