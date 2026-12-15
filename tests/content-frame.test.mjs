import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const script = readFileSync(new URL("../firefox/content.js", import.meta.url), "utf8");

// A small DOM fixture. Queries do not cross shadow or frame boundaries, as in a browser.
function element(tag, attrs = {}, children = []) {
  const el = {
    nodeType: 1, localName: tag, children, childNodes: children, isConnected: true,
    id: attrs.id || "", innerText: attrs.text || "", textContent: attrs.text || "",
    getAttribute: (name) => Object.hasOwn(attrs, name) ? attrs[name] : null,
    hasAttribute: (name) => Object.hasOwn(attrs, name),
    querySelector(selector) { return query(this, selector); },
    checkVisibility: () => true,
    getClientRects: () => [{}],
    getBoundingClientRect: () => ({ left: 10, top: 20, right: 40, bottom: 60, width: 30, height: 40 }),
    scrollIntoView() {}, focus() {}, dispatchEvent() { return true; },
    click() { this.clicks = (this.clicks || 0) + 1; },
  };
  for (const child of children) child.parentElement = el;
  return el;
}

function query(root, selector) {
  for (const child of root.children) {
    const match = selector.split(",").some((part) => {
      part = part.trim();
      if (part.startsWith("#")) return child.id === part.slice(1);
      if (part === "[role='button']" || part === "[role='link']") return child.getAttribute("role") === part.slice(7, -2);
      if (part === "a[href]") return child.localName === "a" && child.hasAttribute("href");
      return child.localName === part;
    });
    if (match) return child;
    const nested = query(child, selector);
    if (nested) return nested;
  }
  return null;
}

function documentFor(body, frameElement = null, parent = null) {
  const doc = {
    nodeType: 9, children: [body], body, documentElement: body, title: "Fixture",
    querySelector(selector) { return query(this, selector); },
    querySelectorAll(selector) {
      const results = [];
      function walk(node) {
        for (const child of node.children) {
          if (selector === "iframe, frame" && ["iframe", "frame"].includes(child.localName)) results.push(child);
          walk(child);
        }
      }
      walk(this);
      return results;
    },
  };
  doc.defaultView = { frameElement, parent, getComputedStyle: (el) => el.style || {} };
  function assign(node) {
    node.ownerDocument = doc;
    for (const child of node.children) assign(child);
    if (node.shadowRoot || node.openOrClosedShadowRoot) assign(node.shadowRoot || node.openOrClosedShadowRoot);
  }
  assign(body);
  return doc;
}

function setup(body) {
  const document = documentFor(body);
  const window = document.defaultView;
  Object.assign(window, { innerWidth: 800, innerHeight: 600, scrollX: 0, scrollY: 0 });
  class MouseEvent { constructor(type, init) { this.type = type; Object.assign(this, init); } }
  class PointerEvent extends MouseEvent {}
  Object.assign(window, { MouseEvent, PointerEvent });
  let listener;
  const browser = { runtime: { id: "bridge", onMessage: { addListener(fn) { listener = fn; } } } };
  runInNewContext(script, { window, document, browser, location: { href: "https://example.test/", origin: "https://example.test" }, URL, MouseEvent, PointerEvent });
  const send = (op, args) => listener({ op, args }, { id: "bridge" });
  return { window, document, send };
}

function attachFrame(frame, body, parentWindow) {
  const doc = documentFor(body, frame, parentWindow);
  frame.contentDocument = doc;
  return doc;
}

function shadow(children) {
  return { nodeType: 11, children, childNodes: children, textContent: children.map((el) => el.textContent).join(" "), querySelector(selector) { return query(this, selector); } };
}

