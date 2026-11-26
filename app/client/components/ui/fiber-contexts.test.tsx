/*
 * Exports:
 * - No production exports; regression wards proving content bridged from a DOM element reads the contexts above that
 *   element at their current values, including after re-renders leave the element's own fiber stale.
 */
import "../../workbench/testing/jsdom-environment";

import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createContext, memo, useContext, useState, type Dispatch, type SetStateAction } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";

import FiberContextBridge, { readFiberContexts } from "./fiber-contexts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const Project = createContext("none");
const Theme = createContext("light");

let rerenderAnchor: Dispatch<SetStateAction<number>> = () => {};
/** Memoised so the anchor's own fiber bails out while the providers above it re-render, and vice versa. */
const Anchor = memo(function Anchor() {
  const [count, set] = useState(0);
  rerenderAnchor = set;
  return <span data-anchor="true">anchor {count}</span>;
});

function Reader() {
  return <>{useContext(Project)}/{useContext(Theme)}</>;
}

test("bridged content reads the anchor's contexts at their current values", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  let setProject: Dispatch<SetStateAction<string>> = () => {};
  function App() {
    const [project, set] = useState("alpha");
    setProject = set;
    return <Theme value="dark"><Project value="outer"><Project value={project}><Anchor /></Project></Project></Theme>;
  }
  await act(async () => root.render(<App />));
  const anchor = host.querySelector("[data-anchor]")!;
  const read = () => renderToStaticMarkup(<FiberContextBridge contexts={readFiberContexts(anchor)}><Reader /></FiberContextBridge>);

  assert.equal(read(), "alpha/dark");
  // The anchor re-rendering between provider updates leaves its DOM node on the stale half of its fiber pair.
  for (const project of ["beta", "gamma", "anchor", "delta", "epsilon", "zeta"]) {
    if (project === "anchor") await act(async () => rerenderAnchor(count => count + 1));
    else {
      await act(async () => setProject(project));
      assert.equal(read(), `${project}/dark`);
    }
  }
  await act(async () => root.unmount());
  host.remove();
});

test("an element React does not own bridges nothing", () => {
  assert.deepEqual(readFiberContexts(document.createElement("span")), []);
});
