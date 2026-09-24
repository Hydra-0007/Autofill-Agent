// Profile fields (match input ids in popup.html).
const PROFILE_FIELDS = [
  "name", "firstName", "lastName", "email", "phone",
  "address", "city", "state", "zip", "country",
  "company", "jobTitle", "dob", "extra",
];

const statusEl = document.getElementById("status");
const fillBtn = document.getElementById("fillBtn");

// --- Tabs ---
document.querySelectorAll(".tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
    tab.classList.add("active");
    document.getElementById("tab-" + tab.dataset.tab).classList.add("active");
  });
});

// --- Load saved data ---
function load() {
  chrome.storage.local.get(["profile", "apiKey", "model"], (data) => {
    const profile = data.profile || {};
    PROFILE_FIELDS.forEach((f) => {
      const el = document.getElementById(f);
      if (el) el.value = profile[f] || "";
    });
    document.getElementById("apiKey").value = data.apiKey || "";
    document.getElementById("model").value = data.model || "gemini-2.0-flash";
  });
}

function readProfile() {
  const profile = {};
  PROFILE_FIELDS.forEach((f) => {
    const el = document.getElementById(f);
    if (el && el.value.trim()) profile[f] = el.value.trim();
  });
  return profile;
}

function flash(msg, isError = false) {
  statusEl.textContent = msg;
  statusEl.classList.toggle("error", isError);
}

function save(cb) {
  const payload = {
    profile: readProfile(),
    apiKey: document.getElementById("apiKey").value.trim(),
    model: document.getElementById("model").value,
  };
  chrome.storage.local.set(payload, () => cb && cb(payload));
}

document.getElementById("saveBtn").addEventListener("click", () => {
  save(() => flash("Saved \u2713"));
});

// --- Analyze & Fill ---
document.getElementById("fillBtn").addEventListener("click", () => {
  save((payload) => {
    if (!payload.apiKey) {
      flash("Add your Gemini API key in Settings.", true);
      return;
    }
    if (Object.keys(payload.profile).length === 0) {
      flash("Fill in some profile details first.", true);
      return;
    }

    fillBtn.disabled = true;
    flash("Analyzing form\u2026");

    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tab = tabs[0];
      if (!tab) {
        fillBtn.disabled = false;
        return flash("No active tab.", true);
      }
      chrome.tabs.sendMessage(tab.id, { type: "AI_AUTOFILL" }, (res) => {
        fillBtn.disabled = false;
        if (chrome.runtime.lastError) {
          return flash("Can't run on this page (try a normal website).", true);
        }
        if (!res || !res.ok) {
          return flash((res && res.error) || "Something went wrong.", true);
        }
        flash(
          res.filled > 0
            ? `AI filled ${res.filled} field(s) \u2713`
            : "AI found no fields to fill.",
          res.filled === 0
        );
      });
    });
  });
});

load();
