// content.js — injected on demand (when the user clicks "Analyze & Fill" or
// presses the shortcut) into the page and its frames. Exposes functions the
// background worker calls:
//   window.__aiAutofill.collect(fillId) -> field descriptors for the AI
//   window.__aiAutofill.apply(answers, fillId) -> fills fields, resolves to count filled
//   window.__aiAutofill.undo() -> reverts the last fill, resolves to { undone, kept }
//   window.__aiAutofill.undoable() -> how many fields the last fill changed
//   window.__aiAutofill.toast(message, isError, canUndo) -> shows the result on the page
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

  // ------------------------------------------------------ custom dropdowns

  const isCombobox = (el) => el.getAttribute("role") === "combobox" && el.tagName !== "SELECT";

  // The visible part of a custom dropdown. React-Select's real <input> is only
  // a few pixels wide, so use the first ancestor big enough to see.
  function comboBox(el) {
    if (el.tagName !== "INPUT") return el;
    let n = el;
    for (let i = 0; i < 4 && n; i++, n = n.parentElement) {
      const r = n.getBoundingClientRect();
      if (r.width >= 40 && r.height >= 16) return n;
    }
    return null;
  }

  // Whole-phrase placeholders ("Select…", "-- Choose a country --", "Please
  // select"). A real choice that merely starts with such a word ("Search
  // engine", "Pickup in store", "Selective Service") doesn't count.
  const PLACEHOLDER_RE =
    /^[\s\-–—.…]*((please\s+)?(select|choose)(\s+\S.*)?|pick\s+(a|an|one|your|the|from|option|options)\b.*|pick|search|type to search|start typing)?[\s\-–—.…:]*$/i;

  // What a custom dropdown currently shows: its widget's text without the
  // label, placeholder, open option list or form controls.
  function comboText(root, el) {
    const c = root.cloneNode(true);
    const described = new Set((el?.getAttribute("aria-describedby") || "").split(/\s+/).filter(Boolean));
    if (described.size) c.querySelectorAll("[id]").forEach((n) => described.has(n.id) && n.remove());
    c.querySelectorAll(
      'input, select, textarea, option, script, style, label, legend, [role="listbox"], [role="option"], ' +
      '[class*="placeholder" i], [id*="placeholder" i]'
    ).forEach((n) => n.remove());
    return clean(c.textContent.replace(/[\u200b-\u200d\ufeff]/g, ""));
  }

  function comboHasValue(el, root) {
    if (el.tagName === "INPUT" && el.value.trim()) return true;
    if (el.hasAttribute("data-placeholder")) return false; // Radix shows its placeholder
    const t = comboText(root, el);
    const ph = el.getAttribute("aria-placeholder") || el.getAttribute("placeholder") || "";
    return t !== "" && !PLACEHOLDER_RE.test(t) && !same(t, ph);
  }

  // Select2 / selectWoo (e.g. WooCommerce checkout) and Chosen hide the real
  // <select> behind their own widget. Fill the <select> only if that widget
  // is visible; a hidden select on its own is still skipped as a decoy.
  function enhancedBox(select) {
    const w = select.nextElementSibling;
    if (!w || !(w.classList.contains("select2-container") || w.classList.contains("chosen-container"))) return null;
    if (!isHumanVisible(w)) return null;
    const shown = w.querySelector(".select2-selection__rendered, .chosen-single > span");
    const cur = select.options[select.selectedIndex];
    if (!shown || !cur) return null;
    if (shown.querySelector(".select2-selection__placeholder")) return select.value === "" ? w : null;
    return same(textWithoutControls(shown).replace(/^×\s*/, ""), cur.text) ? w : null;
  }
  const enhancedShows = (box, opt) =>
    same(textWithoutControls(box.querySelector(".select2-selection__rendered, .chosen-single > span")).replace(/^×\s*/, ""), opt.text);

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function pointerClick(el) {
    const r = el.getBoundingClientRect();
    const base = { bubbles: true, cancelable: true, composed: true, view: window, button: 0,
      clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
    for (const type of ["pointerover", "pointerenter", "mouseover", "pointermove", "mousemove",
      "pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
      const init = { ...base, buttons: type.endsWith("down") ? 1 : 0 };
      el.dispatchEvent(type.startsWith("pointer")
        ? new PointerEvent(type, { ...init, pointerId: 1, pointerType: "mouse", isPrimary: true })
        : new MouseEvent(type, init));
    }
  }

  const KEYS = { ArrowDown: 40, Escape: 27, Enter: 13, Backspace: 8 };
  function press(el, key) {
    for (const type of ["keydown", "keyup"]) {
      el.dispatchEvent(new KeyboardEvent(type, { key, code: key, keyCode: KEYS[key], which: KEYS[key],
        bubbles: true, cancelable: true, composed: true }));
    }
  }

  const expanded = (el) => el.getAttribute("aria-expanded") === "true";

  // Options of the dropdown's open list, found through aria-controls/owns.
  function openOptions(el) {
    const root = el.getRootNode();
    const byId = (id) => (id && ((root.getElementById && root.getElementById(id)) || document.getElementById(id))) || null;
    let list = null;
    for (const id of `${el.getAttribute("aria-controls") || ""} ${el.getAttribute("aria-owns") || ""}`.split(/\s+/)) {
      list = byId(id);
      if (list) break;
    }
    if (!list) list = byId(el.getAttribute("aria-activedescendant"))?.closest('[role="listbox"]') || null;
    if (!list) return [];
    const opts = list.matches('[role="option"]') ? [list] : [...list.querySelectorAll('[role="option"]')];
    return opts.filter((o) => o.getAttribute("aria-disabled") !== "true" && checkVisible(o, false));
  }

  async function waitForOptions(el, ms) {
    const end = Date.now() + ms;
    for (;;) {
      const opts = openOptions(el);
      if (opts.length || Date.now() > end) return opts;
      await sleep(50);
    }
  }

  // The option whose text is the answer, or the only one that starts with it
  // ("United States" -> "United States (+1)").
  function bestOption(options, value) {
    const want = norm(value);
    const texts = options.map((o) => norm(textWithoutControls(o)));
    const exact = texts.indexOf(want);
    if (exact >= 0) return options[exact];
    const starts = texts.flatMap((t, i) => (t.startsWith(want) && /^\s*\(.*\)$/.test(t.slice(want.length)) ? [i] : []));
    return starts.length === 1 ? options[starts[0]] : null;
  }

  // Does the (closed) widget show this choice? While the list is open, the
  // typed filter text or the options themselves would give false positives.
  function comboShows(t, text) {
    if (expanded(t.el)) return false;
    if (t.editable && same(t.el.value, text)) return true;
    return norm(comboText(t.root, t.el)).includes(norm(text));
  }

  // The widget's own container: the largest ancestor that holds no other
  // dropdown, so a search inside it can't reach a neighbouring widget.
  function widgetRoot(el) {
    let root = el;
    for (let n = el.parentElement, i = 0; n && i < 6; n = n.parentElement, i++) {
      if (n.querySelectorAll('[role="combobox"], select, input:not([type="hidden"]), textarea').length > 1) break;
      root = n;
    }
    return root;
  }

  // Open a custom dropdown, pick the option with the AI's text, and check the
  // widget really shows it. Returns the chosen text, or null.
  async function fillCombo(t, value) {
    const el = t.el;
    if (!el.isConnected || comboHasValue(el, t.root)) return null;
    const want = String(value).trim();
    el.focus({ preventScroll: true });
    let options;
    if (t.editable && t.tiny) {
      press(el, "ArrowDown");
      for (let i = 0; i < 16 && !expanded(el); i++) await sleep(50);
      if (!expanded(el)) return null;
    }
    if (t.editable) {
      // Typing filters the list (React-Select, MUI Autocomplete, Downshift...).
      nativeSet(el, want);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      options = await waitForOptions(el, 1500); // lists that load results from a server need a moment
      if (userBusy) {
        if (same(el.value, want)) { nativeSet(el, ""); el.dispatchEvent(new Event("input", { bubbles: true })); }
        return null;
      }
      if (!options.length && !expanded(el)) {
        // No list at all: a free-text field that calls itself a combobox
        // (e.g. an address search). Keep the text if the page accepts it.
        el.dispatchEvent(new Event("change", { bubbles: true }));
        if (document.activeElement === el) el.blur();
        await sleep(100);
        if (el.value.trim() && isHumanVisible(el)) {
          t.freeText = true;
          return want;
        }
        if (el.value) {
          nativeSet(el, "");
          el.dispatchEvent(new Event("input", { bubbles: true }));
        }
        return null;
      }
    } else {
      press(el, "ArrowDown");
      options = await waitForOptions(el, 800);
      if (!options.length) {
        pointerClick(el);
        options = await waitForOptions(el, 800);
      }
    }
    const opt = bestOption(options, want);
    if (opt) {
      const text = textWithoutControls(opt);
      opt.scrollIntoView?.({ block: "nearest" });
      pointerClick(opt);
      for (let i = 0; i < 12 && expanded(el); i++) await sleep(50);
      // Leaving the field makes widgets drop text that wasn't a real choice.
      if (t.editable) {
        if (document.activeElement === el) el.blur();
        await sleep(80);
      }
      if (expanded(el)) press(document.activeElement || el, "Escape");
      if (comboShows(t, text)) return text;
    }
    // Nothing matched. Widgets that only take a listed option drop the typed
    // text on blur; free-text ones (address, postcode, company) keep it.
    if (t.editable) {
      if (document.activeElement === el) el.blur();
      await sleep(100);
      if (same(el.value, want) && isHumanVisible(el)) {
        el.dispatchEvent(new Event("change", { bubbles: true }));
        t.freeText = true;
        return want;
      }
    }
    if (expanded(el)) press(document.activeElement || el, "Escape");
    return null;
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

    for (const el of deepQueryAll(root, 'input, textarea, select, [role="combobox"]')) {
      if (descriptors.length >= MAX_FIELDS) break;
      if (el.disabled || el.readOnly || el.getAttribute("aria-disabled") === "true") continue;
      const tag = el.tagName.toLowerCase();
      const type = tag === "input" ? (el.type || "text").toLowerCase() : tag;
      // (A <button role="combobox">, e.g. Radix/shadcn Select, is a dropdown, not a button.)
      if (SKIP_TYPES.has(type) && !(tag !== "input" && isCombobox(el))) continue;
      if (el.closest('[role="search"], search')) continue;
      // Select2/Chosen widgets are filled through their real <select> below.
      if (el.closest(".select2-container, .chosen-container")) continue;

      if (isCombobox(el)) {
        const box = comboBox(el);
        if (!box || !isHumanVisible(box)) continue;
        if (el !== box) {
          const r = el.getBoundingClientRect(), b = box.getBoundingClientRect();
          const inside = r.right > b.left && r.left < b.right && r.bottom > b.top && r.top < b.bottom;
          if (!checkVisible(el, true) || !onPage(el, 1) || !inside) continue;
        }
        const root = widgetRoot(el);
        if (comboHasValue(el, root)) continue; // never overwrite a choice
        const label = labelFor(el);
        // Site search boxes are often comboboxes too ("Search products…", name="q").
        if (/^\W*search\b/i.test(label) || /^\W*search\b/i.test(el.getAttribute("placeholder") || "") ||
          /^(q|query|search|s)$/i.test(el.getAttribute("name") || "")) continue;
        if (isSensitive(el, label)) continue;
        if (CONSENT_RE.test([label, el.getAttribute("name"), el.id].join(" "))) continue;
        descriptors.push({ index: targets.length, kind: "combobox", label, ...fieldAttrs(el) });
        targets.push({ kind: "combobox", el, box, root, editable: tag === "input", tiny: el !== box });
        continue;
      }

      let enhanced = null;
      if (!isHumanVisible(el) && !(tag === "select" && (enhanced = enhancedBox(el)))) continue;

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
      const target = { kind: d.kind, el, box: enhanced };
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

  // What the last fill in this frame changed, so it can be undone.
  let history = [];
  let userBusy = false; // set by apply() when the user types or clicks mid-fill
  let comboEl = null; // the dropdown apply() is working on

  function selectIndex(el, index) {
    fire(el, () => {
      nativeSet(el, el.options[index]?.value ?? "");
      el.selectedIndex = index; // the exact option, even if values repeat
    });
    // Chosen only redraws when told to; Select2 listens for "change".
    if (el.nextElementSibling?.classList.contains("chosen-container")) {
      el.dispatchEvent(new Event("chosen:updated", { bubbles: true }));
    }
  }

  // Fill one field. Returns an undo record, or null if nothing was filled.
  async function applyOne(t, value) {
    if (t.kind === "radio") {
      if (t.els.some((x) => x.checked)) return null;
      const r = pickOption(t, value);
      if (!r || !r.isConnected || r.disabled) return null;
      r.click();
      return r.checked ? { kind: "radio", el: r, show: r.labels?.[0] || r } : null;
    }

    const el = t.el;
    if (!el.isConnected || el.disabled || el.readOnly) return null;

    if (t.kind === "combobox") {
      const text = await fillCombo(t, value);
      if (!text) return null;
      // Typed into a free-text "combobox": undo it like a text field.
      if (t.freeText) return { kind: "text", el, value: el.value, show: t.root };
      return { kind: "combobox", el, t, text, show: t.root };
    }

    if (t.kind === "checkbox") {
      const want = /^(true|yes|on|1|checked)$/i.test(String(value).trim());
      if (!want || el.checked) return null;
      el.click();
      return el.checked ? { kind: "checkbox", el, show: el.labels?.[0] || el } : null;
    }

    if (hasValue(el)) return null; // user typed something while the AI was thinking

    if (t.kind === "select") {
      const opt = pickOption(t, value);
      if (!opt || opt.closest("select") !== el || opt.disabled) return null;
      const prev = el.selectedIndex;
      selectIndex(el, opt.index);
      if (t.box && !enhancedShows(t.box, opt)) { selectIndex(el, prev); return null; }
      return el.selectedIndex === opt.index ? { kind: "select", el, index: opt.index, prev, show: t.box || el } : null;
    }

    const v = normalise(el, value);
    if (v == null || v === "") return null;
    fire(el, () => nativeSet(el, v));
    // Browsers silently drop values an input type can't hold (e.g. "3pm"
    // in a time field), so only count what actually stuck.
    return hasValue(el) ? { kind: "text", el, value: el.value, show: el } : null;
  }

  async function apply(answers, fillId) {
    if (fillId !== session.id) return 0; // answers for an older collect()
    const done = [];
    const before = document.activeElement;
    const typingSpot = before && before !== document.body && before.matches?.("input, textarea, [contenteditable]") ? before : null;
    userBusy = false;
    const onUser = (e) => {
      if (!e.isTrusted) return;
      userBusy = true;
      // A key meant for the field the user is in landed on our dropdown.
      if (e.type === "keydown" && comboEl && document.activeElement === comboEl && typingSpot?.isConnected) {
        typingSpot.focus({ preventScroll: true });
      }
    };
    for (const type of ["keydown", "pointerdown"]) window.addEventListener(type, onUser, true);
    try {
      for (const { index, value } of answers || []) {
        const t = session.targets[index];
        if (!t || value == null || String(value).trim() === "") continue;
        if (t.kind === "combobox" && userBusy) continue;
        comboEl = t.kind === "combobox" ? t.el : null;
        const rec = await applyOne(t, value);
        if (rec) {
          highlight(rec.show);
          done.push(rec);
        }
      }
    } finally {
      comboEl = null;
      for (const type of ["keydown", "pointerdown"]) window.removeEventListener(type, onUser, true);
      if (!userBusy && typingSpot?.isConnected && document.activeElement !== typingSpot) typingSpot.focus({ preventScroll: true });
    }
    if (done.length) history = done; // a fill that changed nothing keeps the old undo
    return done.length;
  }

  // Put back what the last fill changed, unless the user has changed it since.
  // Returns "undone", "kept" (user changed it) or "stuck" (can't be cleared).
  async function undoOne(h) {
    const el = h.el;
    if (!el.isConnected) return "kept";
    if (h.kind === "text") {
      if (el.value !== h.value) return "kept";
      fire(el, () => nativeSet(el, ""));
      return el.value === "" ? "undone" : "stuck";
    }
    if (h.kind === "select") {
      if (el.selectedIndex !== h.index) return "kept";
      selectIndex(el, h.prev);
      return el.selectedIndex === h.prev ? "undone" : "stuck";
    }
    if (h.kind === "checkbox") {
      if (!el.checked) return "kept";
      el.click();
      return el.checked ? "stuck" : "undone";
    }
    if (h.kind === "radio") {
      if (!el.checked) return "kept";
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "checked").set.call(el, false);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return el.checked ? "stuck" : "undone";
    }
    // Custom dropdown: use its own clear button if it has one (MUI
    // Autocomplete and many others). Not every widget can be emptied again.
    if (!comboShows(h.t, h.text)) return "kept";
    const clear = h.t.root.querySelector(
      'button[aria-label="Clear" i], [role="button"][aria-label="Clear" i], [title="Clear" i], [class*="clear-indicator" i], [class*="clearIndicator" i]'
    );
    if (clear) {
      pointerClick(clear);
    } else if (h.t.editable) {
      el.focus({ preventScroll: true });
      press(el, "Backspace"); // clears clearable React-Select-style widgets
    }
    for (let i = 0; i < 10 && comboHasValue(el, h.t.root); i++) await sleep(50);
    if (expanded(el)) press(el, "Escape");
    if (h.t.editable) el.blur();
    return comboHasValue(el, h.t.root) ? "stuck" : "undone";
  }

  async function undo() {
    const counts = { undone: 0, kept: 0, stuck: 0 };
    const results = [];
    for (const h of history.reverse()) results.push([h, await undoOne(h)]);
    await sleep(50); // let the page re-render
    for (const [h, r] of results) counts[r === "undone" && h.kind === "radio" && h.el.checked ? "stuck" : r]++;
    history = [];
    return counts;
  }

  const undoable = () => history.length;

  // ---------------------------------------------------------------- toast

  let toastHost = null;

  // A short notice in the corner of the page, used when the popup isn't open
  // to show the result (e.g. after the keyboard shortcut), with an Undo button
  // after a successful fill.
  function toast(message, isError, canUndo) {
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
    const text = document.createElement("span");
    text.textContent = String(message);
    box.append(title, text);
    let timer = setTimeout(() => host.remove(), canUndo ? 12000 : 6000);
    if (canUndo) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = "Undo";
      btn.style.cssText =
        "all:initial;display:inline-block;margin-left:10px;padding:2px 10px;border-radius:5px;cursor:pointer;" +
        "font:600 12px/1.6 system-ui,sans-serif;color:#4f46e5;background:#fff;";
      btn.addEventListener("click", (e) => {
        if (!e.isTrusted) return; // only a real click by the user, never the page
        btn.remove();
        text.textContent = "Undoing\u2026";
        chrome.runtime.sendMessage({ type: "UNDO_TAB" }).then(
          (res) => (text.textContent = res?.message || "Couldn't undo. Try the extension popup."),
          () => (text.textContent = "Couldn't undo. Try the extension popup.")
        );
        clearTimeout(timer);
        timer = setTimeout(() => host.remove(), 5000);
      });
      box.append(btn);
    }
    host.attachShadow({ mode: "closed" }).append(box);
    (document.body || document.documentElement).append(host);
    toastHost = host;
  }

  window.__aiAutofill = { version: VERSION, collect, apply, undo, undoable, toast };
})();
