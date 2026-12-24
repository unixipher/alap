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

function openFirstPage() {
  stopWatching?.();
  stopWatching = null;
  const id = roomInLink();
  if (!id) return goHome();
  // This tab made the link, and the page was loaded again.
  const mine = sessionStorage.room === id;
  $("join-title").textContent = mine ? "Continue your call?" : "Video call";
  $("join-text").textContent = mine ? "Your link still works." : "One moment...";
  $("enter").disabled = !mine;
  show("join");
  if (mine) return;
  stopWatching = rooms.watchRoom(id, me.name, (names, problem) => {
    if (call) return;
    const full = names.length > SLOTS;
    $("enter").disabled = busy || !names.length || full;
    $("join-title").textContent = names.length ? `Join ${list(names)}?` : "Nobody is here yet";
    $("join-text").textContent = problem
      ?? (full ? "This call is full."
        : names.length ? "They will let you in."
        : "Keep this page open. You can join when they start the call.");
  });
}

function goHome() {
  forgetLink();
  drawRecent();
  show("home");
}

addEventListener("popstate", () => me && !call && openFirstPage());

// A call ID is the last part of a link. The whole link works too.
$("by-id").onsubmit = (event) => {
  event.preventDefault();
  const id = $("call-id").value.trim().match(/(?:^|\/)([A-Za-z0-9]{4})\/?$/)?.[1];
  if (!id) return say("A call ID has 4 letters or numbers, such as AbX4.");
  say("");
  $("call-id").value = "";
  history.pushState(null, "", `/${id}${location.search}`);
  openFirstPage();
};

// ---------- recent calls ----------
//
// They are saved only in this browser: [{ id, names, at }]

const FEW = 3;
let allCalls = false;

function recentCalls() {
  try {
    return JSON.parse(localStorage.recent) ?? [];
  } catch {
    return [];
  }
}

function remember(id, names) {
  const old = recentCalls().find((past) => past.id === id && Date.now() - past.at < 12 * 3600_000);
  const everyone = [...new Set([...(old?.names ?? []), ...names])];
  const others = recentCalls().filter((past) => past !== old && past.id !== id);
  localStorage.recent = JSON.stringify([{ id, names: everyone, at: old?.at ?? Date.now() }, ...others].slice(0, 20));
}

function drawRecent() {
  const calls = recentCalls();
  $("recent").hidden = !calls.length;
  $("view-all").hidden = allCalls || calls.length <= FEW;
  $("calls").replaceChildren(...calls.slice(0, allCalls ? undefined : FEW).map(({ id, names, at }) => {
    const row = $("past-call").content.cloneNode(true).firstElementChild;
    row.querySelector("strong").textContent = list(names);
    const day = new Date(at).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
    const time = new Date(at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
    row.querySelector(".quiet").textContent = `${day} • ${time}`;
    const button = row.querySelector("button");
    button.setAttribute("aria-label", `Join again: ${list(names)}`);
    whenPressed(button, () => enter(id, "back"), explain);
    return row;
  }));
}
$("view-all").querySelector("button").onclick = () => {
  allCalls = true;
  drawRecent();
};

// "Asha", "Asha and Ravi", "Asha, Ravi and Mina"
const list = (names) => names.join(", ").replace(/, ([^,]*)$/, " and $1");
