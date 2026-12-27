/*
 * Exports:
 * - noteVisRead: record that a real component reads an exploration id, so a grade can tell owned options from ones the vis file draws.
 * - useVisGradeStage: a ref registering a mockup stage, whose visible content a grade compares across options.
 * - useVisGradeQuestion: register a question and the values a grade probes it with.
 * - visGradeStore: the synced control store seen through the grade's page-local probe values, which never sync.
 * - gradeVisPage: probe every registered question value and report which stages each visibly changes (VisGradeReport).
 */
import { useCallback, useEffect } from "react";
import type { VisGradeReport } from "workbench-shared/workbench/vis/vis-grade";
import { VIS_FRAME_GRADE_LIMIT_MS } from "workbench-shared/workbench/vis/vis-frame";
import type { ControlStateStore } from "../ui/control-state";

type GradeKind = VisGradeReport["questions"][number]["kind"];

interface GradeQuestion {
  kind: GradeKind;
  /** Probed values as reported; ranges probe their two ends. */
  values: readonly string[];
  /** The value shown while nothing is stored. */
  initial: string;
}

const stages = new Set<{ name: string; element: HTMLElement }>();
const questions = new Map<string, GradeQuestion[]>();
const reads = new Set<string>();
const probes = new Map<string, unknown>();
const probeListeners = new Set<() => void>();

/** Stops probing early enough that the check page still gets the report. */
const PROBE_BUDGET_MS = VIS_FRAME_GRADE_LIMIT_MS - 10_000;
const QUIET_MS = 120;
const QUIET_LIMIT_MS = 1_500;
const DRAWN_STYLES = [
  "color", "background-color", "background-image", "border-top-color", "border-left-color", "border-top-width", "border-left-width",
  "box-shadow", "outline-style", "outline-color", "opacity", "font-size", "font-weight", "text-decoration-line", "fill", "stroke",
] as const;
const PSEUDOS = ["::before", "::after"] as const;
const PSEUDO_BOX = ["width", "height", "left", "right", "top", "bottom", "inset-inline-start", "transform"] as const;

export function noteVisRead(id: string) {
  reads.add(id);
}

export function useVisGradeStage(name: string) {
  return useCallback((element: HTMLElement | null) => {
    if (!element) return;
    const stage = { name, element };
    stages.add(stage);
    return () => { stages.delete(stage); };
  }, [name]);
}

export function useVisGradeQuestion(id: string, question: GradeQuestion) {
  const key = JSON.stringify(question);
  useEffect(() => {
    const entry = JSON.parse(key) as GradeQuestion;
    questions.set(id, [...questions.get(id) ?? [], entry]);
    return () => {
      const rest = (questions.get(id) ?? []).filter(other => other !== entry);
      if (rest.length) questions.set(id, rest);
      else questions.delete(id);
    };
  }, [id, key]);
}

export function visGradeStore(synced: ControlStateStore): ControlStateStore {
  return {
    get: id => probes.has(id) ? probes.get(id) : synced.get(id),
    set: (id, value) => synced.set(id, value),
    subscribe(listener) {
      probeListeners.add(listener);
      const release = synced.subscribe(listener);
      return () => { probeListeners.delete(listener); release(); };
    },
  };
}

function probe(id: string, value: unknown) {
  if (value === undefined) probes.delete(id);
  else probes.set(id, value);
  for (const listener of [...probeListeners]) listener();
}

function nextFrame() {
  return new Promise<void>(resolve => {
    const fallback = setTimeout(resolve, 50);
    requestAnimationFrame(() => { clearTimeout(fallback); resolve(); });
  });
}

/** The page and every same-origin frame in it, frames inside frames included (a phone inside a preview). */
function documents() {
  const all = [document];
  for (let index = 0; index < all.length; index++) {
    for (const frame of all[index].querySelectorAll("iframe")) {
      try { if (frame.contentDocument) all.push(frame.contentDocument); }
      catch { /* A cross-origin frame cannot be watched or measured; it reads as whatever box it draws. */ }
    }
  }
  return all;
}

function finiteAnimationsRunning() {
  return documents().some(doc => doc.getAnimations().some(animation => animation.playState === "running"
    && Number.isFinite(animation.effect?.getComputedTiming().endTime ?? Infinity)));
}

/** Resolves once no document has changed for QUIET_MS and finite animations are done, or at QUIET_LIMIT_MS. */
async function quiet() {
  await nextFrame();
  await nextFrame();
  let last = performance.now();
  const observers = documents().map(doc => {
    const observer = new MutationObserver(() => { last = performance.now(); });
    observer.observe(doc.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
    return observer;
  });
  const start = performance.now();
  while (performance.now() - start < QUIET_LIMIT_MS && (performance.now() - last < QUIET_MS || finiteAnimationsRunning())) await nextFrame();
  for (const observer of observers) observer.disconnect();
}

interface Box { left: number; top: number; right: number; bottom: number }

function intersect(a: Box, b: Box): Box {
  return { left: Math.max(a.left, b.left), top: Math.max(a.top, b.top), right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom) };
}

function ownText(element: Element) {
  let text = "";
  for (const node of element.childNodes) if (node.nodeType === Node.TEXT_NODE) text += node.textContent ?? "";
  return text.replace(/\s+/gu, " ").trim().slice(0, 200);
}

/** Marks drawn by `::before`/`::after` (bars, dots, rules) have no element of their own; their box and look count for their host. */
function pseudoContent(view: Window, element: Element) {
  return PSEUDOS.map(pseudo => {
    const style = view.getComputedStyle(element, pseudo);
    if (style.content === "none" || style.display === "none") return "";
    return [...PSEUDO_BOX, ...DRAWN_STYLES].map(property => style.getPropertyValue(property)).join(";") + style.content;
  }).join("|");
}

