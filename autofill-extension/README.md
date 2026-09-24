# AI Form Autofill Agent (Chrome Extension)

An AI **agent** that reads any web form, figures out what each field is asking
for, and fills it from your saved profile — using **Google Gemini (free tier)**.
Unlike keyword matching, the AI *reasons* about each field, so it handles
unusual, differently named, and brand-new fields, including dropdowns, radios,
and checkboxes.

## How it works

```
1. Save your profile once (name, email, address, + a free-text
   "anything else" box for unusual info).
2. On any form, click "Analyze & Fill".
3. content.js scrapes every field into a compact descriptor
   (label, name, id, type, placeholder, and options for dropdowns).
4. background.js sends { profile + fields } to Gemini and asks it to
   return a JSON mapping of field index -> value.
5. content.js applies each answer, firing input/change events so
   React/Vue/Angular sites register the values.
```

## Files

| File | Purpose |
|------|---------|
| `manifest.json` | MV3 config; allows requests to generativelanguage.googleapis.com |
| `popup.html/.css/.js` | Profile + Settings (API key, model) + "Analyze & Fill" |
| `content.js` | Scrapes fields and applies the AI's answers |
| `background.js` | Service worker that calls the Gemini API |
| `icons/` | Toolbar icons |

## Setup

1. Get a **free** Gemini API key: https://aistudio.google.com/apikey
   (no credit card required for the free tier).
2. Open Chrome → `chrome://extensions` → enable **Developer mode**.
3. **Load unpacked** → select the `autofill-extension` folder.
4. Click the extension icon → **Settings** tab → paste your Gemini API key,
   choose a model (`gemini-2.5-flash` recommended, or **Auto-detect** to let the
   extension pick a model your key supports) → **Save**.
5. Fill in your details on the **Profile** tab → **Save**.

## Usage

- Go to any page with a form.
- Click the extension icon → **Analyze & Fill**.
- The popup reports how many fields the AI filled.

## Cost

The Gemini **free tier** covers typical personal use at no charge (rate limits
apply per your Google AI Studio project). No credit card needed to start.

## Privacy & safety

- Your API key and profile are stored locally via `chrome.storage.local` —
  never sent anywhere except directly to Google when you click **Analyze & Fill**.
- When you fill a form, the **field structure** (labels/names/placeholders) **and
  your profile** are sent to Gemini so it can decide values. Only use it on sites
  you trust.
- Password fields are never scraped or filled, and the agent is instructed never
  to invent sensitive data (cards, SSNs).

## Note on API keys

Google retires model names over time, and some models shown by ListModels are
**not usable by new keys** (calling them returns 404 "no longer available to new
users"). Because of this, **Auto-detect** doesn't just trust the list — it sends
a tiny test request to each candidate and picks the first that actually responds
with 200. If a specific model 404s, the extension automatically re-detects and
retries. Recommended: leave the model on **Auto-detect**.

Google is also migrating from "standard" to "auth" API keys during 2026. Use the
current key type Google AI Studio gives you and paste it into Settings.

## Extending

- Add more profile inputs in `popup.html` and include their ids in
  `PROFILE_FIELDS` in `popup.js` — the AI automatically uses any profile keys.
- After editing files, click the reload icon on the extension card in
  `chrome://extensions`.
