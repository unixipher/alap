// The chat, at the side of a call. Each message goes to everyone, or to one person.
//
// Messages live only in this page, and are gone when you leave the call.

import * as myNotes from "./my-notes.js";
import { paint } from "./paint.js";
import * as sound from "./sound.js";

const $ = (id) => document.getElementById(id);
const button = $("open-chat"); // it moves to the small window with the call, so remember it
const MAX_TEXT = 2000;
const KEEP = 200; // older messages go away, so a long call needs no more memory
const isPhone = matchMedia("(pointer: coarse)").matches;

let send = null; // send(keys, message) locks a message for these people
let people = []; // the others in the call
let names = new Map(); // also of people who left, as their last message may come late
let to = ""; // the key of one person, or "" for everyone. A key stays the same when their line breaks.
let toName = "";
let unread = 0;
let sending = false;
let roomName = ""; // while there are breakout rooms

export function start(sendTo) {
  end();
  send = sendTo;
}

// Leaves nothing behind for the next call.
export function end() {
  send = null;
  people = [];
  names = new Map();
  to = toName = roomName = "";
  sending = false;
  $("messages").replaceChildren();
  $("words").value = "";
  toggle(false);
  setUnread(0);
  drawPeople();
}

export function toggle(open) {
  const hadFocus = $("chat").contains(document.activeElement);
  if (open) myNotes.toggle(false); // there is room for one of them
  $("chat").hidden = !open;
  if (!open) toggleList(false);
  document.body.classList.toggle("chatting", open || !$("my-notes").hidden);
  button.setAttribute("aria-expanded", open);
  if (open) {
    setUnread(0);
    $("messages").scrollTop = $("messages").scrollHeight;
    if (!isPhone) $("words").focus(); // on a phone, the keyboard would cover the messages
  } else if (hadFocus) button.focus();
}

function setUnread(count) {
  unread = count;
  const badge = button.querySelector(".count");
  badge.hidden = !count;
  badge.textContent = count > 9 ? "9+" : count;
  button.setAttribute("aria-label", count ? `Chat, ${count} new` : "Chat");
}

// ---------- whom it goes to ----------

export function setPeople(list) {
  const same = list.length === people.length && list.every(({ id, name }, n) => id === people[n].id && name === people[n].name);
  people = list;
  for (const { id, name } of list) names.set(id, name);
  if (!same) drawPeople();
}

// Messages reach only the people in your room, so the list says where you were when they came.
export function setRoom(name, isNew) {
  roomName = name;
  if (isNew) {
    const line = Object.assign(document.createElement("li"), { className: "place", textContent: `You are in ${name || "the main room"}` });
    $("messages").append(line);
    line.scrollIntoView({ block: "nearest" });
  }
  drawPeople();
}

const isGone = () => Boolean(to) && !people.some(({ key }) => key === to);

function choices() {
  const all = [{ key: "", name: "Everyone" }, ...people];
  // Someone who left stays chosen. Changing to "Everyone" by itself could show a private message to all.
  if (isGone()) all.push({ key: to, name: `${toName} (${roomName ? "not here" : "left"})` });
  return all;
}

function drawPeople() {
  $("to-name").textContent = choices().find(({ key }) => key === to).name;
  if (!$("to-list").hidden) drawList();
  drawNote();
}

function drawNote(problem = "") {
  $("chat-note").textContent = problem
    || (!people.length ? "Nobody else is here yet."
      : isGone() ? `${toName} is not ${roomName ? "in this room" : "in the call any more"}. Choose someone else.`
      : to ? `Only ${toName} will see this.` : roomName ? `Only people in ${roomName} will see this.` : "");
  $("send-words").disabled = !people.length || isGone();
}

// Our own list, as the one of the system looks different everywhere. The focus stays on the field, and `active` is
// the key of the line that Enter would choose.
let active = "";

function drawList() {
  if (!choices().some(({ key }) => key === active)) active = to;
  $("to-list").replaceChildren(...choices().map(({ key, name }, n) => {
    const line = document.createElement("li");
    line.id = `to-${n}`;
    line.role = "option";
    line.ariaSelected = String(key === to);
    line.dataset.key = key;
    const circle = Object.assign(document.createElement("span"), { className: "avatar", ariaHidden: "true" });
    if (key) paint(circle, name);
    else {
      circle.classList.add("all");
      circle.innerHTML = '<svg><use href="#i-people"/></svg>';
    }
    line.append(circle, Object.assign(document.createElement("span"), { textContent: name }));
    line.insertAdjacentHTML("beforeend", '<svg aria-hidden="true"><use href="#i-check"/></svg>');
    return line;
  }));
  setActive(active);
}

function setActive(key, scroll = true) {
  active = key;
  for (const line of $("to-list").children) {
    const isActive = line.dataset.key === key;
    line.classList.toggle("active", isActive);
    if (!isActive) continue;
    $("to").setAttribute("aria-activedescendant", line.id);
    if (scroll) line.scrollIntoView({ block: "nearest" });
  }
}

