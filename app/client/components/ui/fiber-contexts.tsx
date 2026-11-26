/*
 * Exports:
 * - FiberContextValue: one context provider above an element, with its current value.
 * - readFiberContexts: every context provider above a React-rendered DOM element, outermost first, read from React
 *   DOM's current fibers. The only code that touches React internals (react-dom 19 fiber fields).
 * - default FiberContextBridge: re-provide those contexts around children rendered elsewhere, such as tooltip content.
 */
import type { Context, ReactNode } from "react";

/** The fiber fields this file reads; React DOM 19 sets them on every fiber. */
interface Fiber {
  tag: number;
  type: unknown;
  memoizedProps: { value?: unknown } | null;
  stateNode: unknown;
  return: Fiber | null;
  child: Fiber | null;
  sibling: Fiber | null;
  alternate: Fiber | null;
}

export interface FiberContextValue {
  context: Context<unknown>;
  value: unknown;
}

const HOST_ROOT = 3;
const CONTEXT_PROVIDER = 10;
const CONTEXT_TYPE = Symbol.for("react.context");
const FIBER_KEY_PREFIX = "__reactFiber$";

function elementFiber(element: Element): Fiber | null {
  const key = Object.keys(element).find(name => name.startsWith(FIBER_KEY_PREFIX));
  return key ? (element as unknown as Record<string, Fiber>)[key] ?? null : null;
}

function isContext(type: unknown): type is Context<unknown> {
  return typeof type === "object" && type !== null && (type as { $$typeof?: symbol }).$$typeof === CONTEXT_TYPE;
}

function hasChild(parent: Fiber, fiber: Fiber) {
  for (let child = parent.child; child; child = child.sibling) if (child === fiber) return true;
  return false;
}

/**
 * A DOM node keeps whichever fiber created it, which may be the stale half of its alternate pair. This follows React's
 * own `findCurrentFiberUsingSlowPath`: climb both halves to the root and see which one the committed tree holds.
 */
function currentFiber(fiber: Fiber): Fiber | null {
  const alternate = fiber.alternate;
  if (!alternate) return fiber;
  let a = fiber;
  let b = alternate;
  for (;;) {
    const parentA = a.return;
    if (!parentA) break;
    const parentB = parentA.alternate;
    if (!parentB) {
      const next = parentA.return;
      if (!next) break;
      a = b = next;
      continue;
    }
    if (parentA.child === parentB.child) {
      for (let child = parentA.child; child; child = child.sibling) {
        if (child === a) return fiber;
        if (child === b) return alternate;
      }
      return null;
    }
    if (a.return !== b.return) {
      a = parentA;
      b = parentB;
    } else if (hasChild(parentA, a) || hasChild(parentB, b)) {
      a = parentA;
      b = parentB;
    } else if (hasChild(parentA, b) || hasChild(parentB, a)) {
      a = parentB;
      b = parentA;
    } else {
      return null;
    }
  }
  if (a.tag !== HOST_ROOT) return null;
  return (a.stateNode as { current?: Fiber } | null)?.current === a ? fiber : alternate;
}

export function readFiberContexts(element: Element): FiberContextValue[] {
  const contexts: FiberContextValue[] = [];
  const seen = new Set<Context<unknown>>();
  for (let fiber = elementFiber(element)?.return ?? null; fiber; fiber = fiber.return) {
    if (fiber.tag !== CONTEXT_PROVIDER || !isContext(fiber.type) || seen.has(fiber.type)) continue;
    seen.add(fiber.type);
    const current = currentFiber(fiber) ?? fiber;
    contexts.unshift({ context: fiber.type, value: current.memoizedProps?.value });
  }
  return contexts;
}

export default function FiberContextBridge({ children, contexts }: { children: ReactNode; contexts: readonly FiberContextValue[] }) {
  return contexts.reduceRight<ReactNode>((inner, { context: Provider, value }) => <Provider value={value}>{inner}</Provider>, children);
}