/**
 * CSS Custom Highlights (search matches, lead highlights) paint text without touching the DOM or its styles, so each
 * one over the stage, its frames included, counts by name and the words it covers.
 */
function painted(stage: HTMLElement) {
  const found: string[] = [];
  for (const doc of documents()) {
    const registry = doc.defaultView?.CSS?.highlights;
    if (!registry) continue;
    registry.forEach((highlight, name) => {
      for (const abstract of highlight) {
        // Live ranges only; a frame's Range comes from its own realm, so it is told apart by shape.
        if (!("intersectsNode" in abstract)) continue;
        const range = abstract as Range;
        const inside = doc === stage.ownerDocument ? range.intersectsNode(stage) : stage.contains(doc.defaultView?.frameElement ?? null);
        if (inside) found.push(`highlight|${name}|${range.toString().slice(0, 200)}`);
      }
    });
  }
  return found;
}

/**
 * Every element a viewer could see in the stage: inside the stage and every clipping ancestor, not hidden, with its box,
 * drawn styles and own text, so only differences a screenshot would show change it. Same-origin frames are walked inside
 * their box, offset into the page.
 */
function visibleContent(stage: HTMLElement) {
  const origin = stage.getBoundingClientRect();
  const parts: string[] = [];
  const visit = (element: Element, clip: Box, dx: number, dy: number) => {
    if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return;
    const view = element.ownerDocument.defaultView;
    if (!view) return;
    const style = view.getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    const box = { left: rect.left + dx, top: rect.top + dy, right: rect.right + dx, bottom: rect.bottom + dy };
    const shown = intersect(box, clip);
    if (shown.right > shown.left && shown.bottom > shown.top) {
      const animated = element.getAnimations().some(animation => animation.playState === "running");
      const drawn = DRAWN_STYLES.map(property => style.getPropertyValue(property)).join(";");
      const extra = element.localName === "path" ? element.getAttribute("d") ?? ""
        : "value" in element && typeof element.value === "string" ? element.value : "";
      parts.push([
        element.localName,
        [shown.left - origin.left, shown.top - origin.top, shown.right - shown.left, shown.bottom - shown.top].map(Math.round).join(","),
        drawn, animated ? "" : style.transform, ownText(element), extra, pseudoContent(view, element),
      ].join("|"));
    }
    const clips = style.overflowX !== "visible" || style.overflowY !== "visible" || style.contain.includes("paint");
    const inner = clips ? intersect(clip, box) : clip;
    if (element.localName === "iframe") {
      let doc: Document | null;
      try { doc = (element as HTMLIFrameElement).contentDocument; }
      catch { doc = null; }
      if (doc?.documentElement) visit(doc.documentElement, intersect(clip, box), box.left, box.top);
      return;
    }
    for (const child of element.children) visit(child, inner, dx, dy);
  };
  visit(stage, { left: origin.left, top: origin.top, right: origin.right, bottom: origin.bottom }, 0, 0);
  parts.push(...painted(stage));
  return digest(parts.join("\n"));
}

/** FNV-1a: stages compare by digest, so reports stay small. */
function digest(text: string) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/** Every live stage's visible content by name, in page order; repeated names get a count. */
function measure() {
  const ordered = [...stages].filter(({ element }) => element.isConnected).sort((a, b) =>
    a.element.compareDocumentPosition(b.element) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1);
  const seen = new Map<string, number>();
  const measured = new Map<string, string>();
  for (const { name, element } of ordered) {
    const count = (seen.get(name) ?? 0) + 1;
    seen.set(name, count);
    measured.set(count === 1 ? name : `${name} (${count})`, visibleContent(element));
  }
  return measured;
}

function differing(before: Map<string, string>, after: Map<string, string>) {
  return [...new Set([...before.keys(), ...after.keys()])].filter(name => before.get(name) !== after.get(name));
}

function pageDigest(measured: Map<string, string>) {
  return digest([...measured].map(([name, value]) => `${name}=${value}`).join("\n"));
}

function stored(store: ControlStateStore, id: string, question: GradeQuestion) {
  const value = store.get(id);
  return value === undefined ? question.initial : String(value);
}

export async function gradeVisPage(store: ControlStateStore): Promise<VisGradeReport> {
  const deadline = performance.now() + PROBE_BUDGET_MS;
  await quiet();
  const before = measure();
  const report: VisGradeReport = { stages: [...before.keys()], questions: [], stable: true };
  for (const [id, entries] of [...questions]) {
    const question = entries.at(-1)!;
    const picked = stored(store, id, question);
    if (performance.now() > deadline) {
      report.questions.push({ id, kind: question.kind, values: [...question.values], picked, read: reads.has(id), probe: null });
      continue;
    }
    const changes: Record<string, string[]> = {};
    const signatures: Record<string, string> = {};
    for (const value of question.values) {
      if (value === picked) {
        changes[value] = [];
        signatures[value] = pageDigest(before);
        continue;
      }
      probe(id, question.kind === "range" ? Number(value) : value);
      await quiet();
      const after = measure();
      changes[value] = differing(before, after);
      signatures[value] = pageDigest(after);
      for (const name of after.keys()) if (!report.stages.includes(name)) report.stages.push(name);
    }
    probe(id, undefined);
    // Probing may mount the owner that reads the id, so reads are taken afterwards.
    report.questions.push({ id, kind: question.kind, values: [...question.values], picked, read: reads.has(id), probe: { changes, signatures } });
  }
  await quiet();
  report.stable = differing(before, measure()).length === 0;
  return report;
}
