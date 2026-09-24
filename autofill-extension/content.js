// content.js — scrapes the page's form fields, asks the AI (via background)
// what to put in each, then fills them.

// ---- Scrape one element into a compact descriptor the AI can reason about ----
function labelFor(el) {
  if (el.id) {
    const l = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
    if (l && l.innerText.trim()) return l.innerText.trim();
  }
  const wrap = el.closest("label");
  if (wrap && wrap.innerText.trim()) return wrap.innerText.trim();
  if (el.getAttribute("aria-label")) return el.getAttribute("aria-label").trim();
  return "";
}

function isVisible(el) {
  return !(el.disabled || el.readOnly || el.hidden || el.offsetParent === null);
}

// Collect fields and give each a stable index so we can match AI answers back.
function collectFields() {
  const descriptors = [];
  const elements = [];
  const SKIP = ["password", "hidden", "submit", "button", "file", "image", "reset"];

  document.querySelectorAll("input, textarea, select").forEach((el) => {
    if (!isVisible(el)) return;
    const type = (el.type || el.tagName).toLowerCase();
    if (SKIP.includes(type)) return;

    const d = {
      index: elements.length,
      tag: el.tagName.toLowerCase(),
      type,
      label: labelFor(el),
      name: el.name || "",
      id: el.id || "",
      placeholder: el.placeholder || "",
      autocomplete: el.getAttribute("autocomplete") || "",
    };

    // For selects and radio groups, include the choosable options.
    if (el.tagName.toLowerCase() === "select") {
      d.options = Array.from(el.options).map((o) => o.value || o.text).slice(0, 60);
    }
    if (type === "radio" || type === "checkbox") {
      d.value = el.value;
      d.groupName = el.name;
    }

    descriptors.push(d);
    elements.push(el);
  });

  return { descriptors, elements };
}

// ---- Apply a value, firing events frameworks listen for ----
function setNativeValue(el, value) {
  const proto = el instanceof HTMLTextAreaElement
    ? HTMLTextAreaElement.prototype
    : el instanceof HTMLSelectElement
      ? HTMLSelectElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (setter) setter.call(el, value);
  else el.value = value;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

function applyAnswer(el, answer) {
  const type = (el.type || el.tagName).toLowerCase();

  if (el.tagName.toLowerCase() === "select") {
    const opt = Array.from(el.options).find(
      (o) =>
        o.value === answer ||
        o.text.trim().toLowerCase() === String(answer).trim().toLowerCase()
    );
    if (opt) {
      el.value = opt.value;
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    }
    return false;
  }

  if (type === "checkbox") {
    const want = answer === true || /^(true|yes|on|1|checked)$/i.test(String(answer));
    if (el.checked !== want) el.click();
    return true;
  }

  if (type === "radio") {
    if (String(el.value).toLowerCase() === String(answer).toLowerCase()) {
      if (!el.checked) el.click();
      return true;
    }
    return false;
  }

  setNativeValue(el, String(answer));
  return true;
}

// ---- Main entry: triggered by the popup ----
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type !== "AI_AUTOFILL") return;

  const { descriptors, elements } = collectFields();
  if (descriptors.length === 0) {
    sendResponse({ ok: true, filled: 0 });
    return true;
  }

  // Ask the background worker to call the AI (Gemini).
  chrome.runtime.sendMessage({ type: "CALL_AI", fields: descriptors }, (res) => {
    if (!res || !res.ok) {
      sendResponse({ ok: false, error: (res && res.error) || "AI request failed." });
      return;
    }

    let filled = 0;
    // res.answers: [{ index, value }]
    (res.answers || []).forEach(({ index, value }) => {
      const el = elements[index];
      if (el != null && value !== "" && value != null) {
        if (applyAnswer(el, value)) filled++;
      }
    });
    sendResponse({ ok: true, filled });
  });

  return true; // keep the message channel open for async response
});
