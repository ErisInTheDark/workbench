/*
 * Exports:
 * - ModelResponseTiming: when the harness was ready to call the model, when the response's first output arrived and when
 *   it completed; null fields are unknown, never zero.
 * - default ModelResponseTimingTracker: derive per-turn response timing from harness boundaries for providers that never
 *   report when a request was sent.
 */

export interface ModelResponseTiming {
  modelResponse: string;
  requestedAt: number | null;
  firstOutputAt: number | null;
  completedAt: number;
}

interface TurnTiming {
  /** Latest harness boundary: turn start, a tool result handed back, a delivered steer or the previous completion. */
  readyAt: number | null;
  responses: Map<string, { requestedAt: number | null; firstOutputAt: number }>;
}

export default class ModelResponseTimingTracker {
  readonly #turns = new Map<string, TurnTiming>();

  #turn(turnId: string) {
    let turn = this.#turns.get(turnId);
    if (!turn) {
      turn = { readyAt: null, responses: new Map() };
      this.#turns.set(turnId, turn);
    }
    return turn;
  }

  ready(turnId: string, at: number) {
    const turn = this.#turn(turnId);
    turn.readyAt = Math.max(turn.readyAt ?? at, at);
  }

  /** The first output of a response fixes its request start; later boundaries only start the next response. */
  output(turnId: string, response: string, at: number) {
    const turn = this.#turn(turnId);
    if (turn.responses.has(response)) return;
    turn.responses.set(response, {
      requestedAt: turn.readyAt !== null && turn.readyAt <= at ? turn.readyAt : null,
      firstOutputAt: at,
    });
  }

  completed(turnId: string, response: string, at: number): ModelResponseTiming {
    const turn = this.#turn(turnId);
    const seen = turn.responses.get(response);
    turn.responses.delete(response);
    const requestedAt = seen ? seen.requestedAt : turn.readyAt !== null && turn.readyAt <= at ? turn.readyAt : null;
    turn.readyAt = Math.max(turn.readyAt ?? at, at);
    return { modelResponse: response, requestedAt, firstOutputAt: seen?.firstOutputAt ?? null, completedAt: at };
  }

  forget(turnId: string) {
    this.#turns.delete(turnId);
  }
}
