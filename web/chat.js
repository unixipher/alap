// The chat, at the side of a call. Each message goes to everyone, or to one person.
//
// Messages live only in this page, and are gone when you leave the call.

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

export function start(sendTo) {
  end();
  send = sendTo;
}

// Leaves nothing behind for the next call.
export function end() {
  send = null;
  people = [];
  names = new Map();
  to = toName = "";
  sending = false;
  $("messages").replaceChildren();
  $("words").value = "";
  toggle(false);
  setUnread(0);
  drawPeople();
}

export function toggle(open) {
  const hadFocus = $("chat").contains(document.activeElement);
  $("chat").hidden = !open;
  document.body.classList.toggle("chatting", open);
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

const isGone = () => Boolean(to) && !people.some(({ key }) => key === to);

function drawPeople() {
  const options = [new Option("Everyone", ""), ...people.map(({ name, key }) => new Option(name, key))];
  // Someone who left stays chosen. Changing to "Everyone" by itself could show a private message to all.
  if (isGone()) options.push(new Option(`${toName} (left)`, to));
  $("to").replaceChildren(...options);
  $("to").value = to;
  drawNote();
}

function drawNote(problem = "") {
  $("chat-note").textContent = problem
    || (!people.length ? "Nobody else is here yet."
      : isGone() ? `${toName} is not in the call any more. Choose someone else.`
      : to ? `Only ${toName} will see this.` : "");
  $("send-words").disabled = !people.length || isGone();
}

$("to").onchange = () => {
  to = $("to").value;
  toName = people.find(({ key }) => key === to)?.name ?? "";
  drawNote();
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
