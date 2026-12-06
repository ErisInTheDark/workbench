/*
 * Exports:
 * - transcriptItemFields: traverse canonical item data with CLI disclosure rules, leaving out what only repeats other fields.
 * - transcriptItemOutputChars: one tool item's recorded output length, whatever shape its kind stores it in.
 * - previewTranscriptFields: abbreviate string content without dropping populated fields.
 * - expandTranscriptFields: page complete values without splitting Unicode code points.
 * - TRANSCRIPT_PREVIEW_CHAR_LIMIT: shared preview limit, including deferred cwd rendering.
 */
import type { WorkbenchProjectedTranscriptItem } from "workbench-shared/workbench/database/transcript/workbench-transcript-item-projection";
import type { HistoryField } from "./history-query-contract";

type Data = object | string | number | boolean | null | undefined;
export const TRANSCRIPT_PREVIEW_CHAR_LIMIT = 120;

/** A shell result's own streams, which its text content only repeats. */
function shellStreams(item: WorkbenchProjectedTranscriptItem) {
  if (item.type !== "mcpToolCall" || !item.result) return null;
  const structured = item.result.structuredContent;
  if (structured === null || typeof structured !== "object" || Array.isArray(structured)) return null;
  const { stdout, stderr } = structured;
  return typeof stdout === "string" && typeof stderr === "string" ? { stdout, stderr } : null;
}

/** Characters of output a tool item recorded, wherever its kind keeps them; null for items that record none. */
export function transcriptItemOutputChars(item: WorkbenchProjectedTranscriptItem): number | null {
  switch (item.type) {
    case "commandExecution":
      return item.aggregatedOutput?.length ?? null;
    case "dynamicToolCall":
      return item.contentItems?.reduce((total, part) => total + (part.type === "inputText" ? part.text.length : 0), 0) ?? null;
    case "mcpToolCall": {
      const streams = shellStreams(item);
      if (streams) return streams.stdout.length + streams.stderr.length;
      return item.result?.content.reduce<number>((total, part) => total + (isTextPart(part) ? part.text.length : 0), 0) ?? null;
    }
    default:
      return null;
  }
}

function isTextPart(part: unknown): part is { type: "text"; text: string } {
  return part !== null && typeof part === "object" && "type" in part && part.type === "text" && "text" in part && typeof part.text === "string";
}

export function transcriptItemFields(item: WorkbenchProjectedTranscriptItem, opaque: boolean): HistoryField[] {
  const fields: HistoryField[] = [];
  const secrets = item.type === "questionnaire" || item.type === "approval"
    ? new Set(item.request.questions.filter(question => question.isSecret).map(question => question.id))
    : new Set<string>();
  // A shell's text only repeats its streams, and call grouping is internal; both cost readers tokens for nothing.
  const repeatsStreams = !opaque && shellStreams(item) !== null;
  const visit = (value: Data, path: HistoryField["path"]) => {
    if (value === undefined) return;
    if (path.length === 1 && (path[0] === "id" || path[0] === "type")) return;
    if (!opaque && path.length === 1 && path[0] === "toolCallGroupId") return;
    if (repeatsStreams && path.length === 2 && path[0] === "result" && path[1] === "content") return;
    if (path[0] === "response" && path[1] === "answers" && typeof path[2] === "string"
      && secrets.has(path[2]) && path[3] === "answers") {
      // Redact the entire answer array before visiting any of its values.
      fields.push({ path, value: "[redacted]" });
      return;
    }
    if (!opaque && (
      (item.type === "generic" && path[0] === "safeValue")
      || (item.type === "webSearch" && path[0] === "results")
      || (item.type === "mcpToolCall" && path[0] === "result" && (
        path[1] === "_meta"
        || (path[1] === "content" && path.length === 3 && value !== null && typeof value === "object"
          && (!("type" in value) || value.type !== "text"))
      ))
    )) {
      if (value !== null) fields.push({ path, value: "[opaque; use --opaque]" });
      return;
    }
    if (value !== null && typeof value === "object") {
      const entries: [string, Data][] = Object.entries(value);
      if (!entries.length) fields.push({ path, value: Array.isArray(value) ? [] : {} });
      else for (const [key, child] of entries) visit(child, [...path, Array.isArray(value) ? Number(key) : key]);
      return;
    }
    if (value === null) fields.push({ path, value: null });
    else if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      fields.push({
        path,
        value: typeof value === "string" && /^data:[^,]*;base64,/u.test(value) ? "[inline asset omitted]" : value,
      });
    }
  };
  visit(item, []);
  return fields;
}

export function previewTranscriptFields(fields: HistoryField[]): HistoryField[] {
  return fields.flatMap(field => {
    if (field.value === null || typeof field.value === "object") return [];
    // Keep cwd intact until the renderer can compare it with the caller's cwd.
    if (typeof field.value !== "string" || field.path.at(-1) === "cwd") return [field];
    const points = Array.from(field.value);
    return [points.length > TRANSCRIPT_PREVIEW_CHAR_LIMIT
      ? { ...field, value: points.slice(0, TRANSCRIPT_PREVIEW_CHAR_LIMIT).join(""), offset: 0, length: points.length }
      : field];
  });
}

export function expandTranscriptFields(
  fields: HistoryField[],
  index = 0,
  offset = 0,
): { fields: HistoryField[]; next: { index: number; offset: number } | null } {
  const page: HistoryField[] = [];
  let budget = 12000;
  for (; index < fields.length; index++) {
    const field = fields[index]!;
    if (typeof field.value !== "string") {
      page.push(field);
      budget -= String(field.value).length;
    } else {
      const points = Array.from(field.value);
      const end = Math.min(points.length, offset + Math.max(1, budget));
      page.push(offset || end < points.length
        ? { ...field, value: points.slice(offset, end).join(""), offset, length: points.length }
        : field);
      budget -= end - offset;
      if (end < points.length) return { fields: page, next: { index, offset: end } };
    }
    offset = 0;
    if ((budget <= 0 || page.length === 50) && index + 1 < fields.length) {
      return { fields: page, next: { index: index + 1, offset: 0 } };
    }
  }
  return { fields: page, next: null };
}
