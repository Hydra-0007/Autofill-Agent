// Profile fields (match input ids in popup.html).
const PROFILE_FIELDS = [
  "name", "firstName", "lastName", "email", "phone",
  "address", "city", "state", "zip", "country",
  "company", "jobTitle", "dob", "extra", "answers",
];

const ALL_SITES = { origins: ["<all_urls>"] };

const statusEl = document.getElementById("status");
const fillBtn = document.getElementById("fillBtn");
const allFramesEl = document.getElementById("allFrames");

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
    document.getElementById("model").value = data.model || "auto";
  });
  chrome.permissions.contains(ALL_SITES, (has) => (allFramesEl.checked = has));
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
  chrome.storage.local.get(["apiKey", "model"], (prev) => {
    chrome.storage.local.set(payload, () => {
      // A different key or model choice invalidates the auto-detected model.
      if (prev.apiKey !== payload.apiKey || prev.model !== payload.model) {
        chrome.storage.local.remove("resolvedModel");
      }
      cb && cb(payload);
    });
  });
}

document.getElementById("saveBtn").addEventListener("click", () => {
  save(() => flash("Saved \u2713"));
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

// --- Analyze & Fill ---
fillBtn.addEventListener("click", () => {
  save((payload) => {
    if (!payload.apiKey) return flash("Add your Gemini API key in Settings.", true);
    if (Object.keys(payload.profile).length === 0) return flash("Fill in some profile details first.", true);

    fillBtn.disabled = true;
    flash("Analyzing form\u2026");

    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tab = tabs[0];
      if (!tab) {
        fillBtn.disabled = false;
        return flash("No active tab.", true);
      }
      chrome.runtime.sendMessage({ type: "FILL_TAB", tabId: tab.id }, (res) => {
        fillBtn.disabled = false;
        if (chrome.runtime.lastError || !res) {
          return flash("Something went wrong. Try again.", true);
        }
        if (!res.ok) return flash(res.error || "Something went wrong.", true);
        if (res.found === 0) return flash("No empty, visible form fields found on this page.", true);
        flash(
          res.filled > 0
            ? `AI filled ${res.filled} field(s) \u2713 Please review before submitting.`
            : "AI didn't find anything in your profile that matches these fields.",
          res.filled === 0
        );
      });
    });
  });
});

load();
