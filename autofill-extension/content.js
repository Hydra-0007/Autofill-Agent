// content.js — injected on demand (when the user clicks "Analyze & Fill" or
// presses the shortcut) into the page and its frames. Exposes functions the
// background worker calls:
//   window.__aiAutofill.collect(fillId) -> field descriptors for the AI
//   window.__aiAutofill.apply(answers, fillId) -> fills fields, returns count filled
//   window.__aiAutofill.toast(message, isError) -> shows the result on the page
// Injection can happen more than once per page, so everything is guarded.

(() => {
  // Re-inject after an extension update, but not on every click.
  const VERSION = chrome.runtime.getManifest().version;
  if (window.__aiAutofill?.version === VERSION) return;

  const MAX_FIELDS = 150;
  const MAX_TEXT = 120;
  const MAX_VALUE = 60;
  const MAX_OPTIONS = 300; // a full country list is ~250
  const MAX_TOTAL_OPTIONS = 3000; // keeps the prompt bounded on huge forms

  const SKIP_TYPES = new Set([
    "password", "hidden", "submit", "button", "file", "image", "reset",
    "search", "range", "color",
  ]);

  // Checkboxes (and radio questions) the extension must never answer on the
  // user's behalf: consent, terms, marketing and "remember me" style opt-ins.
  const CONSENT_RE =
    /agree|accept|consent|terms|condition|privacy|policy|gdpr|newsletter|subscri|marketing|promot|offers|deals|opt.?in|remember me\b|keep me\b|stay signed|signed in|email me\b|text me\b|contact me\b|sign me up|hear from|mailing list|receive|\bnews\b|\bsms\b|notif|alerts?\b|updates|keep in touch|stay in touch|stay up to date|(contact|communication|email) preferences|third.?part|partners|share my|sell my|save my|faster checkout|follow/i;

  // Fields that are never filled or sent to the AI: payment and bank details,
  // one-time codes, government ID numbers and captchas. Each attribute is
  // checked on its own, and passing mentions ("First name as on passport",
  // "we'll text you a verification code") don't count.
  const SENSITIVE_AUTOCOMPLETE_RE = /(^|\s)(cc-|one-time-code)/i;
  const SENSITIVE_ANYWHERE_RE =
    /card.?(number|num|no)\b|\bcc.?(num|number)\b|\b(cvc|cvv|csc)\b|\biban\b|routing.?(number|no)\b|sort.?code|account.?(number|num|no)\b|passport.?(number|num|no)\b|(^|[^a-z])ssn([^a-z]|$)|social.?(security|insurance)|national.?insurance|licen[cs]e.?(number|num|no)\b|captcha/i;
  // Labels that start by naming the field ("Verification code", "Tax ID").
  const SENSITIVE_LABEL_RE =
    /^\W*(enter\s+)?(the\s+|your\s+)?(otp\b|one.?time\s+(pass)?code|one.?time\s+password|verification\s+code|security\s+code|authentication\s+code|2fa\s+code|passport|national\s+id|tax\s+id|sin\b|driver['’]?s?\s+licen[cs]e)/i;
  // name/id attributes that are exactly such a field.
  const SENSITIVE_NAME_RE =
    /^(otp|totp|(mfa|2fa|one.?time|verification|verify|security|card).?code|tax.?id|national.?id)$/i;

  // ---------------------------------------------------------------- helpers

  const clean = (s, max = MAX_TEXT) =>
    String(s || "").replace(/\s+/g, " ").trim().slice(0, max);

  // Case-, space- and accent-insensitive comparison ("Côte" == "cote").
  const norm = (s) =>
    String(s).normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim().toLowerCase();
  const same = (a, b) => norm(a) === norm(b);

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

  // The label of the group a control sits in: <legend>, or a labelled
  // role=radiogroup / role=group container.
  function groupLabel(el) {
    const legend = el.closest("fieldset")?.querySelector("legend");
    if (legend) return textWithoutControls(legend);
    const group = el.closest('[role="radiogroup"], [role="group"]');
    if (group) return byIds(group, "aria-labelledby") || clean(group.getAttribute("aria-label"));
    return "";
  }

  // The question a radio group asks: its group label, or the text just before
  // the nearest container holding the whole group.
  function questionFor(radios) {
    const t = groupLabel(radios[0]);
    if (t) return t;
    let p = radios[0].parentElement;
    for (let i = 0; i < 5 && p; i++, p = p.parentElement) {
      if (radios.every((r) => p.contains(r))) {
        const prev = p.previousElementSibling;
        const text = prev ? textWithoutControls(prev) : "";
        if (text && text.length <= 150) return clean(text, 150);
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

  // querySelectorAll that also descends into open shadow roots, keeping
  // document order (shadow content sits where its host is).
  function deepQueryAll(root, selector, out = []) {
    for (const el of root.querySelectorAll("*")) {
      if (el.matches(selector)) out.push(el);
      if (el.shadowRoot) deepQueryAll(el.shadowRoot, selector, out);
    }
    return out;
  }

  function hasValue(el) {
    if (el.tagName === "SELECT") return el.selectedIndex > 0;
    return String(el.value || "").trim() !== "";
  }

  function isSensitive(el, label) {
    if (SENSITIVE_AUTOCOMPLETE_RE.test(el.getAttribute("autocomplete") || "")) return true;
    const texts = [label, el.getAttribute("placeholder"), el.getAttribute("aria-label")].map((t) => clean(t));
    const names = [el.name, el.id].map((t) => clean(t));
    return (
      [...texts, ...names].some((t) => SENSITIVE_ANYWHERE_RE.test(t)) ||
      texts.some((t) => SENSITIVE_LABEL_RE.test(t)) ||
      names.some((t) => SENSITIVE_NAME_RE.test(t))
    );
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

  // The "value" the AI sees for each option: the real value (shortened), or a
  // stand-in when values are missing or repeated. Radios without a value
  // attribute all report "on", so the real values can't tell them apart.
  function optionTokens(values) {
    const short = values.map((v) => clean(v, MAX_VALUE));
    const distinct = new Set(short.map(norm)).size === short.length && !short.includes("");
    return distinct ? short : short.map((_, i) => `option-${i + 1}`);
  }

  // Only send "text" when it says something the value doesn't.
  function optionFor(value, text) {
    const t = clean(text, 80);
    return t && !same(t, value) ? { value, text: t } : { value };
  }

  // -------------------------------------------------------------- collect

  // The fields from the latest collect(). index -> { kind, el, ... }
  let session = { id: null, targets: [] };

  function collect(fillId) {
    const targets = [];
    session = { id: fillId, targets };
    const descriptors = [];
    const radioGroups = new Map();
    let optionBudget = MAX_TOTAL_OPTIONS;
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
        const group = groupLabel(el); // e.g. "Marketing preferences: [ ] Email [ ] Post"
        if (CONSENT_RE.test([label, el.name, el.id, group].join(" "))) continue;
        const d = { index: targets.length, kind: "checkbox", label, ...fieldAttrs(el) };
        if (group && group !== label) d.group = group;
        descriptors.push(d);
        targets.push({ kind: "checkbox", el });
        continue;
      }

      if (hasValue(el)) continue; // don't overwrite what's already there
      const label = labelFor(el);
      if (isSensitive(el, label)) continue;

      const d = { index: targets.length, kind: tag === "select" ? "select" : "text", type, label, ...fieldAttrs(el) };
      const target = { kind: d.kind, el };
      if (tag === "select") {
        const usable = Array.from(el.options).filter((o) => !o.disabled && o.value !== "");
        const shown = usable.slice(0, Math.min(MAX_OPTIONS, optionBudget));
        if (!shown.length) continue;
        optionBudget -= shown.length;
        target.options = shown;
        target.tokens = optionTokens(shown.map((o) => o.value));
        d.options = shown.map((o, i) => optionFor(target.tokens[i], o.text));
        if (shown.length < usable.length) d.truncated = true;
      }
      descriptors.push(d);
      targets.push(target);
    }

    const allGroups = [...radioGroups.values()].flatMap((m) => [...m.values()]);
    for (const radios of allGroups) {
      if (descriptors.length >= MAX_FIELDS) break;
      if (radios.some((r) => r.checked)) continue; // already answered
      const question = questionFor(radios);
      if (CONSENT_RE.test(question + " " + radios[0].name)) continue; // "Join our newsletter? Yes / No"
      const tokens = optionTokens(radios.map((r) => r.value));
      descriptors.push({
        index: targets.length,
        kind: "radio-group",
        question,
        name: clean(radios[0].name),
        options: radios.map((r, i) => optionFor(tokens[i], labelFor(r))),
      });
      targets.push({ kind: "radio", els: radios, tokens });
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

  // Set a value the way a user would, so React/Vue/Angular notice it.
  function fire(el, set) {
    el.dispatchEvent(new FocusEvent("focus", { bubbles: false }));
    el.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    set();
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

  // Match an answer to an option: by the token the AI was shown, then (for
  // long, truncated lists) by any option's value or visible text.
  function pickOption(t, value) {
    const i = t.tokens.findIndex((tok) => same(tok, value));
    if (i >= 0) return t.options ? t.options[i] : t.els[i];
    if (t.kind === "radio") return t.els.find((r) => same(labelFor(r), value));
    return Array.from(t.el.options).find((o) => !o.disabled && o.value !== "" && (same(o.value, value) || same(o.text, value)));
  }

  function apply(answers, fillId) {
    if (fillId !== session.id) return 0; // answers for an older collect()
    let filled = 0;
    for (const { index, value } of answers || []) {
      const t = session.targets[index];
      if (!t || value == null || String(value).trim() === "") continue;

      if (t.kind === "radio") {
        if (t.els.some((x) => x.checked)) continue;
        const r = pickOption(t, value);
        if (!r || !r.isConnected || r.disabled) continue;
        r.click();
        if (r.checked) {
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
          if (el.checked) {
            highlight(el.labels?.[0] || el);
            filled++;
          }
        }
        continue;
      }

      if (hasValue(el)) continue; // user typed something while the AI was thinking

      if (t.kind === "select") {
        const opt = pickOption(t, value);
        if (!opt || opt.closest("select") !== el || opt.disabled) continue;
        fire(el, () => {
          nativeSet(el, opt.value);
          el.selectedIndex = opt.index; // the exact option, even if values repeat
        });
        if (el.selectedIndex === opt.index) {
          highlight(el);
          filled++;
        }
        continue;
      }

      const v = normalise(el, value);
      if (v == null || v === "") continue;
      fire(el, () => nativeSet(el, v));
      // Browsers silently drop values an input type can't hold (e.g. "3pm"
      // in a time field), so only count what actually stuck.
      if (hasValue(el)) {
        highlight(el);
        filled++;
      }
    }
    return filled;
  }

  // ---------------------------------------------------------------- toast

  let toastHost = null;

  // A short notice in the corner of the page, used when the popup isn't open
  // to show the result (e.g. after the keyboard shortcut).
  function toast(message, isError) {
    if (window.top !== window) return;
    toastHost?.remove();
    const host = document.createElement("div");
    host.style.cssText = "all:initial;position:fixed;z-index:2147483647;right:16px;bottom:16px;";
    const box = document.createElement("div");
    box.setAttribute("role", "status");
    box.style.cssText =
      "font:13px/1.4 system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;color:#fff;max-width:320px;" +
      "padding:10px 14px;border-radius:8px;box-shadow:0 4px 16px rgba(0,0,0,.25);" +
      `background:${isError ? "#dc2626" : "#4f46e5"};`;
    const title = document.createElement("strong");
    title.textContent = "AI Form Autofill";
    title.style.cssText = "display:block;margin-bottom:2px;";
    box.append(title, String(message));
    host.attachShadow({ mode: "closed" }).append(box);
    (document.body || document.documentElement).append(host);
    toastHost = host;
    setTimeout(() => host.remove(), 6000);
  }

  window.__aiAutofill = { version: VERSION, collect, apply, toast };
})();