test("snapshot traverses focusable containers and action uses the frame ref", async () => {
  const button = element("button", { id: "inner", text: "Change image" });
  const frame = element("iframe", { id: "sandbox" });
  const card = element("div", { tabindex: "0", text: "Card" });
  const container = element("div", { tabindex: "0" }, [frame]);
  const { window, send } = setup(element("body", {}, [container, card]));
  attachFrame(frame, element("body", {}, [button]), window);

  const snapshot = await send("snapshot", {});
  assert.equal(snapshot.ok, true);
  assert.match(snapshot.v.text, /\[frame #sandbox\]/);
  assert.match(snapshot.v.text, /\[1\] button "Change image"/);
  assert.match(snapshot.v.text, /\[2\] clickable "Card"/);
  assert.equal(snapshot.v.refs, 2);
  const action = await send("act", { action: "click", ref: 1 });
  assert.equal(action.ok, true);
  assert.equal(button.clicks, 1);
  assert.match(action.v, /^\[1\] button/);
  const again = await send("snapshot", {});
  assert.match(again.v.text, /\[1\] button "Change image"/);
  button.isConnected = false;
  const stale = await send("act", { action: "click", ref: 1 });
  assert.equal(stale.ok, false);
  assert.match(stale.e, /stale or unknown/);
});

test("actions resolve selectors in frames, with explicit and automatic frame search", async () => {
  const button = element("button", { id: "inner", text: "Inside" });
  const frame = element("iframe", { id: "sandbox" });
  const inaccessible = element("iframe", { id: "blocked" });
  const { window, send } = setup(element("body", {}, [inaccessible, frame]));
  attachFrame(frame, element("body", {}, [button]), window);
  assert.equal((await send("act", { action: "click", selector: "#inner", frameSelector: "#sandbox" })).ok, true);
  assert.equal((await send("act", { action: "click", selector: "#inner" })).ok, true);
  assert.equal(button.clicks, 2);
  assert.match((await send("act", { action: "click", selector: "#missing" })).e, /No element matches selector #missing/);
  assert.match((await send("act", { action: "click", selector: "#inner", frameSelector: "#missing" })).e, /No frame matches/);
  assert.match((await send("act", { action: "click", selector: "#inner", frameSelector: "#blocked" })).e, /Cannot access frame document/);
});

test("snapshot, selector actions and text checks cross open and closed shadow roots", async () => {
  const button = element("button", { id: "deep", text: "Shadow target" });
  const nested = element("section");
  nested.openOrClosedShadowRoot = shadow([button]);
  const host = element("div");
  host.shadowRoot = shadow([nested]);
  const { send } = setup(element("body", {}, [host]));
  const snapshot = await send("snapshot", {});
  assert.match(snapshot.v.text, /\[1\] button "Shadow target"/);
  assert.equal((await send("check", { selector: "#deep" })).v, true);
  assert.equal((await send("check", { text: "Shadow target" })).v, true);
  assert.equal((await send("act", { action: "click", selector: "#deep" })).ok, true);
  assert.equal(button.clicks, 1);
});

test("rectOf translates nested frame coordinates including border and padding", async () => {
  const outer = element("iframe", { id: "outer" });
  const { window, send } = setup(element("body", {}, [outer]));
  Object.assign(window, { scrollX: 5, scrollY: 7 });
  outer.getBoundingClientRect = () => ({ left: 100, top: 200 });
  outer.style = { borderLeftWidth: "2px", paddingLeft: "3px", borderTopWidth: "4px", paddingTop: "5px" };
  const inner = element("iframe", { id: "inner-frame" });
  const outerDoc = attachFrame(outer, element("body", {}, [inner]), window);
  inner.getBoundingClientRect = () => ({ left: 30, top: 40 });
  inner.style = { borderLeftWidth: "1px", paddingLeft: "2px", borderTopWidth: "3px", paddingTop: "4px" };
  const button = element("button", { id: "target", text: "Target" });
  attachFrame(inner, element("body", {}, [button]), outerDoc.defaultView);
  const snapshot = await send("snapshot", {});
  const ref = Number(snapshot.v.text.match(/\[(\d+)\] button/)[1]);
  const rect = await send("rectOf", { ref });
  assert.deepEqual({ ...rect.v }, { x: 153, y: 283, width: 30, height: 40 });
});

test("snapshot reports details state and skips inert content", async () => {
  const summary = element("summary", { text: "More" });
  const details = element("details", {}, [summary]);
  const hidden = element("div", { inert: "" }, [element("button", { text: "Hidden" })]);
  const { send } = setup(element("body", {}, [details, hidden]));
  let snapshot = await send("snapshot", {});
  assert.match(snapshot.v.text, /button "More" collapsed/);
  assert.doesNotMatch(snapshot.v.text, /Hidden/);
  details.open = true;
  snapshot = await send("snapshot", {});
  assert.match(snapshot.v.text, /button "More" expanded/);
});

test("press normalizes keyboard aliases and modifiers in dispatched events", async () => {
  const field = element("input", { id: "field" });
  field.value = "";
  const events = [];
  field.dispatchEvent = (event) => { events.push(event); return true; };
  const { window, send } = setup(element("body", {}, [field]));
  window.KeyboardEvent = class { constructor(type, init) { this.type = type; Object.assign(this, init); } };
  assert.equal((await send("act", { action: "press", selector: "#field", value: "Control+Space" })).ok, true);
  assert.equal(events[0].key, " ");
  assert.equal(events[0].code, "Space");
  assert.equal(events[0].ctrlKey, true);
  events.length = 0;
  assert.equal((await send("act", { action: "press", selector: "#field", value: "Alt+Esc" })).ok, true);
  assert.equal(events[0].key, "Escape");
  assert.equal(events[0].altKey, true);
});
