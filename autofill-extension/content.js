// content.js — injected on demand (when the user clicks "Analyze & Fill") into
// the page and its frames. Exposes two functions the background worker calls:
//   window.__aiAutofill.collect() -> field descriptors for the AI
//   window.__aiAutofill.apply(answers) -> fills fields, resolves to count filled
// Injection can happen more than once per page, so everything is guarded.
//
// Handles native inputs/selects AND the custom widgets many forms use instead:
// ARIA radios (Google Forms), hidden-input styled radios, ARIA checkboxes and
// switches, and custom dropdowns (role=combobox / role=listbox, React-Select).

(() => {
  if (window.__aiAutofill) return;

  const MAX_FIELDS = 150;
  const MAX_TEXT = 120;
  const MAX_OPTIONS = 100;

  const SKIP_TYPES = new Set([
    "password", "hidden", "submit", "button", "file", "image", "reset",
    "search", "range", "color",
  ]);

  // Checkboxes the extension must never tick on the user's behalf.
  const CONSENT_RE =
    /agree|accept|consent|terms|condition|privacy|policy|gdpr|newsletter|subscri|marketing|promot|offers|opt.?in|remember me|keep me|stay signed|signed in/i;

  // Anything a user can answer. Used to detect "this container belongs to a
  // different question".
  const CONTROL_SEL =
    'input:not([type=hidden]), select, textarea, [role=radio], [role=checkbox], [role=switch], [role=combobox], [role=listbox], [aria-haspopup=listbox]';

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---------------------------------------------------------------- helpers

  const clean = (s, max = MAX_TEXT) =>
    String(s || "").replace(/\s+/g, " ").trim().slice(0, max);

  const same = (a, b) => clean(a, 500).toLowerCase() === clean(b, 500).toLowerCase();

  // Text of a node, minus form controls and any extra nodes in `exclude`.
  function textOf(node, exclude = []) {
    if (!node) return "";
    exclude.forEach((n) => n.setAttribute && n.setAttribute("data-aiaf-x", ""));
    const clone = node.cloneNode(true);
    exclude.forEach((n) => n.removeAttribute && n.removeAttribute("data-aiaf-x"));
    clone
      .querySelectorAll('[data-aiaf-x], input, select, textarea, option, [role=option], [role=listbox], script, style, svg')
      .forEach((n) => n.remove());
    return clean(clone.textContent, 300);
  }

  function byIds(el, attr) {
    const ids = (el.getAttribute(attr) || "").split(/\s+/).filter(Boolean);
    if (!ids.length) return "";
    const root = el.getRootNode();
    return clean(
      ids
        .map((id) => (root.getElementById ? root.getElementById(id) : document.getElementById(id)))
        .filter(Boolean)
        .map((n) => n.textContent)
        .join(" ")
    );
  }

  function labelsOf(el) {
    const out = el.labels ? Array.from(el.labels) : [];
    const wrap = el.closest && el.closest("label");
    if (wrap && !out.includes(wrap)) out.push(wrap);
    return out;
  }

  // Short label directly attached to a control.
  function ownLabel(el) {
    const viaLabelledBy = byIds(el, "aria-labelledby");
    if (viaLabelledBy) return viaLabelledBy;
    const t = labelsOf(el).map((l) => textOf(l)).filter(Boolean).join(" ");
    if (t) return clean(t);
    if (el.getAttribute("aria-label")) return clean(el.getAttribute("aria-label"));
    if (el.title) return clean(el.title);
    return "";
  }

  // Find the question that a control (or group of controls) answers by walking
  // up from their common container: its own text (minus the options), then the
  // element just before it. Stops before reaching another question's controls.
  function contextQuestion(els) {
    const first = els[0];

    const fs = first.closest("fieldset");
    if (fs && els.every((e) => fs.contains(e))) {
      const legend = fs.querySelector("legend");
      if (legend && textOf(legend)) return clean(textOf(legend), 200);
    }
    const group = first.closest('[role="radiogroup"], [role="group"]');
    if (group) {
      const t = byIds(group, "aria-labelledby") || clean(group.getAttribute("aria-label"));
      if (t) return clean(t, 200);
    }

    const mine = new Set(els);
    const exclude = [...els];
    els.forEach((e) => labelsOf(e).forEach((l) => { mine.add(l); exclude.push(l); }));
    const isMine = (c) => els.some((e) => e === c || e.contains(c) || c.contains(e));

    let p = first.parentElement;
    while (p && !els.every((e) => p.contains(e))) p = p.parentElement;

    for (let i = 0; i < 6 && p && p !== document.body && p !== document.documentElement; i++) {
      const others = Array.from(p.querySelectorAll(CONTROL_SEL)).filter((c) => !isMine(c));
      if (others.length) break; // this container holds a different question too

      const own = textOf(p, exclude);
      if (own.length >= 3) return clean(own, 200);

      const prev = p.previousElementSibling;
      if (prev && !prev.querySelector(CONTROL_SEL) && !prev.matches(CONTROL_SEL)) {
        const t = textOf(prev);
        if (t.length >= 3) return clean(t, 200);
      }
      p = p.parentElement;
    }
    return "";
  }

  // Fallback for browsers without Element.checkVisibility.
  function cssVisible(el, checkOpacity) {
    for (let n = el; n && n.nodeType === 1; n = n.parentElement || n.getRootNode().host) {
      const cs = getComputedStyle(n);
      if (cs.display === "none" || cs.visibility === "hidden" || cs.visibility === "collapse") return false;
      if (checkOpacity && parseFloat(cs.opacity) < 0.1) return false;
    }
    return true;
  }

  function checkVisible(el, checkOpacity) {
    if (typeof el.checkVisibility === "function") {
      return el.checkVisibility({
        checkOpacity, checkVisibilityCSS: true,
        opacityProperty: checkOpacity, visibilityProperty: true, // older names
      });
    }
    return cssVisible(el, checkOpacity);
  }

  // Is the element something a human can actually see on the page? This is
  // the main defence against pages that hide decoy fields to harvest data.
  function onPage(el, minSize) {
    const r = el.getBoundingClientRect();
    if (r.width < minSize || r.height < minSize) return false;
    const docW = Math.max(document.documentElement.scrollWidth, innerWidth);
    const docH = Math.max(document.documentElement.scrollHeight, innerHeight);
    const left = r.left + scrollX;
    const top = r.top + scrollY;
    if (left + r.width <= 0 || top + r.height <= 0) return false; // pushed off-screen
    if (left >= docW || top >= docH) return false;
    const cs = getComputedStyle(el);
    if (cs.clipPath && cs.clipPath !== "none" && /inset\(50%|circle\(0/.test(cs.clipPath)) return false;
    if (cs.clip && /rect\(0(px)?,? 0(px)?,? 0(px)?,? 0(px)?\)/.test(cs.clip)) return false;
    return true;
  }

  const seen = (el, min = 8) => checkVisible(el, true) && onPage(el, min);

  function isHumanVisible(el) {
    const type = (el.type || "").toLowerCase();
    if (type === "checkbox" || type === "radio") {
      // Styled toggles often hide the real input (opacity:0 or display:none)
      // and show a <label> instead. Accept if the input OR its label is seen.
      if (seen(el, 6)) return true;
      return labelsOf(el).some((l) => seen(l, 8));
    }
    return seen(el, 8);
  }

  // querySelectorAll that also descends into open shadow roots.
  function deepQueryAll(root, selector, out = []) {
    root.querySelectorAll(selector).forEach((n) => out.push(n));
    root.querySelectorAll("*").forEach((n) => {
      if (n.shadowRoot) deepQueryAll(n.shadowRoot, selector, out);
    });
    return out;
  }

  function hasValue(el) {
    if (el.tagName === "SELECT") return el.selectedIndex > 0;
    return String(el.value || "").trim() !== "";
  }

  const isDisabled = (el) =>
    el.disabled || el.readOnly || el.getAttribute("aria-disabled") === "true" || el.getAttribute("aria-readonly") === "true";

  // If the user is focused inside a form, only fill that form. Otherwise
  // consider the whole page.
  function scopeRoot() {
    let a = document.activeElement;
    while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
    const form = a && a.closest && a.closest("form");
    return form || document;
  }

  function fieldAttrs(el) {
    const d = {};
    for (const a of ["name", "id", "placeholder", "autocomplete", "inputmode", "pattern", "min", "max"]) {
      const v = clean(el.getAttribute(a));
      if (v) d[a] = v;
    }
    if (el.maxLength > 0) d.maxlength = el.maxLength;
    if (el.required || el.getAttribute("aria-required") === "true") d.required = true;
    const hint = byIds(el, "aria-describedby");
    if (hint) d.hint = hint;
    return d;
  }

  // ---------------------------------------------------- custom dropdowns

  const optionText = (o) =>
    clean(o.getAttribute("aria-label") || o.textContent || o.getAttribute("data-value"), 120);

  function listboxFor(el) {
    if (el.getAttribute("role") === "listbox") return el;
    const ids = `${el.getAttribute("aria-controls") || ""} ${el.getAttribute("aria-owns") || ""}`.split(/\s+/).filter(Boolean);
    const root = el.getRootNode();
    for (const id of ids) {
      const n = root.getElementById ? root.getElementById(id) : document.getElementById(id);
      if (n) return n;
    }
    return null;
  }

  // Options already in the DOM (Google Forms keeps them; React-Select doesn't).
  function knownOptions(el) {
    const lb = listboxFor(el);
    if (!lb) return [];
    return Array.from(lb.querySelectorAll('[role="option"]'))
      .filter((o) => o.getAttribute("aria-disabled") !== "true")
      .map(optionText)
      .filter((t) => t && !/^(choose|select|please select|--+|-)\b/i.test(t))
      .slice(0, MAX_OPTIONS);
  }

  // Has a custom dropdown already been answered?
  function comboHasValue(el) {
    if (el.tagName === "INPUT" && el.value.trim()) return true;
    const lb = listboxFor(el);
    if (lb) {
      const sel = lb.querySelector('[role="option"][aria-selected="true"]');
      if (sel && sel.getAttribute("data-value") !== "" && !/^(choose|select)/i.test(optionText(sel))) return true;
    }
    // React-Select & friends render the chosen value next to the input.
    let p = el.parentElement;
    for (let i = 0; i < 4 && p; i++, p = p.parentElement) {
      if (p.querySelector('[class*="singleValue"], [class*="single-value"], [class*="multiValue"], [class*="multi-value"]')) return true;
    }
    if (el.tagName === "BUTTON") {
      const t = clean(el.textContent);
      return !!t && !/^(select|choose|please|--|-)/i.test(t);
    }
    return false;
  }

  function visibleOptions(el) {
    const set = new Set();
    const lb = listboxFor(el);
    if (lb) lb.querySelectorAll('[role="option"]').forEach((o) => set.add(o));
    deepQueryAll(document, '[role="option"]').forEach((o) => set.add(o));
    return [...set].filter((o) => o.getAttribute("aria-disabled") !== "true" && checkVisible(o, true) && onPage(o, 2));
  }

  function bestOption(opts, value) {
    const v = clean(value, 500).toLowerCase();
    if (!v) return null;
    const texts = opts.map((o) => ({ o, t: optionText(o).toLowerCase(), d: clean(o.getAttribute("data-value"), 120).toLowerCase() }));
    return (
      texts.find((x) => x.t === v || x.d === v)?.o ||
      texts.find((x) => x.t.startsWith(v) || v.startsWith(x.t))?.o ||
      (v.length >= 3 ? texts.find((x) => x.t.includes(v))?.o : null) ||
      null
    );
  }

  function realClick(el) {
    const o = { bubbles: true, cancelable: true, composed: true, button: 0, view: window };
    el.dispatchEvent(new PointerEvent("pointerdown", o));
    el.dispatchEvent(new MouseEvent("mousedown", o));
    el.dispatchEvent(new PointerEvent("pointerup", o));
    el.dispatchEvent(new MouseEvent("mouseup", o));
    el.click();
  }

  const key = (el, k) =>
    el.dispatchEvent(new KeyboardEvent("keydown", { key: k, code: k, bubbles: true, cancelable: true, composed: true }));

  async function waitFor(fn, ms = 1500) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const r = fn();
      if (r) return r;
      await sleep(80);
    }
    return fn();
  }

  async function pickFromCombo(el, value) {
    el.focus?.();
    realClick(el);
    let opts = await waitFor(() => { const o = visibleOptions(el); return o.length ? o : null; }, 500);
    if (!opts) {
      key(el, "ArrowDown");
      opts = await waitFor(() => { const o = visibleOptions(el); return o.length ? o : null; }, 500);
    }
    let match = opts && bestOption(opts, value);

    // Searchable dropdowns: type to filter, then look again.
    if (!match && el.tagName === "INPUT") {
      nativeSet(el, String(value));
      el.dispatchEvent(new Event("input", { bubbles: true }));
      match = await waitFor(() => bestOption(visibleOptions(el), value), 1500);
      if (!match && !visibleOptions(el).length && !opts) {
        // A free-text autocomplete with no option list: keep the typed text.
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      }
    }

    if (match) {
      realClick(match);
      await sleep(120);
      return true;
    }

    // No suitable option: undo any typing and close the menu.
    if (el.tagName === "INPUT" && el.value) {
      nativeSet(el, "");
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }
    key(el, "Escape");
    return false;
  }

  // -------------------------------------------------------------- collect

  // index -> target. Kinds:
  //   text   { el }                  native input/textarea
  //   select { el }                  native <select>
  //   choice { opts:[{el,value}], checked() }   radio group (native or ARIA)
  //   toggle { el, checked() }       checkbox / switch (native or ARIA)
  //   combo  { el }                  custom dropdown
  let targets = [];

  function collect() {
    targets = [];
    const descriptors = [];
    const root = scopeRoot();
    const full = () => descriptors.length >= MAX_FIELDS;
    const add = (d, t) => {
      if (full()) return;
      d.index = targets.length;
      descriptors.push(d);
      targets.push(t);
    };

    // --- custom dropdowns first, so native loop can skip their inputs
    const combos = new Set();
    for (const el of deepQueryAll(root, '[role="combobox"], [aria-haspopup="listbox"], [role="listbox"]')) {
      if (el.tagName === "SELECT") continue;
      if (el.getAttribute("role") === "listbox" && (el.closest('[role="combobox"]') || deepQueryAll(document, `[aria-controls~="${CSS.escape(el.id || "_")}"]`).length)) continue;
      if (isDisabled(el) || !seen(el, 8)) continue;
      if (el.closest('[role="search"], search')) continue;
      combos.add(el);
      if (comboHasValue(el)) continue;
      const label = ownLabel(el) || contextQuestion([el]);
      const options = knownOptions(el);
      const d = { kind: "dropdown", label, ...fieldAttrs(el) };
      if (options.length) d.options = options;
      else d.note = "Options appear only when opened; answer with the option text you expect.";
      add(d, { kind: "combo", el });
    }

    // --- native fields
    const radioGroups = new Map();
    for (const el of deepQueryAll(root, "input, textarea, select")) {
      if (full()) break;
      if (combos.has(el) || [...combos].some((c) => c.contains(el))) continue;
      if (el.disabled || el.readOnly) continue;
      const tag = el.tagName.toLowerCase();
      const type = tag === "input" ? (el.type || "text").toLowerCase() : tag;
      if (SKIP_TYPES.has(type)) continue;
      if (el.closest('[role="search"], search')) continue;
      if (!isHumanVisible(el)) continue;

      if (type === "radio") {
        const owner = el.form || el.getRootNode();
        if (!radioGroups.has(owner)) radioGroups.set(owner, new Map());
        const byName = radioGroups.get(owner);
        const k = el.name || Symbol("unnamed");
        if (!byName.has(k)) byName.set(k, []);
        byName.get(k).push(el);
        continue;
      }

      if (type === "checkbox") {
        if (el.checked) continue; // never uncheck anything
        const label = ownLabel(el) || contextQuestion([el]);
        if (CONSENT_RE.test(label + " " + el.name + " " + el.id)) continue;
        add({ kind: "checkbox", label, ...fieldAttrs(el) }, { kind: "toggle", el, checked: () => el.checked });
        continue;
      }

      if (hasValue(el)) continue; // don't overwrite what's already there

      const label = ownLabel(el) || contextQuestion([el]);
      if (tag === "select") {
        const options = Array.from(el.options)
          .filter((o) => !o.disabled && o.value !== "")
          .slice(0, MAX_OPTIONS)
          .map((o) => ({ value: clean(o.value, 60), text: clean(o.text, 80) }));
        if (!options.length) continue;
        add({ kind: "select", label, options, ...fieldAttrs(el) }, { kind: "select", el });
      } else {
        add({ kind: "text", type, label, ...fieldAttrs(el) }, { kind: "text", el });
      }
    }

    for (const byName of radioGroups.values()) {
      for (const radios of byName.values()) {
        if (full() || radios.some((r) => r.checked)) continue;
        add(
          {
            kind: "radio-group",
            question: contextQuestion(radios),
            name: clean(radios[0].name),
            options: radios.map((r) => ({ value: clean(r.value, 60), text: ownLabel(r) })),
          },
          { kind: "choice", opts: radios.map((r) => ({ el: r, value: r.value, text: ownLabel(r) })), checked: () => radios.some((r) => r.checked) }
        );
      }
    }

    // --- ARIA radio groups (Google Forms, many design systems)
    const ariaGroups = new Map();
    for (const el of deepQueryAll(root, '[role="radio"]:not(input)')) {
      if (isDisabled(el) || !seen(el, 6)) continue;
      const g = el.closest('[role="radiogroup"]') || el.parentElement;
      if (!ariaGroups.has(g)) ariaGroups.set(g, []);
      ariaGroups.get(g).push(el);
    }
    for (const radios of ariaGroups.values()) {
      const isOn = (r) => r.getAttribute("aria-checked") === "true";
      if (full() || radios.some(isOn)) continue;
      const opts = radios.map((r, i) => ({
        el: r,
        value: clean(r.getAttribute("data-value") || r.getAttribute("aria-label") || textOf(r) || String(i), 60),
        text: clean(r.getAttribute("aria-label") || byIds(r, "aria-labelledby") || textOf(r) || r.getAttribute("data-value"), 80),
      }));
      add(
        { kind: "radio-group", question: contextQuestion(radios), options: opts.map(({ value, text }) => ({ value, text })) },
        { kind: "choice", opts, checked: () => radios.some(isOn) }
      );
    }

    // --- ARIA checkboxes and switches
    for (const el of deepQueryAll(root, '[role="checkbox"]:not(input), [role="switch"]:not(input)')) {
      if (full()) break;
      if (isDisabled(el) || !seen(el, 6)) continue;
      if (el.getAttribute("aria-checked") === "true") continue;
      const label = ownLabel(el) || textOf(el) || contextQuestion([el]);
      if (CONSENT_RE.test(label)) continue;
      add({ kind: "checkbox", label }, { kind: "toggle", el, checked: () => el.getAttribute("aria-checked") === "true" });
    }

    return descriptors;
  }

  // ---------------------------------------------------------------- apply

  function nativeSet(el, value) {
    const proto =
      el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype
      : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype
      : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) setter.call(el, value);
    else el.value = value;
  }

  function fire(el, value) {
    el.dispatchEvent(new FocusEvent("focus", { bubbles: false }));
    el.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    nativeSet(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    el.dispatchEvent(new FocusEvent("blur", { bubbles: false }));
    el.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
  }

  function highlight(el) {
    if (!el || !el.style) return;
    const prev = el.style.outline;
    const prevOffset = el.style.outlineOffset;
    el.style.outline = "2px solid #6366f1";
    el.style.outlineOffset = "1px";
    setTimeout(() => {
      el.style.outline = prev;
      el.style.outlineOffset = prevOffset;
    }, 2500);
  }

  // What the user actually sees for a native radio/checkbox (may be its label).
  const visual = (el) => (seen(el, 6) ? el : labelsOf(el).find((l) => seen(l, 8)) || el);

  const pad = (n) => String(n).padStart(2, "0");

  // Coerce the AI's answer into something the input type will accept.
  function normalise(el, value) {
    let v = String(value).trim();
    const type = (el.type || "").toLowerCase();
    if (type === "date") {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) {
        const d = new Date(v);
        if (isNaN(d)) return null;
        v = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      }
    } else if (type === "month") {
      if (!/^\d{4}-\d{2}$/.test(v)) return null;
    } else if (type === "number") {
      if (v === "" || isNaN(Number(v))) return null;
    } else if (type === "email") {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) return null;
    }
    if (el.maxLength > 0 && v.length > el.maxLength) v = v.slice(0, el.maxLength);
    return v;
  }

  async function apply(answers) {
    let filled = 0;
    for (const { index, value } of answers || []) {
      const t = targets[index];
      if (!t || value == null || String(value).trim() === "") continue;

      try {
        if (t.kind === "choice") {
          if (t.checked()) continue;
          const o =
            t.opts.find((x) => same(x.value, value)) ||
            t.opts.find((x) => same(x.text, value)) ||
            t.opts.find((x) => x.text && clean(x.text).toLowerCase().startsWith(clean(value).toLowerCase()));
          if (!o || !o.el.isConnected) continue;
          if (o.el.tagName === "INPUT") o.el.click();
          else realClick(o.el);
          highlight(o.el.tagName === "INPUT" ? visual(o.el) : o.el);
          filled++;
          continue;
        }

        if (t.kind === "toggle") {
          const want = /^(true|yes|on|1|checked)$/i.test(String(value).trim());
          if (!want || t.checked() || !t.el.isConnected) continue;
          if (t.el.tagName === "INPUT") t.el.click();
          else realClick(t.el);
          highlight(t.el.tagName === "INPUT" ? visual(t.el) : t.el);
          filled++;
          continue;
        }

        const el = t.el;
        if (!el.isConnected || isDisabled(el)) continue;

        if (t.kind === "combo") {
          if (comboHasValue(el)) continue;
          if (await pickFromCombo(el, value)) {
            highlight(el.closest('[class*="control"], [class*="container"]') || el);
            filled++;
          }
          continue;
        }

        if (hasValue(el)) continue; // user typed something while the AI was thinking

        if (t.kind === "select") {
          const opt = Array.from(el.options).find((o) => !o.disabled && (same(o.value, value) || same(o.text, value)));
          if (!opt) continue;
          fire(el, opt.value);
          highlight(el);
          filled++;
          continue;
        }

        const v = normalise(el, value);
        if (v == null || v === "") continue;
        fire(el, v);
        highlight(el);
        filled++;
      } catch {
        // One broken widget shouldn't stop the rest of the form.
      }
    }
    return filled;
  }

  window.__aiAutofill = { collect, apply };
})();
