// Live captions in another language. Our server passes each caption on to an AI service and saves nothing.
// It gets only the words, not who said them.

import { token } from "./login.js";

// The same list is in server/src/ai.rs. Each name is in its own language, so people find theirs.
export const LANGUAGES = [
  ["ar", "العربية", "Arabic"],
  ["bn", "বাংলা", "Bengali"],
  ["zh", "中文", "Chinese"],
  ["de", "Deutsch", "German"],
  ["es", "Español", "Spanish"],
  ["fr", "Français", "French"],
  ["hi", "हिन्दी", "Hindi"],
  ["ja", "日本語", "Japanese"],
  ["pt", "Português", "Portuguese"],
];

export async function translate(text, to) {
  const reply = await fetch("/translate", {
    method: "POST",
    headers: { authorization: `Bearer ${await token()}`, "content-type": "application/json" },
    body: JSON.stringify({ to, text }),
  });
  if (!reply.ok) throw new Error(`Translation: ${reply.status}`);
  return reply.text();
}
