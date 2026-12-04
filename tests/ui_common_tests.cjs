// tests/ui_common_tests.cjs: the shared focus primitives (web/ui_common.js, window.EvoUI) and the tablists that use them, in node
// (no browser). node tests/ui_common_tests.cjs  (exit 0 = pass; CI's "web ui" job)
//   - the predicates: which keys a focused control owns (ownsKey), when a field takes every key (typingIn), a keyboard's press
//     (keyboardFocused, pressedByKeyboard) and a pointer's (pointerBlur)
//   - tabIndexFor: Left / Right round the ends, Home / End, nothing else
//   - tabs(): a roving tabindex, the keys with the focus going along, wrapping, modified keys and other targets left alone, a
//     pointer's press releasing the focus and the keyboard's keeping it
//   - tabs() on a strip wider than its drawer (the owner's unreachable Steering tab, PR #113): a vertical wheel scrolls it
//     sideways (and only then takes the wheel), the selected tab kept in view without see-sawing (a tab nearly as wide as the
//     strip, one wider), a resize keeps it in view, the edge fades, and no fade over a keyboard's focus (ui_common.css)
//   - returnPoint(): the focus back to a keyboard opener, only when the keyboard closes
//   - both pages' dashboards (web/dashboard.js: Classic; web/ocean_dash.js: the Ocean) on a small DOM, the same assertions for
//     both: the UI parity plan's U37 (Classic's tabs had no keys and blurred on every press)
//   - Classic's setup sheet as web/renderer.js builds and selects it (the page's script run whole on an auto DOM, up to its
//     module's load): built with one tab in the Tab order and only its panel shown, the keyboard's keys, a focused tab's Up not
//     a speed key, a pointer's press letting the focus go (then Up is), the stored tab at load (the review of PR #89)
//   - both pages load ui_common.js (and its stylesheet) before the scripts that use it
// The browser's own behaviour (the ring itself, real focus heuristics, both setup sheets' tabs on the real pages) is in
// tests/ui_parity_browser.mjs's S2 cases (their shots' expectations); the Ocean page's setup sheet and tab keys with its
// whole key router in tests/ocean_turbo_handoff.js (pageSetupTabs, pageTabKeys).
"use strict";
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const WEB = path.join(__dirname, "..", "web");

let fails = 0, checks = 0;
function ok(cond, what, info) {
  checks++;
  if (!cond) { fails++; console.log("  FAIL " + what + (info !== undefined ? "  " + JSON.stringify(info).slice(0, 500) : "")); }
  else console.log("  ok   " + what);
}
function section(name) { console.log("== " + name); }

/* ---------------- a small DOM: elements, bubbling events, focus with a keyboard / pointer modality ----------------
 * auto (a whole page's script, web/renderer.js): an id asked for is made on first use, as the page's HTML would have it, and
 * so is an element's child asked for by a simple selector; a selector the DOM does not know matches nothing; a canvas gives a context that takes every call */
