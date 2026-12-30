import "../shims/alias";
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { getDefaultStore } from "jotai";

const alertStore = require("../../src/store/alertStore") as typeof import("../../src/store/alertStore");
const store = getDefaultStore();

// What React reads of a browser while it commits. Each test file has its own process.
Object.assign(globalThis, { window: globalThis, HTMLIFrameElement: class {} });
const { createRoot } = require("react-dom/client") as typeof import("react-dom/client");
const { flushSync } = require("react-dom") as typeof import("react-dom");

/** React needs a container to listen on; components that render null need no more of the DOM. */
function emptyContainer() {
  const node = (nodeType: number, nodeName: string) => ({
    nodeType,
    nodeName,
    tagName: nodeName,
    namespaceURI: "http://www.w3.org/1999/xhtml",
    textContent: "",
    addEventListener() {},
    removeEventListener() {},
  });
  return { ...node(1, "DIV"), ownerDocument: node(9, "#document") } as unknown as Element;
}

test("a component re-renders only when what it selects from the alert store changes", () => {
  const renders = { count: 0, action: 0, selected: 0 };
  const seen: { count?: number; selected?: string | null } = {};

  function Count() {
    seen.count = alertStore.useAlertStore((state) => state.alerts.length);
    renders.count += 1;
    return null;
  }
  function Action() {
    alertStore.useAlertStore((state) => state.createAlert);
    renders.action += 1;
    return null;
  }
  function Selected() {
    seen.selected = alertStore.useAlertStore((state) => state.selectedAlertId);
    renders.selected += 1;
    return null;
  }

  const root = createRoot(emptyContainer());
  flushSync(() => root.render(
    [
      createElement(Count, { key: "count" }),
      createElement(Action, { key: "action" }),
      createElement(Selected, { key: "selected" }),
    ],
  ));
  assert.deepEqual(renders, { count: 1, action: 1, selected: 1 });

  for (const id of ["a", "b", "c"]) flushSync(() => store.set(alertStore.selectedAlertIdAtom, id));
  assert.deepEqual(renders, { count: 1, action: 1, selected: 4 });
  assert.equal(seen.selected, "c");

  flushSync(() => store.set(alertStore.alertsAtom, [{ id: "a" } as never]));
  assert.deepEqual(renders, { count: 2, action: 1, selected: 4 });
  assert.equal(seen.count, 1);
  flushSync(() => root.unmount());
});
