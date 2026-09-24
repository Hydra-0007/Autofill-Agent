// background.js — service worker. Makes the OpenAI call (keeps the API key
// and network request out of page context).

const OPENAI_URL = "https://api.openai.com/v1/chat/completions";

function buildPrompt(profile, fields) {
  return [
    {
      role: "system",
      content:
        "You are a form-filling agent. You are given a user's profile and a list of form fields " +
        "scraped from a web page. For each field, decide the best value using the profile. " +
        "Rules:\n" +
        "- Only return a value when you are reasonably confident it matches the field.\n" +
        "- For 'select' fields, the value MUST be one of the provided options (match by meaning).\n" +
        "- For 'checkbox' fields, return true or false.\n" +
        "- For 'radio' fields, return the option value that should be selected.\n" +
        "- Leave a field out entirely if the profile has no suitable value.\n" +
        "- Never invent sensitive data (passwords, card numbers, SSNs).\n" +
        "Respond ONLY with JSON of the form: " +
        '{"answers":[{"index":<number>,"value":<string|boolean>}]}',
    },
    {
      role: "user",
      content: JSON.stringify({ profile, fields }),
    },
  ];
}

async function callOpenAI(fields) {
  const { profile, apiKey, model } = await chrome.storage.local.get([
    "profile",
    "apiKey",
    "model",
  ]);

  if (!apiKey) return { ok: false, error: "No API key set." };
  if (!profile || Object.keys(profile).length === 0)
    return { ok: false, error: "No profile saved." };

  let resp;
  try {
    resp = await fetch(OPENAI_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: model || "gpt-4o-mini",
        temperature: 0,
        response_format: { type: "json_object" },
        messages: buildPrompt(profile, fields),
      }),
    });
  } catch (e) {
    return { ok: false, error: "Network error contacting OpenAI." };
  }

  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    if (resp.status === 401) return { ok: false, error: "Invalid API key." };
    if (resp.status === 429) return { ok: false, error: "Rate limited / quota exceeded." };
    return { ok: false, error: `OpenAI error ${resp.status}. ${text.slice(0, 120)}` };
  }

  let data;
  try {
    data = await resp.json();
  } catch {
    return { ok: false, error: "Could not parse OpenAI response." };
  }

  const raw = data?.choices?.[0]?.message?.content || "{}";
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
  if (msg?.type === "CALL_OPENAI") {
    callOpenAI(msg.fields).then(sendResponse);
    return true; // async
  }
});
