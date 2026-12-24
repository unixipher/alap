// The pages. `show(page)` decides which one is visible.
//
// You start a call and get a link such as ourdomain.com/AbX4. Whoever opens it asks to join, and you let them in.

import { Call, openCamera, SLOTS } from "./call.js";
import * as account from "./login.js";
import * as rooms from "./rooms.js";

const $ = (id) => document.getElementById(id);

let me = null;
let call = null; // your camera and the connection
let room = null; // the call you are in
let stopWatching = null;
let busy = false;

// ---------- small helpers ----------

function show(page) {
  document.body.dataset.page = page;
  toggleAccount(false);
}

function say(text) {
  document.querySelectorAll(".message").forEach((p) => (p.textContent = text));
}

function icon(button, name, label, pressed) {
  button.querySelector("use").setAttribute("href", `#i-${name}`);
  button.setAttribute("aria-label", label);
  button.title = label;
  if (pressed !== undefined) button.setAttribute("aria-pressed", pressed);
}

const HUES = [18, 345, 288, 258, 222, 198, 172]; // colors that white letters are easy to read on

// "Asha Sen" becomes "AS".
function initials(name) {
  const words = name.trim().split(/\s+/);
  const letters = words.length > 1 ? [words[0], words.at(-1)] : words;
  return letters.map((word) => [...word][0] ?? "").join("").toUpperCase() || "?";
}

// A colored circle with the initials, or the photo from Google.
function paint(element, name, photo) {
  let sum = 0;
  for (const letter of name) sum = (sum * 31 + letter.codePointAt(0)) % 9973;
  element.style.setProperty("--hue", HUES[sum % HUES.length]);
  element.textContent = initials(name);
  if (!photo) return;
  const image = new Image();
  image.alt = "";
  image.referrerPolicy = "no-referrer";
  image.onload = () => element.replaceChildren(image);
  image.src = photo;
}

// Runs a button that takes a moment, and ignores more clicks until it is done.
function whenPressed(button, action, onError = (error) => console.warn(error)) {
  button.onclick = async () => {
    if (busy) return;
    busy = button.disabled = true;
    try {
      await action();
    } catch (error) {
      onError(error);
    }
    busy = button.disabled = false;
    drawButtons();
  };
}

function explain(error) {
  console.error(error);
  say(error.constructor === Error ? error.message : "Something went wrong. Please try again.");
}

// ---------- account ----------

function toggleAccount(open) {
  $("account").hidden = !open;
  $("me").setAttribute("aria-expanded", open);
}
$("me").onclick = () => toggleAccount($("account").hidden);
document.addEventListener("click", (e) => {
  if (!e.target.closest("#account, #me")) toggleAccount(false);
});
document.addEventListener("keydown", (e) => e.key === "Escape" && toggleAccount(false));

whenPressed($("google"), () => { say(""); return account.login(); }, explain);
whenPressed($("logout"), () => {
  localStorage.removeItem("recent");
  return account.logout();
});

// ---------- links ----------

const roomInLink = () => location.pathname.match(/^\/([A-Za-z0-9]{4})$/)?.[1] ?? null;
const forgetLink = () => history.replaceState(null, "", "/" + location.search);

function generateRandomString(length = 4) {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = crypto.getRandomValues(new Uint8Array(length));

  return Array.from(bytes, b => chars[b % chars.length]).join("");
}
