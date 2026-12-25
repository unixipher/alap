// Sums up a recorded call with an AI service. Our server passes the transcript on to it and saves nothing.
//
// The names of the people stay here: the service reads "Person 1" and "Person 2", and we put the names back.

import { token } from "./login.js";

// First names that are also normal words. With a small letter, they are only words.
const WORDS = new Set(["art", "bill", "dawn", "faith", "grace", "hope", "joy", "mark", "may", "pat", "rose", "will"]);

// Returns [the transcript without names, what puts them back].
export function hideNames(lines, others = []) {
  const people = [...new Set([...lines.map(({ name }) => name), ...others])];
  const hidden = new Map(); // a name in small letters -> what we write
  people.forEach((name, n) => hidden.set(name.toLowerCase(), `Person ${n + 1}`));
  people.forEach((name, n) => {
    const first = name.split(/\s+/)[0].toLowerCase();
    if (first.length < 2 || first === name.toLowerCase()) return;
    hidden.set(first, hidden.has(first) ? "Someone" : `Person ${n + 1}`); // two people may have the same first name
  });
  const all = [...hidden.keys()].sort((a, b) => b.length - a.length).map((name) => name.replace(/[^\p{L}\p{N}\s]/gu, "\\$&"));
  const names = new RegExp(`(?<![\\p{L}\\p{N}])(?:${all.join("|")})(?![\\p{L}\\p{N}])`, "giu");
  const hide = (text) => text.replace(names, (found) => {
    const small = found.toLowerCase();
    return WORDS.has(small) && found === small ? found : hidden.get(small) ?? found;
  });
  return [
    lines.map(({ name, text }) => `Person ${people.indexOf(name) + 1}: ${hide(text)}`).join("\n"),
    (text) => text.replace(/Person (\d+)/g, (found, n) => people[n - 1] ?? found),
  ];
}

let known;
// "summaries" and "translations" each have their own AI service. Without a key for it, the server cannot do that one.
// "schedule" needs the secret of the server, as links without it work only until the server starts again.
export const setting = (what) => (known ??= fetch("/settings.json").then((reply) => reply.json())
  .catch(() => { known = null; return {}; })).then((settings) => settings[what]);
export const available = (what = "summaries") => setting(what).then(Boolean);

const PROBLEMS = { 413: "This call is too long for a summary.", 429: "You made many summaries. Please try again in an hour." };

// Returns { summary, points, decisions, todos: [{ who, what }] }.
export async function make({ lines, names }) {
  const [text, back] = hideNames(lines, names);
  const reply = await fetch("/summary", { method: "POST", headers: { authorization: `Bearer ${await token()}` }, body: text });
  if (!reply.ok) throw Object.assign(new Error(`Summary: ${reply.status}`), { say: PROBLEMS[reply.status] });
  const { summary, points, decisions, todos } = await reply.json();
  return {
    summary: back(summary), points: points.map(back), decisions: decisions.map(back),
    todos: todos.map(({ who, what }) => ({ who: back(who), what: back(what) })),
  };
}
