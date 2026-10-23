// Profile fields (match input ids in popup.html).
const PROFILE_FIELDS = [
  "name", "firstName", "lastName", "email", "phone",
  "address", "city", "state", "zip", "country",
  "company", "jobTitle", "dob", "extra",
];

const ALL_SITES = { origins: ["<all_urls>"] };

const $ = (id) => document.getElementById(id);
const statusEl = $("status");
const fillBtn = $("fillBtn");
const testBtn = $("testBtn");
const modelEl = $("model");
const allFramesEl = $("allFrames");

let loaded = false; // don't save (and wipe) anything before the saved data is shown
let activeTabId = null;

// --- Tabs ---
document.querySelectorAll(".tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
    tab.classList.add("active");
    $("tab-" + tab.dataset.tab).classList.add("active");
  });
});

// --- Load saved data ---
function load() {
  chrome.storage.local.get(["profile", "apiKey", "model", "resolvedModel"], (data) => {
    const profile = data.profile || {};
    PROFILE_FIELDS.forEach((f) => {
      const el = $(f);
      if (el) el.value = profile[f] || "";
    });
    $("apiKey").value = data.apiKey || "";
    const model = data.model || "auto";
    // Keep a model picked in an older version even if it's no longer listed.
    if (![...modelEl.options].some((o) => o.value === model)) modelEl.add(new Option(model, model));
    modelEl.value = model;
    showModelInfo(data.resolvedModel);
    loaded = true;
  });
  chrome.permissions.contains(ALL_SITES, (has) => (allFramesEl.checked = has));

  chrome.commands.getAll((commands) => {
    const key = commands.find((c) => c.name === "fill-form")?.shortcut;
    if (key) $("shortcutHint").textContent = `Tip: press ${key} on a page to fill it without opening this popup.`;
  });

  // A fill may already be running on this tab (started by the shortcut, or
  // before the popup was closed and reopened).
  chrome.tabs.query({ active: true, currentWindow: true }, ([tab]) => {
    if (!tab) return;
    activeTabId = tab.id;
    chrome.runtime.sendMessage({ type: "FILL_STATUS", tabId: tab.id }, (st) => {
      if (chrome.runtime.lastError || !st?.running) return;
      fillBtn.disabled = true;
      flash("Analyzing form\u2026");
    });
  });
}

function readProfile() {
  const profile = {};
  PROFILE_FIELDS.forEach((f) => {
    const el = $(f);
    if (el && el.value.trim()) profile[f] = el.value.trim();
  });
  return profile;
}

function flash(msg, isError = false) {
  statusEl.textContent = msg;
  statusEl.classList.toggle("error", isError);
}

function showResult(res) {
  flash(res.message || res.error || "Something went wrong.", !res.ok || !res.filled);
}

function showModelInfo(resolved) {
  $("modelInfo").textContent = modelEl.value === "auto" && resolved ? `Auto-detect is using ${resolved}.` : "";
}

function save(cb) {
  if (!loaded) return;
  const payload = {
    profile: readProfile(),
    apiKey: $("apiKey").value.trim(),
    model: modelEl.value,
  };
  chrome.storage.local.get(["apiKey", "model"], (prev) => {
    chrome.storage.local.set(payload, () => {
      // A different key or model choice invalidates the auto-detected model.
      if (prev.apiKey !== payload.apiKey || prev.model !== payload.model) {
        chrome.storage.local.remove(["resolvedModel", "resolvedAt"]);
      }
      cb && cb(payload);
    });
  });
}

// Save as you type: the popup closes (and would lose your edits) as soon as
// you click anywhere else.
document.querySelectorAll("#tab-profile input, #tab-profile textarea, #apiKey, #model").forEach((el) => {
  el.addEventListener("input", () => save());
});

$("saveBtn").addEventListener("click", () => {
  save(() => flash("Saved \u2713"));
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.resolvedModel) showModelInfo(changes.resolvedModel.newValue);
});

// --- Optional permission for cross-site iframes (must run in a user gesture) ---
allFramesEl.addEventListener("change", () => {
  if (allFramesEl.checked) {
    chrome.permissions.request(ALL_SITES, (granted) => {
      allFramesEl.checked = !!granted;
      flash(granted ? "Embedded forms enabled \u2713" : "Permission not granted.", !granted);
    });
  } else {
    chrome.permissions.remove(ALL_SITES, () => flash("Embedded forms disabled."));
  }
});

// --- Test connection ---
testBtn.addEventListener("click", () => {
  save((payload) => {
    if (!payload.apiKey) return flash("Add your Gemini API key first.", true);
    testBtn.disabled = true;
    flash("Testing your key\u2026");
    chrome.runtime.sendMessage({ type: "TEST_CONNECTION" }, (res) => {
      testBtn.disabled = false;
      if (chrome.runtime.lastError || !res) return flash("Something went wrong. Try again.", true);
      if (!res.ok) return flash(res.error, true);
      flash(`Connected \u2713 Using ${res.model}.`);
    });
  });
});

// --- Analyze & Fill ---
fillBtn.addEventListener("click", () => {
  if (!loaded) return;
  fillBtn.disabled = true; // right away, so a double-click can't start two fills
  const fail = (msg) => {
    fillBtn.disabled = false;
    flash(msg, true);
  };
  save((payload) => {
    if (!payload.apiKey) return fail("Add your Gemini API key in Settings.");
    if (Object.keys(payload.profile).length === 0) return fail("Fill in some profile details first.");

    chrome.tabs.query({ active: true, currentWindow: true }, ([tab]) => {
      if (!tab) return fail("No active tab.");
      activeTabId = tab.id;
      flash("Analyzing form\u2026");
      chrome.runtime.sendMessage({ type: "FILL_TAB", tabId: tab.id }, (res) => {
        if (chrome.runtime.lastError || !res) {
          fillBtn.disabled = false;
          return flash("Something went wrong. Try again.", true);
        }
        if (res.busy) return; // one is already running here; FILL_DONE reports it
        fillBtn.disabled = false;
        showResult(res);
      });
    });
  });
});

// A fill on this tab finished (possibly one started before the popup opened).
chrome.runtime.onMessage.addListener((msg, sender) => {
  // Only the background worker sends this (content scripts have sender.tab).
  if (sender.id !== chrome.runtime.id || sender.tab) return;
  if (msg?.type !== "FILL_DONE" || msg.tabId !== activeTabId) return;
  fillBtn.disabled = false;
  showResult(msg.result);
});

load();
