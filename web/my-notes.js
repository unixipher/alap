// Your own notes, at the side of a call. They have nothing to do with the drawings that everyone sees.
//
// They are another app, Notes, which also has its own address. It opens here in a frame, and only when you want it.
// We tell it which call this is and give it the key for your notes, so you need not log in there again. The notes
// themselves come to this page only for your backup, and never to our server.

import * as chat from "./chat.js";
import * as recordings from "./recordings.js";

const $ = (id) => document.getElementById(id);
const button = $("open-notes"); // it moves to the small window with the call, so remember it
export const NOTES = location.hostname === "localhost" ? "http://localhost:5190" : "https://notes.sixsevenlabs.in";

let frame = null;
let isReady = false; // before that, it would not hear us
let context = null; // the call: { room, names, at }
let inCall = false;
let isUnsaved = false; // then closing the notes would lose them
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
  isUnsaved = isReady = false;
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
    isUnsaved = data.unsaved === true;
  } else if (data.type === "close") toggle(false);
});

// ---------- for the backup ----------

// Asks Notes in a hidden frame. Returns null when it does not answer, or has no key.
async function askNotes(message, wait = 15_000) {
  const account = await recordings.notesAccount();
  if (!account) return null;
  const hidden = Object.assign(document.createElement("iframe"), { src: NOTES, hidden: true, title: "Notes" });
  let hear;
  const answer = await new Promise((done) => {
    const late = setTimeout(done, wait, null);
    hear = ({ source, origin, data }) => {
      if (source !== hidden.contentWindow || origin !== NOTES) return;
      if (data.type === "ready") hidden.contentWindow.postMessage({ ...message, account }, NOTES);
      if (data.type !== "backup") return;
      clearTimeout(late);
      done(data.problem ? null : data);
    };
    addEventListener("message", hear);
    document.body.append(hidden);
  });
  removeEventListener("message", hear);
  hidden.remove();
  return answer;
}
// { notes, gone }, where `gone` has the ids of what you deleted
export const notesFor = () => askNotes({ type: "read all" });
// How many were new or newer than here
export const bringNotes = async (notes) => (await askNotes({ type: "bring back", notes }, 60_000))?.count ?? null;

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

// The notes close with the call. You find them in the Notes app. Only if they could not be saved, they stay, so you can download them.
export function end() {
  if (!inCall) return;
  inCall = false;
  tell({ type: "over" });
  toggle(isUnsaved);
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
