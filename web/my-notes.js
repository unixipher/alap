// Your own notes, at the side of a call. They have nothing to do with the drawings that everyone sees.
//
// They are another app, Notes, which also has its own address. It opens here in a frame, and only when you want it.
// We tell it which call this is and give it the key for your notes, so you need not log in there again. The notes
// themselves never come to us: we hear only whether there are any, to show them when the call is over.

import * as chat from "./chat.js";
import * as recordings from "./recordings.js";

const $ = (id) => document.getElementById(id);
const button = $("open-notes"); // it moves to the small window with the call, so remember it
export const NOTES = location.hostname === "localhost" ? "http://localhost:5190" : "https://notes.sixsevenlabs.in";

let frame = null;
let isReady = false; // before that, it would not hear us
let context = null; // the call: { room, names, at }
let inCall = false;
let hasWords = false;
let patience = 0;

const tell = (message, to = frame) => isReady && to?.contentWindow?.postMessage(message, NOTES);

export function toggle(open) {
  const hadFocus = $("my-notes").contains(document.activeElement);
  if (open) chat.toggle(false); // there is room for one of them
  $("my-notes").hidden = !open;
  document.body.classList.toggle("chatting", open || !$("chat").hidden);
  button.setAttribute("aria-expanded", open);
  if (open) {
    if (!frame) load();
    frame.focus();
    tell({ type: "focus" });
  } else if (!inCall) unload();
  else if (hadFocus) button.focus();
}

function load() {
  hasWords = isReady = false;
  frame = Object.assign(document.createElement("iframe"), { src: NOTES, title: "My notes" });
  $("notes-wait").hidden = false;
  $("notes-text").textContent = "One moment...";
  $("my-notes").append(frame);
  patience = setTimeout(() => ($("notes-text").textContent = "Your notes do not open. Check your internet, and try again."), 10_000);
}

// First it saves the last words, and then it goes away and frees its memory.
function unload() {
  clearTimeout(patience);
  if (!frame) return;
  const old = frame;
  frame = null;
  old.hidden = true;
  tell({ type: "forget" }, old);
  setTimeout(() => old.remove(), 3000);
}

addEventListener("message", async ({ source, origin, data }) => {
  if (!frame || source !== frame.contentWindow || origin !== NOTES) return;
  if (data.type === "ready") {
    isReady = true;
    const mine = frame;
    const account = await recordings.notesAccount();
    if (mine === frame && context) tell({ type: "call", ...context, account, theme: document.documentElement.dataset.theme });
  } else if (data.type === "written") {
    clearTimeout(patience);
    $("notes-wait").hidden = true;
    hasWords = data.yes === true;
  } else if (data.type === "close") toggle(false);
});

// ---------- the call ----------

export function start(room) {
  if (inCall && context.room === room) return; // the line was broken for a moment
  unload();
  inCall = true;
  context = { room, names: [], at: Date.now() };
}

export function meet(names) {
  if (!inCall || names.every((name) => context.names.includes(name))) return;
  context.names = [...new Set([...context.names, ...names])];
  tell({ type: "names", names: context.names });
}

// If you wrote something, it stays open, so you can download it.
export function end() {
  if (!inCall) return;
  inCall = false;
  tell({ type: "over" });
  toggle(hasWords);
}

// Someone logged out, so nothing may stay on the page.
export function forget() {
  inCall = false;
  toggle(false);
  context = null;
}

export const setTheme = (theme) => tell({ type: "theme", theme });

button.onclick = () => toggle($("my-notes").hidden);
$("close-notes").onclick = () => {
  toggle(false);
  unload(); // it did not open, so the next press tries again
};
