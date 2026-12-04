/*
 * Exports:
 * - WorkbenchEventOccurrence: one event as delivered: its id, when it occurred and its payload.
 * - WorkbenchEventBatch: one subscription's events in a delivery, with the subscription facts and the filter's verdict.
 * - WorkbenchEventDelivery: everything one event message carries: batches and notes.
 * - WorkbenchEventDelivery: the codec owning that message's text: `format` writes what agents read, `section` writes one
 *   batch alone, `read` gives the same structure back to views; text it did not write reads as null.
 */
import type { JsonValue } from "./workbench-thread-items.ts";
import { defineTagWrapper } from "./tag-wrapper.ts";

export interface WorkbenchEventOccurrence {
  id: string;
  /** When the server says it occurred, as the server wrote it. */
  at: string;
  data: JsonValue;
}

export interface WorkbenchEventBatch {
  server: string;
  /** The subscription's short id. */
  id: string;
  event: string;
  title: string | null;
  arguments: JsonValue;
  deliveryDetails: string | null;
  /** Earlier events the newest one stands for, and when the first of them occurred. */
  coalesced: { count: number; since: string } | null;
  events: WorkbenchEventOccurrence[];
  /** What the subscription's filter said about the batch. */
  verdict: string | null;
}

export interface WorkbenchEventDelivery {
  batches: WorkbenchEventBatch[];
  notes: string[];
}

const SECTION = defineTagWrapper("wb:events", { attributes: ["server", "id", "event", "title"] as const });
const SECTION_OPENING = /^<wb:events /u;
const SECTION_CLOSING = "</wb:events>";
const ARGUMENTS = "arguments ";
const DETAILS = "Delivery details you set:";
const VERDICT = "Filter said:";
const NOTE = "Note: ";
const COUNT = /^\d+ events? from .+:$/u;
const JSON_STRING = String.raw`("(?:[^"\\]|\\.)*")`;
const COALESCED = new RegExp(`^(\\d+) earlier events? since ${JSON_STRING} coalesced into the newest:$`, "u");
const EVENT = new RegExp(`^event ${JSON_STRING} at ${JSON_STRING}$`, "u");

/*
 * Free text (delivery details, filter output, notes) is written by subscribers, filters and servers, and payloads by anyone.
 * Every line of free text is quoted with `>` and every payload is one JSON line, so no line of either can read as a section
 * boundary, an event heading or a note: what `read` returns is what `format` was given.
 */
function quote(text: string) {
  return text.replace(/\r\n?/gu, "\n").split("\n").map(line => line ? `> ${line}` : ">");
}

function parseJson(text: string): JsonValue | undefined {
  try { return JSON.parse(text) as JsonValue; } catch { return undefined; }
}

function parseString(text: string) {
  const value = parseJson(text);
  return typeof value === "string" ? value : undefined;
}

function plural(count: number) {
  return count === 1 ? "" : "s";
}

function section(batch: WorkbenchEventBatch) {
  return SECTION.wrap([
    `${ARGUMENTS}${JSON.stringify(batch.arguments)}`,
    ...batch.deliveryDetails === null ? [] : [DETAILS, ...quote(batch.deliveryDetails)],
    ...batch.coalesced === null ? [] : [
      `${batch.coalesced.count} earlier event${plural(batch.coalesced.count)} since ${JSON.stringify(batch.coalesced.since)} coalesced into the newest:`,
    ],
    ...batch.events.flatMap(event => [`event ${JSON.stringify(event.id)} at ${JSON.stringify(event.at)}`, JSON.stringify(event.data)]),
    ...batch.verdict === null ? [] : [VERDICT, ...quote(batch.verdict)],
  ].join("\n"), { server: batch.server, id: batch.id, event: batch.event, title: batch.title ?? "" });
}

function format(delivery: WorkbenchEventDelivery) {
  const count = delivery.batches.reduce((total, batch) => total + batch.events.length + (batch.coalesced?.count ?? 0), 0);
  const [first] = delivery.batches;
  return [
    ...first ? [`${count} event${plural(count)} from ${first.server.replace(/\s+/gu, " ")}:`, ...delivery.batches.map(section)] : [],
    ...delivery.notes.map(note => {
      const [head = "", ...rest] = note.replace(/\r\n?/gu, "\n").split("\n");
      return [`${NOTE}${head}`, ...rest.map(line => line ? `> ${line}` : ">")].join("\n");
    }),
  ].join("\n\n");
}

/** Lines one at a time, with the quoted run a heading may be followed by. */
class Lines {
  #index = 0;
  constructor(private readonly lines: readonly string[]) {}
  get done() { return this.#index >= this.lines.length; }
  peek() { return this.lines[this.#index]; }
  next() { return this.lines[this.#index++]; }
  quoted() {
    const taken: string[] = [];
    while (this.peek()?.startsWith(">")) taken.push(this.next()!.replace(/^> ?/u, ""));
    return taken.join("\n");
  }
}

function readSection(text: string): WorkbenchEventBatch | null {
  const wrapped = SECTION.read(text);
  if (!wrapped) return null;
  // The wrapper trims its body, which no line here depends on.
  const lines = new Lines(wrapped.body.split("\n"));
  const head = lines.next();
  const args = head?.startsWith(ARGUMENTS) ? parseJson(head.slice(ARGUMENTS.length)) : undefined;
  if (args === undefined) return null;
  let deliveryDetails: string | null = null;
  if (lines.peek() === DETAILS) {
    lines.next();
    deliveryDetails = lines.quoted();
  }
  let coalesced: WorkbenchEventBatch["coalesced"] = null;
  const merged = COALESCED.exec(lines.peek() ?? "");
  if (merged) {
    lines.next();
    const since = parseString(merged[2]!);
    if (since === undefined) return null;
    coalesced = { count: Number(merged[1]), since };
  }
  const events: WorkbenchEventOccurrence[] = [];
  for (let heading = EVENT.exec(lines.peek() ?? ""); heading; heading = EVENT.exec(lines.peek() ?? "")) {
    lines.next();
    const id = parseString(heading[1]!);
    const at = parseString(heading[2]!);
    const payload = lines.next();
    const data = payload === undefined ? undefined : parseJson(payload);
    if (id === undefined || at === undefined || data === undefined) return null;
    events.push({ id, at, data });
  }
  let verdict: string | null = null;
  if (lines.peek() === VERDICT) {
    lines.next();
    verdict = lines.quoted();
  }
  if (!lines.done || !events.length) return null;
  const { server, id, event, title } = wrapped.attributes;
  return { server, id, event, title: title || null, arguments: args, deliveryDetails, coalesced, events, verdict };
}

function read(text: string): WorkbenchEventDelivery | null {
  const lines = new Lines(text.replace(/\r\n?/gu, "\n").trim().split("\n"));
  const batches: WorkbenchEventBatch[] = [];
  const notes: string[] = [];
  if (COUNT.test(lines.peek() ?? "")) lines.next();
  while (!lines.done) {
    const line = lines.next()!;
    if (!line) continue;
    if (line.startsWith(NOTE)) {
      const rest = lines.quoted();
      notes.push(rest ? `${line.slice(NOTE.length)}\n${rest}` : line.slice(NOTE.length));
      continue;
    }
    if (notes.length || !SECTION_OPENING.test(line)) return null;
    const body = [line];
    while (!lines.done && body.at(-1) !== SECTION_CLOSING) body.push(lines.next()!);
    const batch = readSection(body.join("\n"));
    if (!batch) return null;
    batches.push(batch);
  }
  return batches.length || notes.length ? { batches, notes } : null;
}

export const WorkbenchEventDelivery = { format, section, read };
