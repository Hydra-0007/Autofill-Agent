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

const profileSelect = $("profileSelect");
const deleteBtn = $("deleteProfile");
const undoBtn = $("undoBtn");
const NEW_PROFILE = "__new__";

let loaded = false; // don't save (and wipe) anything before the saved data is shown
let activeTabId = null;
let profiles = []; // [{ id, name, data: { firstName, ... } }]
let activeId = null;

const newId = () => crypto.randomUUID();
const activeProfile = () => profiles.find((p) => p.id === activeId) || profiles[0];

// --- Tabs ---
document.querySelectorAll(".tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
    tab.classList.add("active");
    $("tab-" + tab.dataset.tab).classList.add("active");
  });
});

// --- Profiles ---
function renderProfiles() {
  const p = activeProfile();
  profileSelect.replaceChildren(
    ...profiles.map((x) => new Option(x.name || "Unnamed profile", x.id)),
    new Option("+ New profile\u2026", NEW_PROFILE)
  );
  profileSelect.value = p.id;
  $("profileName").value = p.name || "";
  PROFILE_FIELDS.forEach((f) => {
    const el = $(f);
    if (el) el.value = p.data?.[f] || "";
  });
  deleteBtn.disabled = profiles.length < 2;
  resetDelete();
}

profileSelect.addEventListener("change", () => {
  if (profileSelect.value === NEW_PROFILE) {
    const p = { id: newId(), name: `Profile ${profiles.length + 1}`, data: {} };
    profiles.push(p);
    activeId = p.id;
    renderProfiles();
    save(() => flash(`Created "${p.name}". Rename it and fill in its details.`));
    $("profileName").focus();
    $("profileName").select();
    return;
  }
  activeId = profileSelect.value;
  renderProfiles();
  save(() => flash(`Using "${activeProfile().name}" for filling.`));
});

// Deleting takes a second click to confirm.
let deleteTimer = null;
function resetDelete() {
  clearTimeout(deleteTimer);
  deleteBtn.textContent = "Delete";
  deleteBtn.classList.remove("danger");
}
deleteBtn.addEventListener("click", () => {
  if (profiles.length < 2) return;
  if (!deleteBtn.classList.contains("danger")) {
    deleteBtn.textContent = "Sure?";
    deleteBtn.classList.add("danger");
    deleteTimer = setTimeout(resetDelete, 3000);
    return;
  }
  const gone = activeProfile();
  profiles = profiles.filter((p) => p.id !== gone.id);
  activeId = profiles[0].id;
  renderProfiles();
  save(() => flash(`Deleted "${gone.name}".`));
});

// --- Load saved data ---
function load() {
  chrome.storage.local.get(["profiles", "activeProfileId", "profile", "apiKey", "model", "resolvedModel"], (data) => {
    profiles = Array.isArray(data.profiles) ? data.profiles.filter((p) => p && p.id) : [];
    if (!profiles.length) {
      // Older versions kept a single profile under "profile".
      profiles = [{ id: newId(), name: "Personal", data: data.profile || {} }];
    }
    activeId = profiles.some((p) => p.id === data.activeProfileId) ? data.activeProfileId : profiles[0].id;
    renderProfiles();
    $("apiKey").value = data.apiKey || "";
    const model = data.model || "auto";
    // Keep a model picked in an older version even if it's no longer listed.
    if (![...modelEl.options].some((o) => o.value === model)) modelEl.add(new Option(model, model));
    modelEl.value = model;
    showModelInfo(data.resolvedModel);
    loaded = true;
    if (!Array.isArray(data.profiles)) {
      save(() => chrome.storage.local.remove("profile")); // finish the migration
    }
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
      if (chrome.runtime.lastError || !st) return;
      undoBtn.hidden = !st.undoable;
      if (!st.running) return;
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
  if (res.ok && res.filled) undoBtn.hidden = false;
}

function showModelInfo(resolved) {
  $("modelInfo").textContent = modelEl.value === "auto" && resolved ? `Auto-detect is using ${resolved}.` : "";
}

function save(cb) {
  if (!loaded) return;
  // The form always shows the active profile, so write the form back into it.
  const p = activeProfile();
  p.data = readProfile();
  p.name = $("profileName").value.trim() || "Unnamed profile";
  const payload = {
    profiles,
    activeProfileId: p.id,
    apiKey: $("apiKey").value.trim(),
    model: modelEl.value,
  };
  chrome.storage.local.get(["apiKey", "model"], (prev) => {
    chrome.storage.local.set(payload, () => {
      // A different key or model choice invalidates the auto-detected model.
      if (prev.apiKey !== payload.apiKey || prev.model !== payload.model) {
        chrome.storage.local.remove(["resolvedModel", "resolvedAt"]);
      }
      cb && cb({ ...payload, profile: p.data });
    });
  });
}

// Save as you type: the popup closes (and would lose your edits) as soon as
// you click anywhere else.
document.querySelectorAll("#tab-profile input, #tab-profile textarea, #apiKey, #model").forEach((el) => {
  el.addEventListener("input", () => save());
});

$("profileName").addEventListener("input", () => {
  const opt = [...profileSelect.options].find((o) => o.value === activeId);
  if (opt) opt.textContent = $("profileName").value.trim() || "Unnamed profile";
});

// --- Undo the last fill on this tab ---
undoBtn.addEventListener("click", () => {
  if (activeTabId == null) return;
  undoBtn.disabled = true;
  chrome.runtime.sendMessage({ type: "UNDO_TAB", tabId: activeTabId }, (res) => {
    undoBtn.disabled = false;
    if (chrome.runtime.lastError || !res) return flash("Couldn't undo. Try again.", true);
    flash(res.message, !res.ok);
    if (res.ok) undoBtn.hidden = true;
  });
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
