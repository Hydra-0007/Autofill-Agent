# AI Form Autofill Agent (Chrome Extension)

An AI **agent** that reads any web form, figures out what each field is asking
for, and fills it from your saved profile — using **Google Gemini (free tier)**.
Unlike keyword matching, the AI *reasons* about each field, so it handles
unusual, differently named, and brand-new fields, including dropdowns (native
and custom ones like React-Select, MUI, Radix/shadcn and Select2), radio groups,
and checkboxes. Keep several profiles (e.g. Personal and Work), and undo a fill
with one click.

## How it works

```
1. Save your profile once (name, email, address, + a free-text
   "anything else" box for unusual info).
2. On any form, click "Analyze & Fill" (or press Alt+Shift+F).
3. background.js injects content.js into the tab (only now — nothing runs
   on pages you don't fill).
4. content.js collects every empty, visible field into a compact descriptor
   (label, type, name, hints, dropdown/radio options with their text). Radio
   buttons are grouped with their question. Open shadow DOM is included.
   Payment, one-time-code, ID and captcha fields are left out.
5. background.js sends { profile + fields } to Gemini with a strict JSON
   schema and gets back field index -> value.
6. content.js applies each answer, firing focus/input/change/blur events so
   React/Vue/Angular register them, and briefly highlights what it filled.
   Custom dropdowns are opened, filtered by typing where possible, and the
   option with the AI's text is clicked. A choice only counts if the widget
   then shows it.
```

## Files

| File | Purpose |
|------|---------|
| `manifest.json` | MV3 config; on-demand injection via `activeTab` + `scripting` |
| `popup.html/.css/.js` | Profile + Settings (API key, model, test connection, iframe option) + "Analyze & Fill" |
| `content.js` | Collects fields and applies the AI's answers (injected on click) |
| `background.js` | Service worker: orchestrates the fill and calls the Gemini API |
| `icons/` | Toolbar icons |
| `tools/make-icons.js` | Redraws the icons (`node tools/make-icons.js`). For development only, not part of the extension |

To publish on the Chrome Web Store, zip the extension files without `tools/` and `.git/`.

## Setup

1. Get a **free** Gemini API key: https://aistudio.google.com/apikey
2. Open Chrome → `chrome://extensions` → enable **Developer mode**.
3. **Load unpacked** → select the folder you cloned or downloaded this repo
   into (the one with `manifest.json`).
4. Click the extension icon → **Settings** → paste your key, leave the model on
   **Auto-detect** (recommended) → **Test connection**.
5. Fill in your details on the **Profile** tab. Everything saves as you type.
   To keep another set of details (say, Work), pick **+ New profile…** in the
   profile dropdown, give it a name and fill it in. Whichever profile is
   selected there is the one used for filling. **Delete** removes the selected
   profile (click twice to confirm).

## Usage

- Go to a page with a form. Click into the form you want filled (optional —
  if a field is focused, only that form is filled; otherwise the whole page).
- Click the extension icon → **Analyze & Fill**, or press **Alt+Shift+F**
  without opening the popup (change the key at `chrome://extensions/shortcuts`).
- Filled fields flash with a purple outline. **Review them before submitting.**
- If the popup isn't open when the fill finishes, the result appears briefly
  in the corner of the page. Only one fill runs per tab at a time.
- Custom dropdowns take a moment each. If you type or click while that's
  happening, the remaining dropdowns are skipped so your input isn't lost, and
  focus goes back to where you were.
- **Undo**: click **Undo** on that notice, or **Undo last fill** in the popup,
  to empty what the last fill on the page put in. Fields you changed since are
  left alone. Some custom dropdowns have no way to be emptied again (no clear
  button); the message tells you how many to change by hand.

## What it will and won't do

- Only fills **empty** fields — never overwrites what you typed.
- Never unchecks a box, and never ticks terms / consent / privacy / newsletter
  / marketing / "email me" / "save my info" / "remember me" boxes (also when
  the group they sit in is about marketing). Radio questions about these are
  left for you too.
- Skips password, file, search, and hidden fields.
- Skips fields recognised (by label, name or `autocomplete`) as card or bank
  details, one-time codes, passport / ID / licence numbers, or captchas. They
  are never sent to the AI. The AI is also told never to output such data.
- Only counts and highlights a field if the value actually stuck (browsers
  silently reject e.g. `3pm` in a time field).
- Skips fields a human can't see (off-screen, zero-size, transparent, clipped,
  `visibility:hidden`). This stops pages from planting invisible decoy fields
  to collect your profile data.
- Field labels are treated by the AI as untrusted data, not instructions.
- Forms inside iframes from **other** sites (e.g. embedded HubSpot/Typeform)
  are only filled if you enable **Settings → Also fill forms embedded from other
  sites**, which asks for Chrome's all-sites permission. Same-site iframes work
  without it.
- Custom dropdowns (anything with `role="combobox"`) are filled by picking
  the option whose text matches the AI's answer. Dropdowns that already show
  a choice, consent/newsletter dropdowns, and site search boxes are left alone.
  Free-text lookups (address, company) keep the typed text if no suggestion
  matches exactly, instead of picking a different address. Select2/selectWoo
  (e.g. WooCommerce checkout) and Chosen are filled through their real
  `<select>`, but only when their widget is visible and shows the choice.
- Closed shadow DOM and canvas-drawn forms can't be read.

## Privacy

- Your API key and profiles are stored locally via `chrome.storage.local`
  (unencrypted on disk, like other extension data).
- When you click **Analyze & Fill**, the page's field structure **and the
  whole selected profile** are sent to Google's Gemini API. Other profiles
  aren't sent. Nothing is sent otherwise.
- On the **free tier**, Google may use submitted content to improve its
  products (see the Gemini API terms). Don't put anything in your profile you
  wouldn't want sent to Google, and only use it on sites you trust.

## Models

With **Auto-detect**, the extension lists the Gemini models your key can see,
preferring `gemini-3.8-flash`, then `gemini-3.6-flash`, then the `-latest` and
Flash-Lite models. It sends a tiny test request shaped like a real fill to find
one that really works, and **remembers it for a day** so later fills don't spend
quota re-probing. If that model later returns 404 or rejects requests, it
detects again automatically. If a model is overloaded (503), rate-limited (429)
or has a server error (5xx), it retries with backoff and then falls back to
other Flash models. A request that takes more than 25 seconds is cancelled
with a clear error.

Requests use `thinkingLevel: "low"` for speed (dropped automatically if a model
rejects it) and don't set `temperature`. Google has deprecated it, newer models
ignore it, and future ones will reject it.

**Test connection** in Settings checks your key and shows which model is used.
Changing the API key or model in Settings clears the remembered model.

## Extending

- Add more profile inputs in `popup.html` and include their ids in
  `PROFILE_FIELDS` in `popup.js` — the AI automatically uses any profile keys.
  Profiles are stored as `profiles: [{ id, name, data }]` plus
  `activeProfileId`. Data saved by older versions under `profile` is moved
  into a "Personal" profile the first time the popup opens.
- After editing files, click the reload icon on the extension card in
  `chrome://extensions`.
