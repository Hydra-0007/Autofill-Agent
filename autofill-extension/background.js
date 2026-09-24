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

async function callGemini(fields) {
  const { profile, apiKey, model } = await chrome.storage.local.get([
    "profile",
    "apiKey",
    "model",
  ]);

  if (!apiKey) return { ok: false, error: "No Gemini API key set." };
  if (!profile || Object.keys(profile).length === 0)
    return { ok: false, error: "No profile saved." };

  const chosenModel = model || "gemini-2.0-flash";
  const url = `${GEMINI_BASE}/${chosenModel}:generateContent`;

  const body = {
    contents: [
      { role: "user", parts: [{ text: buildPromptText(profile, fields) }] },
    ],
    generationConfig: {
      temperature: 0,
      responseMimeType: "application/json",
    },
  };

  let resp;
  try {
    resp = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify(body),
    });
  } catch (e) {
    return { ok: false, error: "Network error contacting Gemini." };
  }

  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    if (resp.status === 400 || resp.status === 403)
      return { ok: false, error: "Invalid API key or request." };
    if (resp.status === 429)
      return { ok: false, error: "Rate limited / free quota exceeded. Try again shortly." };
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