function toggleList(open) {
  if (open === !$("to-list").hidden) return;
  $("to-list").hidden = !open;
  $("to").setAttribute("aria-expanded", open);
  if (open) {
    active = to;
    drawList();
  } else {
    $("to").removeAttribute("aria-activedescendant");
    $("to-list").replaceChildren();
  }
}

function choose(key) {
  if (key !== to) {
    to = key;
    toName = people.find((person) => person.key === key)?.name ?? "";
  }
  toggleList(false);
  drawPeople();
}

const lineOf = (event) => event.target.closest("li");
$("to").onclick = () => toggleList($("to-list").hidden);
$("to").onblur = () => toggleList(false);
$("to-list").onpointerdown = (event) => event.preventDefault(); // keeps the focus on the field
$("to-list").onmousedown = (event) => event.preventDefault();
$("to-list").onpointermove = (event) => lineOf(event) && setActive(lineOf(event).dataset.key, false);
$("to-list").onclick = (event) => lineOf(event) && choose(lineOf(event).dataset.key);
document.addEventListener("pointerdown", ({ target }) => $("to-box").contains(target) || toggleList(false));
$("to").onkeydown = (event) => {
  const { key } = event;
  const isOpen = !$("to-list").hidden;
  const all = choices();
  const at = all.findIndex((one) => one.key === active);
  const go = (n) => setActive(all[Math.max(0, Math.min(n, all.length - 1))].key);
  if (!isOpen) {
    if (!["ArrowDown", "ArrowUp", "Enter", " "].includes(key)) return;
    toggleList(true);
  } else if (key === "ArrowDown") go(at + 1);
  else if (key === "ArrowUp") go(at - 1);
  else if (key === "Home") go(0);
  else if (key === "End") go(all.length - 1);
  else if (key === "Enter" || key === " ") choose(active);
  else if (key === "Escape") {
    toggleList(false);
    event.stopPropagation(); // the chat stays open
  } else if (key.length === 1 && !event.ctrlKey && !event.metaKey) {
    // A letter goes to the next name that starts with it
    const next = [...all.slice(at + 1), ...all].find(({ name }) => name.toLowerCase().startsWith(key.toLowerCase()));
    if (next) setActive(next.key);
  } else return;
  event.preventDefault();
};

// ---------- messages ----------

// Links can be clicked. Everything else is only text.
function fill(element, text) {
  element.append(...text.split(/(https?:\/\/[^\s<>"]+)/).map((part, n) => {
    if (n % 2 === 0) return part;
    return Object.assign(document.createElement("a"), { href: part, textContent: part, target: "_blank", rel: "noopener noreferrer" });
  }));
}

function draw(from, whom, text, kind) {
  const list = $("messages");
  const atEnd = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
  const message = $("message").content.cloneNode(true).firstElementChild;
  message.classList.add(...kind);
  message.querySelector("strong").textContent = from;
  message.querySelector(".whom").textContent = whom;
  message.querySelector("time").textContent = new Date().toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  fill(message.querySelector("p"), text);
  list.append(message);
  if (list.childElementCount > KEEP) list.firstElementChild.remove();
  if (atEnd || kind.includes("mine")) list.scrollTop = list.scrollHeight;
}

export function receive(from, message) {
  if (!send || typeof message?.text !== "string") return;
  const isPrivate = message.private === true;
  draw(names.get(from) ?? "Someone", isPrivate ? "only to you" : "to everyone", message.text.slice(0, MAX_TEXT), isPrivate ? ["private"] : []);
  const seen = !$("chat").hidden && !document.hidden;
  if (!seen) sound.play("message");
  if ($("chat").hidden) setUnread(unread + 1);
}

// Words that someone said, for people who cannot hear them. See "low data" in app.js.
export function hear(name, text, mine = false) {
  if (send) draw(name, "said", text, mine ? ["mine"] : []);
}

$("chat-form").onsubmit = async (event) => {
  event.preventDefault();
  const text = $("words").value.trim();
  if (!text || !send || sending || $("send-words").disabled) return;
  const now = send;
  const isPrivate = Boolean(to);
  const whom = isPrivate ? `only to ${toName}` : "to everyone";
  sending = true;
  try {
    await now(isPrivate ? [to] : people.map(({ key }) => key), { text, private: isPrivate });
    if (now !== send) return; // the call ended meanwhile
    draw("You", whom, text, isPrivate ? ["mine", "private"] : ["mine"]);
    if ($("words").value.trim() === text) $("words").value = "";
    drawNote();
  } catch (error) {
    console.warn(error);
    if (now === send) drawNote("Not sent. Check your internet and try again.");
  } finally {
    if (now === send) sending = false;
  }
};

$("words").onkeydown = (event) => {
  if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
  event.preventDefault();
  $("chat-form").requestSubmit();
};
button.onclick = () => toggle($("chat").hidden);
$("close-chat").onclick = () => toggle(false);
$("chat").addEventListener("keydown", ({ key }) => key === "Escape" && toggle(false));
