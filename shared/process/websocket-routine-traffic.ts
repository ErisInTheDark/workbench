/*
 * Exports:
 * - ROUTINE_WEBSOCKET_WINDOW_BYTES: traffic windows carrying fewer bytes are routine and join the rollup line.
 * - default WebSocketRoutineTraffic: totals routine traffic windows over one rollup period into a single log line;
 *   the owning log decides when windows close and when to take the line.
 */
import { formatWebSocketQuietSummary } from "./websocket-traffic-format.ts";

/** Heavier windows (like a push past the app's workspace push warning) still log on their own. */
export const ROUTINE_WEBSOCKET_WINDOW_BYTES = 32 * 1024;
const ROLLUP_MS = 60_000;

interface Period {
  startedAt: number;
  deadline: number;
  in: { count: number; bytes: number };
  out: { count: number; bytes: number };
  heaviest: Map<string, number>;
}

export default class WebSocketRoutineTraffic {
  #period: Period | null = null;

  /** When the open period's line is due; null while no routine traffic is waiting. */
  get deadline() {
    return this.#period?.deadline ?? null;
  }

  add(direction: "in" | "out", label: string, count: number, bytes: number, now: number) {
    const period = this.#period ??= {
      startedAt: now, deadline: now + ROLLUP_MS, in: { count: 0, bytes: 0 }, out: { count: 0, bytes: 0 }, heaviest: new Map(),
    };
    period[direction].count += count;
    period[direction].bytes += bytes;
    period.heaviest.set(label, (period.heaviest.get(label) ?? 0) + bytes);
  }

  /** The open period's line, closing the period; null when nothing was added. */
  take(now: number) {
    const period = this.#period;
    if (!period) return null;
    this.#period = null;
    return formatWebSocketQuietSummary({
      seconds: Math.max(1, Math.round((now - period.startedAt) / 1_000)),
      in: period.in, out: period.out,
      heaviest: [...period.heaviest].sort((left, right) => right[1] - left[1]),
    });
  }
}
