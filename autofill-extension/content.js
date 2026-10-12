// content.js — injected on demand (when the user clicks "Analyze & Fill") into
// the page and its frames. Exposes two functions the background worker calls:
//   window.__aiAutofill.collect() -> field descriptors for the AI
//   window.__aiAutofill.apply(answers) -> fills fields, returns count filled
// Injection can happen more than once per page, so everything is guarded.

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

  // ---------------------------------------------------------------- helpers

  const clean = (s, max = MAX_TEXT) =>
    String(s || "").replace(/\s+/g, " ").trim().slice(0, max);

  // Text of a node without the text of any form controls inside it (a <label>
  // wrapping a <select> would otherwise include every option).
  function textWithoutControls(node) {
    if (!node) return "";
    const clone = node.cloneNode(true);
    clone.querySelectorAll("input, select, textarea, option, script, style").forEach((n) => n.remove());
    return clean(clone.textContent);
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

  function labelFor(el) {
    const viaLabelledBy = byIds(el, "aria-labelledby");
    if (viaLabelledBy) return viaLabelledBy;

    if (el.labels && el.labels.length) {
      const t = Array.from(el.labels).map(textWithoutControls).filter(Boolean).join(" ");
      if (t) return clean(t);
    }
    if (el.getAttribute("aria-label")) return clean(el.getAttribute("aria-label"));
    if (el.title) return clean(el.title);

    // Fallback: short text right before the field, or in a small parent.
    let prev = el.previousElementSibling;
    if (prev && !prev.matches("input, select, textarea")) {
      const t = textWithoutControls(prev);
      if (t && t.length <= 80) return t;
    }
    let p = el.parentElement;
    for (let i = 0; i < 2 && p; i++, p = p.parentElement) {
      if (p.querySelectorAll("input, select, textarea").length > 1) break;
      const t = textWithoutControls(p);
      if (t && t.length <= 80) return t;
    }
    return "";
  }

  // The question a radio group asks: <legend>, role=radiogroup label, or the
  // text of the nearest container holding the whole group.
  function questionFor(radios) {
    const first = radios[0];
    const fs = first.closest("fieldset");
    if (fs) {
      const legend = fs.querySelector("legend");
      if (legend) return textWithoutControls(legend);
    }
    const group = first.closest('[role="radiogroup"], [role="group"]');
    if (group) {
      const t = byIds(group, "aria-labelledby") || clean(group.getAttribute("aria-label"));
      if (t) return t;
    }
    let p = first.parentElement;
    for (let i = 0; i < 5 && p; i++, p = p.parentElement) {
      if (radios.every((r) => p.contains(r))) {
        const prev = p.previousElementSibling;
        const t = prev ? textWithoutControls(prev) : "";
        if (t && t.length <= 150) return clean(t, 150);
        break;
      }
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

  function isHumanVisible(el) {
    const type = (el.type || "").toLowerCase();
    if (type === "checkbox" || type === "radio") {
      // Custom-styled toggles often hide the real input (opacity:0) under a
      // visible label, so accept them if the input or its label is visible.
      if (checkVisible(el, true) && onPage(el, 6)) return true;
      if (!checkVisible(el, false)) return false;
      const lbl = (el.labels && el.labels[0]) || el.parentElement;
      return !!lbl && checkVisible(lbl, true) && onPage(lbl, 8);
    }
    return checkVisible(el, true) && onPage(el, 8);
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
    if (el.required) d.required = true;
    const hint = byIds(el, "aria-describedby");
    if (hint) d.hint = hint;
    return d;
  }

  // -------------------------------------------------------------- collect

  // index -> { kind, el } or { kind: "radio", els: [...] }
  let targets = [];

  function collect() {
    targets = [];
    const descriptors = [];
    const radioGroups = new Map();
    const root = scopeRoot();

    for (const el of deepQueryAll(root, "input, textarea, select")) {
      if (descriptors.length >= MAX_FIELDS) break;
      if (el.disabled || el.readOnly) continue;
      const tag = el.tagName.toLowerCase();
      const type = tag === "input" ? (el.type || "text").toLowerCase() : tag;
      if (SKIP_TYPES.has(type)) continue;
      if (el.closest('[role="search"], search')) continue;
      if (!isHumanVisible(el)) continue;

      if (type === "radio") {
        // Group by (form, name); unnamed radios stand alone.
        const owner = el.form || el.getRootNode();
        if (!radioGroups.has(owner)) radioGroups.set(owner, new Map());
        const byName = radioGroups.get(owner);
        const key = el.name || Symbol("unnamed");
        if (!byName.has(key)) byName.set(key, []);
        byName.get(key).push(el);
        continue;
      }

      if (type === "checkbox") {
        if (el.checked) continue; // never uncheck anything
        const label = labelFor(el);
        if (CONSENT_RE.test(label + " " + el.name + " " + el.id)) continue;
        descriptors.push({ index: targets.length, kind: "checkbox", label, ...fieldAttrs(el) });
        targets.push({ kind: "checkbox", el });
        continue;
      }

      if (hasValue(el)) continue; // don't overwrite what's already there

      const d = { index: targets.length, kind: tag === "select" ? "select" : "text", type, label: labelFor(el), ...fieldAttrs(el) };
      if (tag === "select") {
        d.options = Array.from(el.options)
          .filter((o) => !o.disabled && o.value !== "")
          .slice(0, MAX_OPTIONS)
          .map((o) => ({ value: clean(o.value, 60), text: clean(o.text, 80) }));
        if (!d.options.length) continue;
      }
      descriptors.push(d);
      targets.push({ kind: d.kind, el });
    }

    const allGroups = [...radioGroups.values()].flatMap((m) => [...m.values()]);
    for (const radios of allGroups) {
      if (descriptors.length >= MAX_FIELDS) break;
      if (radios.some((r) => r.checked)) continue; // already answered
      descriptors.push({
        index: targets.length,
        kind: "radio-group",
        question: questionFor(radios),
        name: clean(radios[0].name),
        options: radios.map((r) => ({ value: clean(r.value, 60), text: labelFor(r) })),
      });
      targets.push({ kind: "radio", els: radios });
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
    const prev = el.style.outline;
    const prevOffset = el.style.outlineOffset;
    el.style.outline = "2px solid #6366f1";
    el.style.outlineOffset = "1px";
    setTimeout(() => {
      el.style.outline = prev;
      el.style.outlineOffset = prevOffset;
    }, 2500);
  }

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

  const same = (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase();

  function apply(answers) {
    let filled = 0;
    for (const { index, value } of answers || []) {
      const t = targets[index];
      if (!t || value == null || String(value).trim() === "") continue;

      if (t.kind === "radio") {
        const r = t.els.find((x) => x.isConnected && (same(x.value, value) || same(labelFor(x), value)));
        if (r && !t.els.some((x) => x.checked)) {
          r.click();
          highlight(r.labels?.[0] || r);
          filled++;
        }
        continue;
      }

      const el = t.el;
      if (!el.isConnected || el.disabled || el.readOnly) continue;

      if (t.kind === "checkbox") {
        const want = /^(true|yes|on|1|checked)$/i.test(String(value).trim());
        if (want && !el.checked) {
          el.click();
          highlight(el.labels?.[0] || el);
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
    }
    return filled;
  }

  window.__aiAutofill = { collect, apply };
})();
