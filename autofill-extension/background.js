// background.js — service worker. Calls the Google Gemini API to decide values
// for the scraped form fields. Keeps the API key and network request out of
// page context.

const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta/models";

function buildPromptText(profile, fields) {
  return (
    "You are a form-filling agent. You are given a user's profile and a list of " +
    "form fields scraped from a web page. For each field, decide the best value " +
    "using the profile.\n" +
    "Rules:\n" +
    "- Only return a value when you are reasonably confident it matches the field.\n" +
    "- For 'select' fields, the value MUST be one of the provided options (match by meaning).\n" +
    "- For 'checkbox' fields, return true or false.\n" +
    "- For 'radio' fields, return the option value that should be selected.\n" +
    "- Omit a field entirely if the profile has no suitable value.\n" +
    "- Never invent sensitive data (passwords, card numbers, SSNs).\n" +
    'Respond ONLY with JSON of the form: {"answers":[{"index":<number>,"value":<string|boolean>}]}\n\n' +
    "DATA:\n" +
    JSON.stringify({ profile, fields })
  );
}

// A tiny, cheap request to check whether a model is actually usable by this
// key. ListModels can report models that 404 on real use ("not available to
// new users"), so we verify with a real call.
async function modelWorks(apiKey, model) {
  try {
    const resp = await fetch(`${GEMINI_BASE}/${model}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: "ping" }] }],
        generationConfig: { maxOutputTokens: 1 },
      }),
    });
    // Only 200 counts during detection so we skip temporarily-overloaded (503)
    // models and land on one that is actually responding.
    return resp.ok;
  } catch {
    return false;
  }
}

// Discover a model this key can ACTUALLY use. Returns { model } or { error }.
async function discoverModel(apiKey) {
  // 1) Get the list the key can see.
  let listResp;
  try {
    listResp = await fetch(GEMINI_BASE, { headers: { "x-goog-api-key": apiKey } });
  } catch {
    return { error: "Network error while listing models." };
  }
  const listText = await listResp.text().catch(() => "");
  let data = {};
  try {
    data = JSON.parse(listText);
  } catch {}

  if (!listResp.ok) {
    const msg = data?.error?.message || listText.slice(0, 160) || `HTTP ${listResp.status}`;
    return { error: `List models failed: ${msg}` };
  }

  const listed = (data.models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes("generateContent"))
    .map((m) => m.name.replace(/^models\//, ""))
    // Skip non-text/media/experimental helpers.
    .filter((n) => !/embedding|aqa|imagen|veo|tts|image|lyria|robotics|transcribe|computer-use|deep-research|antigravity|omni/i.test(n));

  // 2) Build a preference order: newest flash first, plus known-good fallbacks.
  const preferredNames = [
    "gemini-3.6-flash",
    "gemini-flash-latest",
    "gemini-3.5-flash",
    "gemini-flash-lite-latest",
    "gemini-3.5-flash-lite",
  ];
  const ordered = [
    ...preferredNames.filter((n) => listed.includes(n)),
    ...listed.filter((n) => /flash/.test(n) && !preferredNames.includes(n)),
    ...listed.filter((n) => !/flash/.test(n)),
  ];

  // 3) Verify candidates with a real call; return the first that works.
  for (const model of ordered) {
    if (await modelWorks(apiKey, model)) return { model };
  }

  return {
    error:
      "None of the available models accepted a request with this key. " +
      "Check that your key is from aistudio.google.com/apikey and your region is supported.",
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Models to fall back to when one is overloaded (503). Ordered by preference.
const FALLBACK_MODELS = [
  "gemini-3.6-flash",
  "gemini-3.5-flash",
  "gemini-flash-latest",
  "gemini-flash-lite-latest",
  "gemini-3.5-flash-lite",
];

async function requestOnce(apiKey, model, profile, fields) {
  const url = `${GEMINI_BASE}/${model}:generateContent`;
  const body = {
    contents: [
      { role: "user", parts: [{ text: buildPromptText(profile, fields) }] },
    ],
    generationConfig: { temperature: 0, responseMimeType: "application/json" },
  };
  return fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
    body: JSON.stringify(body),
  });
}

// Try one model, retrying on 503 (overloaded) / 429 (rate limit) with backoff.
async function requestWithRetry(apiKey, model, profile, fields, attempts = 3) {
  let resp;
  for (let i = 0; i < attempts; i++) {
    resp = await requestOnce(apiKey, model, profile, fields);
    if (resp.status !== 503 && resp.status !== 429) return resp; // done (ok or hard error)
    if (i < attempts - 1) await sleep(700 * (i + 1)); // 0.7s, 1.4s backoff
  }
  return resp; // last response (still 503/429)
}

async function callGemini(fields) {
  const { profile, apiKey, model } = await chrome.storage.local.get([
    "profile",
    "apiKey",
    "model",
  ]);

  if (!apiKey) return { ok: false, error: "No Gemini API key set." };
  if (!profile || Object.keys(profile).length === 0)
    return { ok: false, error: "No profile saved." };

  let chosenModel = model || "gemini-3.6-flash";

  // If the user picked "auto", discover a working model up front.
  if (chosenModel === "auto") {
    const found = await discoverModel(apiKey);
    if (found.error) return { ok: false, error: found.error };
    chosenModel = found.model;
  }

  // Build the list of models to try: the chosen one first, then fallbacks.
  const tryList = [chosenModel, ...FALLBACK_MODELS.filter((m) => m !== chosenModel)];

  let resp;
  for (const model of tryList) {
    try {
      resp = await requestWithRetry(apiKey, model, profile, fields);
    } catch {
      return { ok: false, error: "Network error contacting Gemini." };
    }

    if (resp.ok) {
      chosenModel = model;
      break;
    }
    // 503/429 -> this model is busy/limited; try the next fallback model.
    if (resp.status === 503 || resp.status === 429) continue;
    // 404 -> model unavailable for this key; try the next one.
    if (resp.status === 404) continue;
    // Any other hard error -> stop and report it.
    break;
  }

  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    if (resp.status === 400 || resp.status === 403)
      return { ok: false, error: `Invalid API key or request. ${text.slice(0, 120)}` };
    if (resp.status === 503)
      return {
        ok: false,
        error: "All models are busy right now (503). Please try again in a moment.",
      };
    if (resp.status === 429)
      return { ok: false, error: "Rate limited / free quota exceeded. Try again shortly." };
    if (resp.status === 404)
      return {
        ok: false,
        error: "No supported model found. Try the 'Auto-detect' model option.",
      };
    return { ok: false, error: `Gemini error ${resp.status}. ${text.slice(0, 120)}` };
  }

  let data;
  try {
    data = await resp.json();
  } catch {
    return { ok: false, error: "Could not parse Gemini response." };
  }

  // Gemini returns candidates[0].content.parts[0].text
  const raw =
    data?.candidates?.[0]?.content?.parts?.map((p) => p.text).join("") || "{}";

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: "AI returned invalid JSON." };
  }

  const answers = Array.isArray(parsed.answers) ? parsed.answers : [];
  return { ok: true, answers };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === "CALL_AI") {
    callGemini(msg.fields).then(sendResponse);
    return true; // async
  }
});