function makeDom(opts) {
  opts = opts || {};
  const byId = new Map(), errors = [];
  const doc = { activeElement: null, modality: "pointer", _ls: {} };
  function fire(n, ev) {
    ev.currentTarget = n;
    for (const f of (n._ls[ev.type] || []).slice()) { try { f.call(n, ev); } catch (e) { errors.push(String(e && e.stack || e)); } }
  }
  class Ev {
    constructor(type, o) { Object.assign(this, { type, bubbles: !!(o && o.bubbles), defaultPrevented: false, target: null, stopped: false }, o || {}); }
    preventDefault() { this.defaultPrevented = true; }
    stopPropagation() { this.stopped = true; }
  }
  const parse = (s) => { const m = /^([a-z0-9]*)((?:[.#][\w-]+)*)$/i.exec(s.trim()); if (!m) throw new Error("the test DOM has no selector " + s);
    return { tag: m[1].toUpperCase(), cls: (m[2].match(/\.[\w-]+/g) || []).map((x) => x.slice(1)), id: ((m[2].match(/#[\w-]+/) || ["#"])[0]).slice(1) }; };
  const hit0 = (e, p) => (!p.tag || e.tagName === p.tag) && (!p.id || e.id === p.id) && p.cls.every((c) => e._cls.has(c));
  const hit = (e, p) => (p ? hit0(e, p) : false);
  const parseQ = (s) => { try { return parse(s); } catch (x) { if (opts.auto) return null; throw x; } };
  const any = () => new Proxy(function () {}, { get: (t, k) => (k === Symbol.toPrimitive ? () => 0 : k === "width" ? 0 : any()), apply: () => any(), set: () => true });
  function* walk(e) { for (const c of e.children) { yield c; yield* walk(c); } }
  class El {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase(); this.children = []; this.parentNode = null; this.attrs = {}; this.dataset = {}; this._ls = {};
      this._cls = new Set(); this._id = ""; this._text = ""; this.hidden = false; this.type = ""; this.tabIndex = this.tagName === "BUTTON" ? 0 : -1;
      this.style = { setProperty() {}, removeProperty() {} }; this.scrollTop = 0; this.clientWidth = 800; this.clientHeight = 600; this.isContentEditable = false;
      this.value = ""; this.checked = false; this.disabled = false; this.options = []; this.offsetWidth = 0; this.offsetHeight = 0; this.title = "";
    }
    get id() { return this._id; } set id(v) { this._id = String(v); byId.set(this._id, this); }
    get className() { return Array.from(this._cls).join(" "); } set className(v) { this._cls = new Set(String(v).split(/\s+/).filter(Boolean)); }
    get classList() { const s = this._cls; return { add: (...c) => c.forEach((x) => s.add(x)), remove: (...c) => c.forEach((x) => s.delete(x)),
      toggle: (c, on) => { if (on === undefined) on = !s.has(c); if (on) s.add(c); else s.delete(c); return !!on; }, contains: (c) => s.has(c) }; }
    get textContent() { return this._text + this.children.map((c) => c.textContent).join(""); }
    set textContent(v) { this.children = []; this._text = String(v); }
    set innerHTML(v) {   /* flat: the elements in it, by tag and class */
      this.children = []; this._text = "";
      for (const m of String(v).matchAll(/<([a-z][\w-]*)([^>]*)>/gi)) { const c = new El(m[1]), cl = /\sclass=(['"])(.*?)\1/.exec(m[2]); if (cl) c.className = cl[2]; this.appendChild(c); }
    }
    get innerHTML() { return ""; }
    get firstChild() { return this.children[0] || null; }
    appendChild(c) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; this.children.push(c); return c; }
    removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentNode = null; return c; }
    remove() { if (this.parentNode) this.parentNode.removeChild(this); }
    setAttribute(k, v) { this.attrs[k] = String(v); if (k === "id") this.id = v; }
    removeAttribute(k) { delete this.attrs[k]; }
    hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k); }
    append(...cs) { for (const c of cs) if (typeof c === "object") this.appendChild(c); else this._text += String(c); }
    insertBefore(c, ref) { if (!ref) return this.appendChild(c); if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; this.children.splice(Math.max(0, this.children.indexOf(ref)), 0, c); return c; }
    get firstElementChild() { return this.children[0] || null; }
    get lastChild() { return this.children[this.children.length - 1] || null; }
    get nextElementSibling() { const p = this.parentNode; return p ? p.children[p.children.indexOf(this) + 1] || null : null; }
    scrollIntoView() {}
    insertAdjacentHTML() {}
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; }
    addEventListener(t, f) { (this._ls[t] = this._ls[t] || []).push(f); }
    removeEventListener(t, f) { const l = this._ls[t] || [], i = l.indexOf(f); if (i >= 0) l.splice(i, 1); }
    dispatchEvent(ev) {
      if (!ev.target) ev.target = this;
      for (let n = this; n; n = ev.bubbles && !ev.stopped ? n.parentNode : null) fire(n, ev);
      if (ev.bubbles && !ev.stopped) { fire(doc, ev); fire(win, ev); }
      return !ev.defaultPrevented;
    }
    focus() { doc.activeElement = this; }
    blur() { if (doc.activeElement === this) doc.activeElement = null; }
    matches(sel) {
      if (sel === ":focus-visible") return doc.activeElement === this && doc.modality === "keyboard";
      return sel.split(",").some((s) => hit(this, parseQ(s)));
    }
    querySelector(sel) {
      const p = parseQ(sel); for (const e of walk(this)) if (hit(e, p)) return e;
      if (!opts.auto || !p) return null;
      const c = new El(p.tag || "div"); if (p.cls.length) c.className = p.cls.join(" "); if (p.id) c.id = p.id;   /* (auto: the page's own child, made on use) */
      return this.appendChild(c);
    }
    querySelectorAll(sel) { const p = parseQ(sel), o = []; for (const e of walk(this)) if (hit(e, p)) o.push(e); return o; }
    closest(sel) { for (let n = this; n; n = n.parentNode) if (n.matches && n.matches(sel)) return n; return null; }
    contains(n) { for (; n; n = n.parentNode) if (n === this) return true; return false; }
    getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
    getContext() { return opts.auto ? any() : null; }
    click(detail) { this.dispatchEvent(new Ev("click", { bubbles: true, detail: detail === undefined ? 0 : detail })); }
  }
  const body = new El("body"), win = { _ls: {} };
  const madeOnUse = (id) => { const e = new El(/^(seed|population|cpfile)$/.test(id) ? "input" : /canvas|scene3d|inetc|iportrait/.test(id) ? "canvas" : "div"); e.id = id; body.appendChild(e); return e; };
  Object.assign(doc, { body, documentElement: body, head: new El("head"), createElement: (t) => new El(t), createTextNode: (t) => { const e = new El("#text"); e._text = String(t); return e; },
                       getElementById: (id) => byId.get(id) || (opts.auto ? madeOnUse(id) : null),
                       querySelector: (s) => body.querySelector(s), querySelectorAll: (s) => body.querySelectorAll(s),
                       addEventListener: (t, f) => { (doc._ls[t] = doc._ls[t] || []).push(f); }, removeEventListener() {}, hidden: false, fonts: { ready: Promise.resolve() } });
  win.addEventListener = (t, f) => { (win._ls[t] = win._ls[t] || []).push(f); };
  win.removeEventListener = () => {};
  /* the keyboard: a key where the focus is (else the body), bubbling to the window; a pointer: a press on the element */
  function key(k, o) {
    doc.modality = "keyboard";
    const t = doc.activeElement || body, ev = new Ev("keydown", Object.assign({ key: k, bubbles: true, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false }, o || {}));
    t.dispatchEvent(ev);
    if (!ev.defaultPrevented && t.tagName === "BUTTON" && (k === "Enter" || k === " ")) t.click(0);
    return ev;
  }
  function pointer(e) { doc.modality = "pointer"; e.focus(); e.click(1); }   /* (Chrome focuses a pressed button; :focus-visible does not match) */
  function tabTo(e) { doc.modality = "keyboard"; e.focus(); }
  return { doc, win, El, Ev, errors, key, pointer, tabTo, body, make(tag, id, parent) { const e = new El(tag); if (id) e.id = id; (parent || body).appendChild(e); return e; } };
}

function load(files, ctx) {
  vm.createContext(ctx);
  for (const f of files) vm.runInContext(typeof f === "string" ? fs.readFileSync(path.join(WEB, f), "utf8") : f.src, ctx, { filename: typeof f === "string" ? f : f.name });
  return ctx;
}
const UI = load(["ui_common.js"], { console }).EvoUI;   /* (no window: it registers on globalThis, as in node) */
{
  const old = { genomeVersion: 1, biasGenes: false, targetFood: 17 };
  const fresh = UI.freshGenomeConfig(old);
  ok(old.genomeVersion === 1 && !old.biasGenes && fresh !== old && fresh.targetFood === 17 &&
     fresh.genomeVersion === 2 && fresh.brainEvalVersion === 2 && fresh.biasGenes &&
     fresh.hiddenNeurons === 12 && fresh.weightMutationMode === "saturating",
     "fresh policy replaces legacy policy without mutating the source recipe");
  ok(UI.genomeLabel(old) === "Genome v1 — legacy" && UI.genomeLabel({}) === "Genome v1 — legacy" &&
     UI.genomeLabel(fresh) === "Genome v2", "labels follow the running policy, including silent legacy headers");
}

section("the module");
ok(UI && ["keyboardFocused", "pressedByKeyboard", "pointerBlur", "typingIn", "ownsKey", "tabIndexFor", "tabs", "returnPoint"].every((k) => typeof UI[k] === "function"),
   "ui_common.js registers EvoUI with its eight primitives, without a window (globalThis)");

section("typingIn: a focused field takes every key");
{
  const D = makeDom(), inp = (type) => { const e = new D.El("input"); e.type = type; return e; };
  for (const t of ["text", "number", "search", "email", "password", "url", "tel", "", "date"]) ok(UI.typingIn(inp(t)), "input type " + JSON.stringify(t) + ": typing");
  for (const t of ["checkbox", "radio", "range", "button", "submit", "reset", "color", "file", "image", "CHECKBOX"]) ok(!UI.typingIn(inp(t)), "input type " + t + ": not typing (its keys are ownsKey's)");
  ok(UI.typingIn(new D.El("textarea")) && UI.typingIn(new D.El("select")), "a text area and a select: typing");
  const ce = new D.El("div"); ce.isContentEditable = true;
  ok(UI.typingIn(ce) && !UI.typingIn(new D.El("div")) && !UI.typingIn(new D.El("button")), "editable text: typing; a plain element or a button: not");
  ok(!UI.typingIn(null) && !UI.typingIn(undefined) && !UI.typingIn({}) && !UI.typingIn(D.doc), "no target, or one without a tag (the document): not typing");
}

section("ownsKey: the keys a focused control acts on itself");
{
  const D = makeDom(), mk = (tag, type, role) => { const e = new D.El(tag); if (type) e.type = type; if (role) e.setAttribute("role", role); return e; };
  const btn = mk("button"), tab = mk("button", "", "tab"), link = mk("a"), range = mk("input", "range"), box = mk("input", "checkbox"), radio = mk("input", "radio"), text = mk("input", "text");
  const PRESS = [" ", "Spacebar", "Enter"], ARROWS = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"];
  ok(PRESS.every((k) => UI.ownsKey(btn, k)) && !ARROWS.some((k) => UI.ownsKey(btn, k)) && !["Home", "End", "f", "t", "?", "Escape"].some((k) => UI.ownsKey(btn, k)),
     "a button: Space / Enter only (its arrows, Home, End and letters stay the page's)");
  ok(PRESS.every((k) => UI.ownsKey(tab, k)) && ARROWS.every((k) => UI.ownsKey(tab, k)) && UI.ownsKey(tab, "Home") && UI.ownsKey(tab, "End") &&
     !["f", "g", "PageUp", "Escape", "Tab"].some((k) => UI.ownsKey(tab, k)), "a tab: Space / Enter, the four arrows, Home and End (the tablist moves on them); letters stay shortcuts");
  ok(UI.ownsKey(link, "Enter") && !UI.ownsKey(link, " ") && !UI.ownsKey(link, "ArrowRight"), "a link: Enter only");
  ok(ARROWS.concat(["PageUp", "PageDown", "Home", "End"]).every((k) => UI.ownsKey(range, k)) && !UI.ownsKey(range, " ") && !UI.ownsKey(range, "Enter") && !UI.ownsKey(range, "v"),
     "a slider: the arrows, Page Up / Down, Home and End; not Space, Enter or a letter");
  ok(PRESS.every((k) => UI.ownsKey(box, k)) && PRESS.every((k) => UI.ownsKey(radio, k)) && !UI.ownsKey(box, "ArrowUp") && !UI.ownsKey(box, "l"),
     "a switch (checkbox) and a radio: Space / Enter; not arrows or letters");
  ok(!UI.ownsKey(text, "a") && !UI.ownsKey(mk("div"), " ") && !UI.ownsKey(null, " ") && !UI.ownsKey(D.doc, " "),
     "a text field owns no key here (typingIn takes them all), nor does a plain element, nothing, or the document");
}

section("keyboardFocused / pressedByKeyboard / pointerBlur");
{
  const D = makeDom(), b = D.make("button", "b");
  D.tabTo(b);
  ok(UI.keyboardFocused(b) && UI.pressedByKeyboard(b, { detail: 1 }), "focused by the keyboard: its ring shows; a press then is the keyboard's");
  UI.pointerBlur(b);
  ok(D.doc.activeElement === b, "pointerBlur keeps a keyboard focus");
  D.doc.modality = "pointer";
  ok(!UI.keyboardFocused(b) && !UI.pressedByKeyboard(b, { detail: 1 }) && UI.pressedByKeyboard(b, { detail: 0 }) && !UI.pressedByKeyboard(b, null),
     "a pointer's focus: no ring; a click with detail 0 (Enter / Space on a button, no pointer) still counts as the keyboard's");
  UI.pointerBlur(b);
  ok(D.doc.activeElement === null, "pointerBlur lets a pointer's focus go");
  ok(!UI.keyboardFocused(null) && !UI.keyboardFocused({}), "nothing, or an object without matches: not focused");
  UI.pointerBlur(null); UI.pointerBlur({});
  ok(true, "pointerBlur of nothing, or of an object without blur, does nothing (no throw)");
}

section("tabIndexFor: Left / Right round the ends, Home / End");
{
  const t = UI.tabIndexFor;
  ok(t("ArrowRight", 0, 4) === 1 && t("ArrowRight", 3, 4) === 0 && t("ArrowLeft", 0, 4) === 3 && t("ArrowLeft", 2, 4) === 1, "Right / Left, round both ends");
  ok(t("Home", 2, 4) === 0 && t("End", 1, 4) === 3 && t("Home", 0, 1) === 0 && t("End", 0, 1) === 0, "Home the first, End the last (one tab: itself)");
  ok(t("ArrowRight", -1, 4) === 0 && t("ArrowLeft", -1, 4) === 3, "none selected: Right the first, Left the last");
  ok(["ArrowUp", "ArrowDown", "PageUp", "Enter", " ", "a", "Tab"].every((k) => t(k, 1, 4) === -1), "Up, Down, Page, Enter, Space, letters, Tab: not a tab move (-1)");
  ok(t("ArrowRight", 0, 0) === -1 && t("Home", 0, 0) === -1, "no tabs: nothing");
}

section("tabs(): one tablist");
{
  const D = makeDom(), list = D.make("nav", "tl"), other = D.make("button", "other", list);
  list.setAttribute("role", "tablist");
  const ids = ["a", "b", "c", "d"], btn = {}, log = [];
  let cur = "a";
  const T = UI.tabs(list, { ids: () => ids, current: () => cur, button: (id) => btn[id] || null, select: (id) => { cur = id; log.push(id); T.mark(id); } });
  for (const id of ids) { const b = D.make("button", "tab-" + id, list); b.setAttribute("role", "tab"); btn[id] = b; T.bind(b, id); }
  T.mark("a");
  const state = () => ids.map((id) => (btn[id].getAttribute("aria-selected") === "true" ? "S" : "-") + btn[id].tabIndex).join(" ");
  ok(list.classList.contains("ui-tablist"), "the list is marked ui-tablist (ui-common.css: the ring inside the tab)");
  ok(state() === "S0 --1 --1 --1", "mark: aria-selected on the selected tab only, and only it in the Tab order (roving tabindex)", state());
  D.tabTo(btn.a);
  let ev = D.key("ArrowRight");
  ok(cur === "b" && D.doc.activeElement === btn.b && ev.defaultPrevented && state() === "--1 S0 --1 --1",
     "Right: the next tab selected, the focus with it, the key taken (preventDefault)", { cur, state: state() });
  D.key("End");
  ok(cur === "d" && D.doc.activeElement === btn.d, "End: the last");
  D.key("ArrowRight");
  ok(cur === "a" && D.doc.activeElement === btn.a, "Right on the last: round to the first");
  D.key("ArrowLeft");
  ok(cur === "d" && D.doc.activeElement === btn.d, "Left on the first: round to the last");
  D.key("Home");
  ok(cur === "a" && D.doc.activeElement === btn.a && state() === "S0 --1 --1 --1", "Home: the first; the roving tabindex follows", state());
  const n0 = log.length;
  for (const k of ["ArrowUp", "ArrowDown", "a", "Tab", "PageDown"]) { ev = D.key(k); if (ev.defaultPrevented) break; }
  ok(log.length === n0 && !ev.defaultPrevented && cur === "a", "Up, Down, a letter, Tab, Page Down: no move, the key left to the page (not prevented)");
  ev = D.key("ArrowRight", { altKey: true });
  const e2 = D.key("ArrowRight", { ctrlKey: true }), e3 = D.key("ArrowLeft", { metaKey: true });
  ok(cur === "a" && !ev.defaultPrevented && !e2.defaultPrevented && !e3.defaultPrevented, "Alt / Ctrl / Meta + an arrow: the browser's or the system's (no move, not prevented)");
  D.tabTo(other);
  ev = D.key("ArrowRight");
  ok(cur === "a" && !ev.defaultPrevented, "an arrow from a non-tab element inside the list: not the tablist's");
  /* presses */
  D.tabTo(btn.c);
  D.key("Enter");
  ok(cur === "c" && D.doc.activeElement === btn.c, "Enter on a focused tab (the keyboard's press): it is selected and keeps the focus");
  D.tabTo(btn.b);
  D.key(" ");
  ok(cur === "b" && D.doc.activeElement === btn.b, "Space on a focused tab: the same");
  D.pointer(btn.d);
  ok(cur === "d" && D.doc.activeElement === null && state() === "--1 --1 --1 S0", "a pointer's press: selected, and the focus let go (Space and the page's keys work again)", state());
  ok(D.errors.length === 0, "no listener threw", D.errors.slice(0, 2));
}
{
  /* a list whose ids change between presses (asked each time), and a select that does not mark */
  const D = makeDom(), list = D.make("nav"), btn = {}, ids = ["x", "y"];
  let cur = "x";
  const T = UI.tabs(list, { ids: () => ids, current: () => cur, button: (id) => btn[id] || null, select: (id) => { cur = id; } });
  const add = (id) => { const b = D.make("button", id, list); b.setAttribute("role", "tab"); btn[id] = b; T.bind(b, id); };
  ids.forEach(add);
  D.tabTo(btn.x);
  ids.push("z"); add("z");
  D.key("End");
  ok(cur === "z" && D.doc.activeElement === btn.z, "ids() asked at each press: a tab added later is reached");
  ids.splice(0, 3, "y"); cur = "gone";
  D.tabTo(btn.y);
  D.key("ArrowRight");
  ok(cur === "y", "the current id not among the ids (removed): Right selects the first");
}

section("tabs(): a strip wider than its drawer (a mouse's wheel, the selected tab in view, the fades)");
{
  /* geometry the small DOM lacks: a 400 px row of tabs in a strip cw px wide; scrollLeft clamps and fires scroll, as a browser's */
  const D = makeDom(); load(["ui_common.js"], { console, window: D.win });   /* (a window, for the resize listener: it registers there) */
  const U = D.win.EvoUI;
  const list = D.make("nav", "wide"), widths = { a: 60, b: 60, c: 80, d: 140, e: 60 }, ids = Object.keys(widths), btn = {}, off = {};
  list.setAttribute("role", "tablist");
  let total = 0; for (const id of ids) { off[id] = total; total += widths[id]; }
  let sl = 0, cw = 100, cur = "a", gone = false;   /* gone: the strip display:none (no layout: every width 0) */
  const clamp = (v) => Math.max(0, Math.min(total - cw, v));
  Object.defineProperty(list, "scrollWidth", { get: () => (gone ? 0 : total) });
  Object.defineProperty(list, "clientWidth", { get: () => (gone ? 0 : cw), set: (v) => { cw = v; sl = clamp(sl); } });
  Object.defineProperty(list, "scrollLeft", { get: () => sl, set: (v) => { const n = clamp(v); if (n !== sl) { sl = n; list.dispatchEvent(new D.Ev("scroll")); } } });
  list.getBoundingClientRect = () => ({ left: 0, right: cw, width: cw, top: 0, bottom: 30, height: 30 });
  const T = U.tabs(list, { ids: () => ids, current: () => cur, button: (id) => btn[id] || null, select: (id) => { cur = id; T.mark(id); } });
  for (const id of ids) {
    const b = D.make("button", "w-" + id, list); b.setAttribute("role", "tab"); btn[id] = b; T.bind(b, id);
    b.getBoundingClientRect = () => ({ left: off[id] - sl, right: off[id] - sl + widths[id], width: widths[id], top: 0, bottom: 30, height: 30 });
  }
  const at = (id) => [off[id] - sl, off[id] - sl + widths[id]], whole = (id) => at(id)[0] >= 0 && at(id)[1] <= cw;
  const fades = () => (list.classList.contains("ui-more-l") ? "L" : "-") + (list.classList.contains("ui-more-r") ? "R" : "-");
  const wheel = (o) => { const ev = new D.Ev("wheel", Object.assign({ deltaX: 0, deltaY: 0, deltaMode: 0, ctrlKey: false }, o)); list.dispatchEvent(ev); return ev; };
  const resize = () => { for (const f of D.win._ls.resize || []) f({ type: "resize" }); };
  T.mark("a");
  ok(sl === 0 && fades() === "-R", "overflowing, at its start: the right edge fades (more there)", { sl, fades: fades() });
  let ev = wheel({ deltaY: 100 });
  ok(sl === 100 && ev.defaultPrevented && fades() === "LR", "a vertical wheel scrolls it sideways and takes the wheel; both edges fade", { sl, fades: fades() });
  ev = wheel({ deltaY: 3, deltaMode: 1 });
  ok(sl === 148 && ev.defaultPrevented, "a wheel in lines: 16 px a line", { sl });
  ev = wheel({ deltaY: 100, ctrlKey: true });
  const e2 = wheel({ deltaX: 50, deltaY: 10 });
  ok(sl === 148 && !ev.defaultPrevented && !e2.defaultPrevented, "Ctrl + wheel (zoom) and a sideways-first wheel: left to the browser", { sl });
  ev = wheel({ deltaY: 1000 });
  const e3 = wheel({ deltaY: 10 });
  ok(sl === 300 && ev.defaultPrevented && !e3.defaultPrevented && fades() === "L-", "at its end: the wheel goes back to the page; only the left edge fades", { sl, fades: fades() });
  btn.c.click();
  const c1 = sl; T.mark("c"); const c2 = sl; T.mark("c");
  ok(cur === "c" && whole("c") && c1 === c2 && sl === c2, "a tab nearly as wide as the strip: shown whole, and marking it again moves nothing (no see-saw)", { c1, c2, sl, at: at("c") });
  btn.d.click();
  const d1 = sl; T.mark("d");
  ok(cur === "d" && at("d")[0] === 0 && sl === d1, "a tab wider than the strip: its start at the strip's start, every time", { d1, sl, at: at("d") });
  btn.b.click();
  ok(whole("b") && at("b")[0] >= 20, "a click on a tab at the far left: shown whole, clear of the fade", { sl, at: at("b") });
  list.clientWidth = 70;
  ok(!whole("b"), "(the drawer narrows: b now cut at the right)", { sl, at: at("b") });
  resize();
  ok(whole("b") && fades() === "LR", "a window resize shows the selected tab again (the Ocean's sheet becoming a 400 px drawer)", { sl, at: at("b"), fades: fades() });
  const s0 = sl, cur0 = cur;
  cur = "removed"; resize();
  const sGone = sl; cur = cur0;
  gone = true; resize();
  const fGone = fades(); gone = false;
  const bHidden = btn.e.getBoundingClientRect; btn.e.getBoundingClientRect = () => ({ left: 0, right: 0, width: 0, height: 0, top: 0, bottom: 0 });
  cur = "e"; resize(); const sHidden = sl; cur = cur0; btn.e.getBoundingClientRect = bHidden;
  ok(sGone === s0 && fGone === "--" && sHidden === s0 && D.errors.length === 0,
     "a resize with the current tab removed, with the strip hidden (display:none), or with a tab that has no box: nothing moves, nothing throws",
     { s0, sGone, fGone, sHidden });
  resize();
  list.clientWidth = 1000;
  resize();
  ev = wheel({ deltaY: 100 });
  ok(sl === 0 && fades() === "--" && !ev.defaultPrevented, "a strip that fits: no fades, and the wheel is the page's", { sl, fades: fades() });
  const css = fs.readFileSync(path.join(WEB, "ui_common.css"), "utf8");
  const iFade = Math.max(...[".ui-tablist.ui-more-r {", ".ui-tablist.ui-more-l {", ".ui-tablist.ui-more-l.ui-more-r {"].map((s) => css.indexOf(s)));
  const mF = /\.ui-tablist\.ui-more-l:has\(:focus-visible\),\s*\.ui-tablist\.ui-more-r:has\(:focus-visible\)\s*\{([^}]*)\}/.exec(css);
  const body = mF ? mF[1] : "";
  ok(iFade >= 0 && mF && mF.index > iFade && /(^|[;\s])-webkit-mask-image:\s*none/.test(body) && /(^|[;\s])mask-image:\s*none/.test(body),
     "ui_common.css: no fade under a keyboard's ring (:has(:focus-visible), not :focus-within, which a mouse's press also sets); after all three fade rules, equal or higher specificity",
     { iFade, at: mF && mF.index });
  const fb = /@supports\s+not\s+selector\(\s*:has\(:focus-visible\)\s*\)\s*\{\s*\.ui-tablist\.ui-more-l:focus-within,\s*\.ui-tablist\.ui-more-r:focus-within\s*\{([^}]*)\}\s*\}/.exec(css);
  ok(fb && fb.index > iFade && /(^|[;\s])-webkit-mask-image:\s*none/.test(fb[1]) && /(^|[;\s])mask-image:\s*none/.test(fb[1]),
     "ui_common.css: a browser without :has() (Firefox 89-120, inside the documented floor) falls back to :focus-within", { at: fb && fb.index });
  ok(D.errors.length === 0, "no listener threw", D.errors.slice(0, 2));
}

section("returnPoint(): the focus back where the keyboard opened from");
{
  const D = makeDom(), opener = D.make("button", "opener"), inside = D.make("button", "inside"), R = UI.returnPoint();
  D.tabTo(opener); R.set(opener); inside.focus();
  ok(R.get() === opener, "set: the keyboard's opener remembered");
  const back = R.restore(true);
  ok(back === opener && D.doc.activeElement === opener && R.get() === null, "restore(true), a keyboard's close: the focus back on the opener, and it is forgotten");
  R.set(opener); inside.focus();
  R.restore(false);
  ok(D.doc.activeElement === inside && R.get() === null, "restore(false), a pointer's close: the focus stays, the opener forgotten");
  R.set(null); inside.focus();
  ok(R.restore(true) === null && D.doc.activeElement === inside, "opened by a pointer (set(null)): a keyboard's close moves no focus");
  R.set(opener); R.set(inside); opener.focus();
  R.restore(true);
  ok(D.doc.activeElement === inside, "each opening replaces the opener (the last one gets the focus)");
  R.set(undefined);
  ok(R.get() === null && R.restore(true) === null, "set(undefined) is set(null)");
}

/* ---------------- both pages' dashboards on the small DOM ---------------- */
const CHARTS = `(function () {
  function Chart(box, kind) { this.box = box; this.kind = kind; }
  Chart.prototype.draw = function (d) { this.data = d; };
  var base = { T: { series: ["#1", "#2", "#3", "#4", "#5", "#6", "#7", "#8"], other: "#9" }, Chart: Chart,
               esc: function (s) { return String(s); }, fmtTime: function (s) { return s + " s"; }, seq: function () { return "#0"; }, alpha: function (c) { return c; } };
  window.EvoCharts = new Proxy(base, { get: function (t, k) { return k in t ? t[k] : function () { return ""; }; } });
})();`;
function bootDash(kind) {
  const D = makeDom();
  for (const [id, tag] of [["dash", "div"], ["dashbtn", "button"], ["dgrid", "div"], ["dnote", "p"], ["dcsv", "button"], ["dtree", "button"], ["dclose", "button"]]) D.make(tag, id);
  const tl = D.make("nav", "dtabs", D.doc.getElementById("dash"));
  tl.setAttribute("role", "tablist");
  D.doc.getElementById("dash").hidden = true;
  const timers = [];
  const ctx = { console, Math, JSON, Object, Array, Number, String, Float64Array, Float32Array, Int32Array, Uint8Array, Uint32Array, Map, Set, Proxy, Error, isFinite, Infinity, NaN,
                document: D.doc, performance: { now: () => 0 }, setInterval: (f) => { timers.push(f); return timers.length; }, clearInterval() {}, setTimeout: () => 0, clearTimeout() {},
                URL, Blob: function () {} };
  Object.assign(ctx, { addEventListener: D.win.addEventListener, removeEventListener: D.win.removeEventListener });
  ctx.window = ctx; ctx.globalThis = ctx;
  D.win.addEventListener = ctx.addEventListener;
  const files = kind === "classic" ? ["ui_common.js", "dash_data.js", { name: "charts_stub.js", src: CHARTS }, "dashboard.js"]
                                   : ["ui_common.js", { name: "charts_stub.js", src: CHARTS }, "ocean_dash.js"];
  load(files, ctx);
  const api = kind === "classic" ? ctx.EvoDash : ctx.EvoOceanDash;
  if (kind === "classic") api.attach({ module: null, heap: () => new ArrayBuffer(8), actionNames: [], setDrawer() {}, runConfig: () => ({}), colourByBrain: () => false, setRecEvery() {} });
  else api.attach({ depth: () => 240, familyColor: () => 0, wiring: () => null, setDrawer() {}, onOpen() {}, setRecEvery() {} });
  return { D, api, tl };
}
for (const kind of ["classic", "ocean"]) {
  section("the dashboards' tabs: " + (kind === "classic" ? "Classic (web/dashboard.js)" : "the Ocean (web/ocean_dash.js)"));
  const { D, api, tl } = bootDash(kind);
  ok(!!api, (kind === "classic" ? "EvoDash" : "EvoOceanDash") + " registers with EvoUI loaded first");
  const tabs = tl.children, n = tabs.length;
  ok(n >= 4 && tabs.every((b, i) => b.tabIndex === (i === 0 ? 0 : -1)) && tabs[0].getAttribute("aria-selected") === "true",
     "before the first open: the tabs built, the first selected, only it in the Tab order");
  api.open();
  const sel = () => tabs.findIndex((b) => b.getAttribute("aria-selected") === "true");
  const roving = () => tabs.every((b, i) => b.tabIndex === (i === sel() ? 0 : -1));
  ok(n >= 4 && sel() === 0 && roving() && tabs.every((b) => b.getAttribute("role") === "tab" && b.type === "button"),
     "open: " + n + " tabs (role tab, type button), the first selected, only it in the Tab order", tabs.map((b) => [b.getAttribute("aria-selected"), b.tabIndex]));
  D.tabTo(tabs[0]);
  let ev = D.key("ArrowRight");
  ok(sel() === 1 && D.doc.activeElement === tabs[1] && ev.defaultPrevented && roving(), "Right: the next tab, the focus with it, the key taken; the roving tabindex follows");
  D.key("End");
  ok(sel() === n - 1 && D.doc.activeElement === tabs[n - 1], "End: the last tab");
  D.key("ArrowRight");
  ok(sel() === 0 && D.doc.activeElement === tabs[0], "Right on the last: round to the first");
  D.key("ArrowLeft");
  ok(sel() === n - 1 && D.doc.activeElement === tabs[n - 1], "Left on the first: round to the last");
  D.key("Home");
  ok(sel() === 0 && D.doc.activeElement === tabs[0] && roving(), "Home: the first");
  ev = D.key("ArrowUp");
  ok(sel() === 0 && !ev.defaultPrevented, "Up: no tab move, left to the page (whose router leaves a focused tab its arrows: EvoUI.ownsKey)");
  D.tabTo(tabs[2]);
  D.key("Enter");
  ok(sel() === 2 && D.doc.activeElement === tabs[2], "Enter on a focused tab: selected, the focus kept (before this, Classic blurred every press)");
  D.pointer(tabs[3]);
  ok(sel() === 3 && D.doc.activeElement === null && roving(), "a pointer's press: selected, the focus let go");
  api.close();
  ok(D.errors.length === 0, "no listener threw (the charts of every tab visited drew)", D.errors.slice(0, 2));
}

/* ---------------- Classic's setup sheet as web/renderer.js builds and selects it (the review of PR #89: the integration) ----------------
 * renderer.js run whole on the auto DOM, up to its module's load (EvoLoader.load never settles here): buildSettings() and the
 * sheet's EvoUI.tabs are top-level, so the tabs, their panels and the key router are the page's own. */
function bootClassic(storage) {
  const D = makeDom({ auto: true });
  const ls = new Map(Object.entries(storage || {}));
  const mq = (q) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  const ctx = { console, Math, JSON, Object, Array, Number, String, Boolean, Date, RegExp, Error, TypeError, RangeError, Map, Set, WeakMap, Promise, Proxy, Symbol, Reflect,
                Float64Array, Float32Array, Int32Array, Uint8Array, Uint8ClampedArray, Uint16Array, Uint32Array, Int8Array, Int16Array, ArrayBuffer, DataView,
                isFinite, isNaN, parseInt, parseFloat, Infinity, NaN, URL, URLSearchParams, encodeURIComponent, decodeURIComponent,
                document: D.doc,
                location: { search: "?guide=0&intro=0", href: "http://classic.test/web/index.html?guide=0&intro=0", pathname: "/web/index.html", origin: "http://classic.test" },
                localStorage: { getItem: (k) => (ls.has(k) ? ls.get(k) : null), setItem: (k, v) => ls.set(k, String(v)), removeItem: (k) => ls.delete(k) },
                matchMedia: mq, Image: function () { this.complete = false; }, requestAnimationFrame: () => 0, cancelAnimationFrame() {},
                setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {}, performance: { now: () => 0 },
                navigator: { hardwareConcurrency: 4, userAgent: "node", maxTouchPoints: 0 }, devicePixelRatio: 1, innerWidth: 1440, innerHeight: 900,
                crossOriginIsolated: false, Blob: function () {}, Event: D.Ev, CustomEvent: D.Ev,
                EVO_ASSETS: { st: "evo_boids.js", stWasm: "evo_boids.wasm", mt: "evo_boids_mt.js", mtWasm: "evo_boids_mt.wasm", worker: "worker.js", background: "rocks.jpg", three: "three.js" },
                EvoLoader: { load: () => new Promise(() => {}) } };
  ctx.addEventListener = D.win.addEventListener; ctx.removeEventListener = D.win.removeEventListener; ctx.dispatchEvent = () => true;
  ctx.window = ctx; ctx.self = ctx; ctx.globalThis = ctx;
  let threw = null;
  try { load(["ui_common.js", "renderer.js"], ctx); } catch (e) { threw = e; }
  return { D, ctx, ls, threw, el: (id) => D.doc.getElementById(id) };
}
section("Classic's setup sheet through web/renderer.js: built, the keyboard's keys, a pointer's press, the stored tab");
{
  const P = bootClassic();
  ok(!P.threw, "renderer.js runs on the small DOM up to its module's load", P.threw && String(P.threw.stack || P.threw).split("\n").slice(0, 4));
  if (!P.threw) {
    const tabs = () => P.el("tabs").children.filter((b) => b.getAttribute("role") === "tab");
    const sel = () => tabs().findIndex((b) => b.getAttribute("aria-selected") === "true");
    const roving = () => tabs().every((b, i) => b.tabIndex === (i === sel() ? 0 : -1));
    const shown = (b) => !P.el(b.getAttribute("aria-controls")).hidden;
    const n = tabs().length, speed = () => P.el("speedlabel").textContent;
    ok(n >= 5 && tabs()[0].id === "tab-run" && tabs().every((b) => b.type === "button" && /^panel-/.test(b.getAttribute("aria-controls") || "")),
       "built: " + n + " tabs (buttons, role tab, each controlling its panel), Run first", tabs().map((b) => [b.id, b.type, b.getAttribute("aria-controls")]));
    ok(sel() === 0 && roving() && tabs().filter(shown).length === 1 && shown(tabs()[0]),
       "  no stored tab: Run selected, only it in the Tab order, only its panel shown", tabs().map((b) => [b.id, b.getAttribute("aria-selected"), b.tabIndex, shown(b)]));
    P.D.tabTo(tabs()[0]);
    const spd0 = speed();
    let ev = P.D.key("ArrowRight");
    ok(sel() === 1 && P.D.doc.activeElement === tabs()[1] && ev.defaultPrevented && roving() && shown(tabs()[1]) && !shown(tabs()[0]) &&
       P.ls.get("evo_boids.tab") === tabs()[1].id.slice(4),
       "Right: the next tab selected, focused, its panel shown, stored; the roving tabindex follows", [sel(), P.ls.get("evo_boids.tab")]);
    P.D.key("End");
    ok(sel() === n - 1 && P.D.doc.activeElement === tabs()[n - 1] && roving() && shown(tabs()[n - 1]), "End: the last (it had Left / Right only before)");
    P.D.key("ArrowRight");
    ok(sel() === 0 && P.D.doc.activeElement === tabs()[0], "Right on the last: round to Run");
    P.D.key("ArrowLeft");
    ok(sel() === n - 1 && P.D.doc.activeElement === tabs()[n - 1], "Left on the first: round to the last");
    P.D.key("Home");
    ok(sel() === 0 && roving() && shown(tabs()[0]), "Home: the first");
    ev = P.D.key("ArrowUp");
    ok(sel() === 0 && speed() === spd0 && !ev.defaultPrevented, "Up on a focused tab: no tab move, and not the page's speed key (" + spd0 + ")");
    P.D.key("Enter");
    ok(sel() === 0 && P.D.doc.activeElement === tabs()[0], "Enter on a focused tab: it stays selected and keeps the focus");
    P.D.pointer(tabs()[2]);
    ok(sel() === 2 && P.D.doc.activeElement === null && roving() && shown(tabs()[2]), "a pointer's press: selected, its panel shown, the focus let go (it kept it before)");
    P.D.key("ArrowUp");
    ok(speed() !== spd0, "  then ArrowUp: the page's speed key, as the focus is nobody's (" + spd0 + " -> " + speed() + ")");
    ok(P.D.errors.length === 0, "no listener threw", P.D.errors.slice(0, 2));
  }
  const Q = bootClassic({ "evo_boids.tab": "food" });
  /* (the review of b442a92: a start-up that threw only with a stored tab skipped the check below and left the suite green) */
  ok(!Q.threw, "renderer.js runs with a stored tab (food) too", Q.threw && String(Q.threw.stack || Q.threw).split("\n").slice(0, 4));
  if (!Q.threw) {
    const tabs = Q.el("tabs").children.filter((b) => b.getAttribute("role") === "tab");
    ok(tabs.filter((b) => b.getAttribute("aria-selected") === "true").map((b) => b.id).join() === "tab-food" &&
       tabs.every((b) => b.tabIndex === (b.id === "tab-food" ? 0 : -1)) && !Q.el("panel-food").hidden && Q.el("panel-run").hidden,
       "the stored tab (food): selected at load, the only one in the Tab order, its panel shown");
  }
}

section("both pages load ui_common.js and its stylesheet before the scripts that use it");
for (const [page, users] of [["index.html", ["renderer.js", "dashboard.js"]], ["ocean.html", ["ocean.js", "ocean_dash.js", "ocean_readouts.js", "ocean_inspector.js", "ocean_display.js", "ocean_layers.js", "ocean_tour.js"]]]) {
  const html = fs.readFileSync(path.join(WEB, page), "utf8"), at = (s) => html.indexOf('<script src="' + s + '"></script>');
  const head = html.slice(0, html.indexOf("</head>"));
  ok(at("ui_common.js") > 0 && users.every((u) => at(u) > at("ui_common.js")) && html.split('<script src="ui_common.js"></script>').length === 2,
     page + ": ui_common.js once, before " + users.join(" and "));
  ok(/<link rel="stylesheet" href="ui_common\.css">/.test(head), page + ": ui_common.css linked in the head");
}
for (const f of ["ui_common.js", "ui_common.css"]) ok(fs.readFileSync(path.join(__dirname, "..", "wasm", "build_site.sh"), "utf8").indexOf("web/" + f) >= 0, "wasm/build_site.sh publishes web/" + f);

console.log((fails ? "FAILED " + fails + " of " : "all ") + checks + " checks" + (fails ? "" : " passed"));
process.exit(fails ? 1 : 0);
